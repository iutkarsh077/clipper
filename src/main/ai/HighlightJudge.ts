import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import type { Candidate, Decision, ShortStyle, ShortText } from '@shared/types';
import { modelInfo } from '@shared/models';
import type { SignalStore } from '../signals/SignalStore';

/** How Claude lays out the 9:16 Short and writes its text (shared by both prompts). */
export const SHORT_RULES = `Each clip is also posted as a vertical 9:16 YouTube Short. Choose its layout from the frames:
- layout "stack" when the streamer's webcam (facecam) is visible: the webcam goes on top, the gameplay below. Set facecam to the webcam's box, x/y/w/h as fractions 0-1 of the frame from the top-left corner.
- layout "crop" when the action stays in one part of the screen: set crop_x to the horizontal centre of the action (0 = left edge, 1 = right edge, 0.5 = middle).
- layout "fit" when the whole wide frame matters (a wide scene, text across the screen), or when you are unsure.
Set facecam to all 0 unless the layout is "stack", and crop_x to 0.5 when it does not matter.
title: the Short's title, punchy, max 70 characters, no hashtags, no quotes.
description: one or two sentences for YouTube's description box that tell what happens without spoiling the ending, then a new line with 3 to 5 relevant hashtags, the last one #shorts.`;

export const SYSTEM_PROMPT = `You pick short highlight clips from a live gameplay stream for YouTube Shorts and social posts.
A highlight is: a funny moment, an impressive play, a big fail, a strong reaction from the
streamer, or a moment chat clearly reacts to. Not a highlight: menus, loading screens, idle talk,
reading donations, anything showing private information.
Return is_highlight=false unless a viewer who missed it would want to watch it.
Choose start_s a few seconds before the build-up and end_s just after the reaction ends.
Clips are 20-60 s long. Use only times inside the window.
score is 0-100: how much a viewer who missed it would want to watch it.
reason says what happens and when, citing times.
Chat timestamps are already shifted back by the stream latency, so they line up with frames and speech.

${SHORT_RULES}`;

export const DESCRIBE_PROMPT = `You prepare a clip from a live gameplay stream for YouTube Shorts. You get frames and the streamer's speech from the clip.

${SHORT_RULES}`;

const FACECAM_SCHEMA = {
  type: 'object',
  properties: { x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } },
  required: ['x', 'y', 'w', 'h'],
  additionalProperties: false,
} as const;

const SHORT_PROPS = {
  title: { type: 'string' },
  description: { type: 'string' },
  layout: { type: 'string', enum: ['crop', 'fit', 'stack'] },
  crop_x: { type: 'number' },
  facecam: FACECAM_SCHEMA,
} as const;

// Structured outputs: every object needs additionalProperties:false; no numeric min/max.
export const DECISION_SCHEMA = {
  type: 'object',
  properties: {
    is_highlight: { type: 'boolean' },
    score: { type: 'integer' },
    start_s: { type: 'number' },
    end_s: { type: 'number' },
    category: { type: 'string', enum: ['funny', 'play', 'fail', 'reaction', 'chat', 'other'] },
    reason: { type: 'string' },
    ...SHORT_PROPS,
  },
  required: ['is_highlight', 'score', 'start_s', 'end_s', 'category', 'reason', 'title', 'description', 'layout', 'crop_x', 'facecam'],
  additionalProperties: false,
} as const;

/** Manual clips: only the Short's text and layout. */
export const DESCRIBE_SCHEMA = {
  type: 'object',
  properties: { ...SHORT_PROPS },
  required: ['title', 'description', 'layout', 'crop_x', 'facecam'],
  additionalProperties: false,
} as const;

const ShortZ = {
  title: z.string(),
  description: z.string(),
  layout: z.enum(['crop', 'fit', 'stack']),
  crop_x: z.number(),
  facecam: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }),
};
const DescribeZ = z.object(ShortZ);

const DecisionZ = z.object({
  is_highlight: z.boolean(),
  score: z.number(),
  start_s: z.number(),
  end_s: z.number(),
  category: z.enum(['funny', 'play', 'fail', 'reaction', 'chat', 'other']),
  reason: z.string(),
  ...ShortZ,
});

export const FRAMES_PER_WINDOW = 15;
export const MAX_CHAT_LINES = 150;
export const MIN_CLIP_S = 20;
export const MAX_CLIP_S = 60;

/** Keep Claude's times inside the window and 20–60 s long; clamp score to 0–100. */
export function sanitizeDecision(d: Decision, windowS: number): Decision {
  const score = Math.max(0, Math.min(100, Math.round(d.score)));
  let start = Math.max(0, Math.min(windowS, d.start_s));
  let end = Math.max(0, Math.min(windowS, d.end_s));
  if (end < start) [start, end] = [end, start];
  if (end - start > MAX_CLIP_S) end = start + MAX_CLIP_S;
  if (end - start < MIN_CLIP_S) {
    const mid = (start + end) / 2;
    start = Math.max(0, mid - MIN_CLIP_S / 2);
    end = Math.min(windowS, start + MIN_CLIP_S);
    start = Math.max(0, end - MIN_CLIP_S);
  }
  return { ...d, ...sanitizeShort(d), score, start_s: round1(start), end_s: round1(end), title: d.title.trim().slice(0, 100) || 'Highlight' };
}

const clamp01 = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0);

/** The layout a Short gets when Claude can't be asked: the whole frame on a blurred background. */
export const DEFAULT_STYLE: ShortStyle = { layout: 'fit', crop_x: 0.5, facecam: { x: 0, y: 0, w: 0, h: 0 } };

/**
 * Keeps Claude's layout usable: positions inside the frame, a facecam box
 * big enough to show (else the stack layout falls back to crop), and a
 * description without stray whitespace.
 */
export function sanitizeShort<T extends ShortStyle & ShortText>(d: T): ShortStyle & ShortText {
  let { x, y, w, h } = d.facecam ?? DEFAULT_STYLE.facecam;
  x = clamp01(x); y = clamp01(y);
  w = Math.min(clamp01(w), 1 - x); h = Math.min(clamp01(h), 1 - y);
  const faceOk = w >= 0.05 && h >= 0.05;
  const layout = d.layout === 'stack' && !faceOk ? 'crop' : (['crop', 'fit', 'stack'] as const).includes(d.layout) ? d.layout : 'fit';
  return {
    layout,
    crop_x: Number.isFinite(d.crop_x) ? clamp01(d.crop_x) : 0.5,
    facecam: layout === 'stack' ? { x: round3(x), y: round3(y), w: round3(w), h: round3(h) } : { x: 0, y: 0, w: 0, h: 0 },
    title: d.title.replace(/[\r\n]+/g, ' ').trim().slice(0, 100),
    description: d.description.trim().slice(0, 1000),
  };
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

const round1 = (n: number) => Math.round(n * 10) / 10;

export interface Usage { input_tokens: number; output_tokens: number; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null; }

/** USD cost of one response from its usage block. Cache writes are billed at 1.25x input. */
export function costOf(model: string, u: Usage): number {
  const m = modelInfo(model);
  const usd = (u.input_tokens * m.inputPerM
    + (u.cache_creation_input_tokens ?? 0) * m.inputPerM * 1.25
    + (u.cache_read_input_tokens ?? 0) * m.cacheReadPerM
    + u.output_tokens * m.outputPerM) / 1e6;
  return Math.round(usd * 1e6) / 1e6;
}

const fmtT = (ms: number) => (ms / 1000).toFixed(1);

/** Evenly thin a list down to `max` items, keeping order. */
export function thin<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  const out: T[] = [];
  for (let i = 0; i < max; i++) out.push(items[Math.floor((i * items.length) / max)]);
  return out;
}

/** Builds the user content for one window (design §5). */
export function buildContent(c: Candidate, store: SignalStore): Anthropic.Beta.BetaContentBlockParam[] {
  const ws = c.windowStart;
  const windowS = Math.round((c.windowEnd - c.windowStart) / 1000);
  const frames = store.sampleFrames(c.windowStart, c.windowEnd, FRAMES_PER_WINDOW);
  const transcript = store.transcriptBetween(c.windowStart, c.windowEnd);
  const chat = thin(store.chatBetween(c.windowStart, c.windowEnd), MAX_CHAT_LINES);
  const levels = store.peaksPerSecond('mic', c.windowStart, c.windowEnd);
  const content: Anthropic.Beta.BetaContentBlockParam[] = [
    { type: 'text', text: `Window: ${windowS} s. Trigger: ${c.reason}. Times are seconds from window start.` },
  ];
  for (const f of frames) {
    content.push({ type: 'text', text: `[frame t=${fmtT(f.ts - ws)}s]` });
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: f.jpegBase64 } });
  }
  if (!frames.length) content.push({ type: 'text', text: '(no frames captured for this window)' });
  content.push({ type: 'text', text: 'Streamer speech:\n' + (transcript.map((l) => `[${fmtT(l.ts - ws)}s] ${l.text}`).join('\n') || '(none)') });
  content.push({ type: 'text', text: 'Chat (latency-corrected):\n' + (chat.map((m) => `[${fmtT(m.ts - ws)}s] ${m.author}${m.kind !== 'text' ? ` [${m.kind}]` : ''}: ${m.text}`).join('\n') || '(none)') });
  content.push({ type: 'text', text: 'Mic peak dB per second: ' + levels.join(',') });
  return content;
}

export type JudgeErrorKind = 'auth' | 'rate' | 'credit' | 'temporary' | 'other';

export class JudgeError extends Error {
  constructor(public kind: JudgeErrorKind, message: string) { super(message); }
}

export interface JudgeResult {
  decision: Decision;
  refused: boolean;
  usage: Usage;
  costUsd: number;
  model: string;
}

/** Minimal client surface so tests can stub the API without network calls. */
export interface MessagesClient {
  beta: { messages: { create(body: Anthropic.Beta.MessageCreateParamsNonStreaming): Promise<Anthropic.Beta.BetaMessage> } };
  models: { list(params?: { limit?: number }): Promise<unknown> };
}

/** Models that support the server-side refusal fallback (Haiku 5.5 does not). */
const SUPPORTS_FALLBACKS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5']);

/**
 * Asks Claude whether a candidate window holds a highlight and where to cut.
 * Tracks session spend; callers pause it on auth/rate/credit errors.
 */
export class HighlightJudge {
  constructor(private client: MessagesClient, private store: SignalStore) {}

  static fromApiKey(apiKey: string, store: SignalStore) {
    return new HighlightJudge(new Anthropic({ apiKey, maxRetries: 2, timeout: 60_000 }) as unknown as MessagesClient, store);
  }

  /** Validates a key with GET /v1/models (design §2 setup). */
  static async checkKey(apiKey: string): Promise<{ ok: boolean; error?: string }> {
    try {
      await new Anthropic({ apiKey, maxRetries: 0, timeout: 15_000 }).models.list({ limit: 1 });
      return { ok: true };
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError) return { ok: false, error: 'That API key was not accepted.' };
      if (e instanceof Anthropic.PermissionDeniedError) return { ok: false, error: 'That API key does not have permission to use the API.' };
      if (e instanceof Anthropic.APIConnectionError) return { ok: false, error: 'Could not reach the Claude API. Check your internet connection.' };
      return { ok: false, error: String((e as Error).message ?? e) };
    }
  }

  buildRequest(c: Candidate, model: string): Anthropic.Beta.MessageCreateParamsNonStreaming {
    const body: Anthropic.Beta.MessageCreateParamsNonStreaming = {
      model,
      max_tokens: 4096,
      system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
      output_config: { effort: 'low', format: { type: 'json_schema', schema: DECISION_SCHEMA as unknown as Record<string, unknown> } },
      messages: [{ role: 'user', content: buildContent(c, this.store) }],
    };
    if (SUPPORTS_FALLBACKS.has(model)) {
      body.betas = ['server-side-fallback-2026-07-01'];
      body.fallbacks = 'default';
    }
    return body;
  }

  /** Title, description and layout for a manual clip; null when there is nothing to show Claude. */
  describe(clipStart: number, clipEnd: number, model: string): Promise<DescribeResult | null> {
    return describeClip(this.client, this.store, clipStart, clipEnd, model);
  }

  async judge(c: Candidate, model: string): Promise<JudgeResult> {
    const windowS = (c.windowEnd - c.windowStart) / 1000;
    let res: Anthropic.Beta.BetaMessage;
    try {
      res = await this.client.beta.messages.create(this.buildRequest(c, model));
    } catch (e) {
      throw classify(e);
    }
    const usage: Usage = res.usage;
    const costUsd = costOf(res.model ?? model, usage);
    const noHighlight = (reason: string): Decision => ({ is_highlight: false, score: 0, start_s: 0, end_s: Math.min(windowS, MIN_CLIP_S), category: 'other', title: '', reason, description: '', ...DEFAULT_STYLE });
    if (res.stop_reason === 'refusal') {
      return { decision: noHighlight(`Claude declined to judge this window (${res.stop_details?.category ?? 'no category'}).`), refused: true, usage, costUsd, model: res.model };
    }
    const text = res.content.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('');
    let parsed: Decision;
    try {
      parsed = DecisionZ.parse(JSON.parse(text));
    } catch {
      return { decision: noHighlight(`Unreadable response (stop_reason ${res.stop_reason}).`), refused: false, usage, costUsd, model: res.model };
    }
    return { decision: sanitizeDecision(parsed, windowS), refused: false, usage, costUsd, model: res.model };
  }
}

export const FRAMES_PER_DESCRIBE = 6;

export interface DescribeResult {
  text: ShortText;
  style: ShortStyle;
  usage: Usage;
  costUsd: number;
}

/** Frames and speech of a finished clip, for DESCRIBE_PROMPT. Null when there is nothing to look at. */
export function buildDescribeContent(clipStart: number, clipEnd: number, store: SignalStore): Anthropic.Beta.BetaContentBlockParam[] | null {
  const frames = store.sampleFrames(clipStart, clipEnd, FRAMES_PER_DESCRIBE);
  const transcript = store.transcriptBetween(clipStart, clipEnd);
  if (!frames.length && !transcript.length) return null;
  const content: Anthropic.Beta.BetaContentBlockParam[] = [{ type: 'text', text: `Clip: ${Math.round((clipEnd - clipStart) / 1000)} s. Times are seconds from the clip start.` }];
  for (const f of frames) {
    content.push({ type: 'text', text: `[frame t=${fmtT(f.ts - clipStart)}s]` });
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: f.jpegBase64 } });
  }
  if (!frames.length) content.push({ type: 'text', text: '(no frames: use layout "fit")' });
  content.push({ type: 'text', text: 'Streamer speech:\n' + (transcript.map((l) => `[${fmtT(l.ts - clipStart)}s] ${l.text}`).join('\n') || '(none)') });
  return content;
}

/** Writes the Short's title, description and layout for a clip Claude didn't pick (a manual clip). */
export async function describeClip(client: MessagesClient, store: SignalStore, clipStart: number, clipEnd: number, model: string): Promise<DescribeResult | null> {
  const content = buildDescribeContent(clipStart, clipEnd, store);
  if (!content) return null;
  const body: Anthropic.Beta.MessageCreateParamsNonStreaming = {
    model,
    max_tokens: 2048,
    system: [{ type: 'text', text: DESCRIBE_PROMPT }],
    output_config: { effort: 'low', format: { type: 'json_schema', schema: DESCRIBE_SCHEMA as unknown as Record<string, unknown> } },
    messages: [{ role: 'user', content }],
  };
  let res: Anthropic.Beta.BetaMessage;
  try { res = await client.beta.messages.create(body); } catch (e) { throw classify(e); }
  const usage: Usage = res.usage;
  const costUsd = costOf(res.model ?? model, usage);
  if (res.stop_reason === 'refusal') return null;
  const text = res.content.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('');
  let parsed: z.infer<typeof DescribeZ>;
  try { parsed = DescribeZ.parse(JSON.parse(text)); } catch { return { text: { title: '', description: '' }, style: DEFAULT_STYLE, usage, costUsd }; }
  const sh = sanitizeShort(parsed);
  return { text: { title: sh.title, description: sh.description }, style: { layout: sh.layout, crop_x: sh.crop_x, facecam: sh.facecam }, usage, costUsd };
}

export function classify(e: unknown): JudgeError {
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return new JudgeError('auth', 'Claude API key was rejected. Update it on the Setup page.');
  if (e instanceof Anthropic.RateLimitError) return new JudgeError('rate', 'Claude API rate limit reached; auto-clipping paused for a minute.');
  if (e instanceof Anthropic.PaymentRequiredError || (e instanceof Anthropic.BadRequestError && /credit|billing|balance/i.test(e.message))) return new JudgeError('credit', 'Your Claude API credit balance is too low. Add credit in the Claude Console.');
  if (e instanceof Anthropic.APIConnectionError) return new JudgeError('temporary', 'Could not reach the Claude API; trying again in 30 s.');
  if (e instanceof Anthropic.InternalServerError || (e instanceof Anthropic.APIError && (e.status === 529 || (e.status ?? 0) >= 500))) {
    return new JudgeError('temporary', 'The Claude API is busy right now; trying again in 30 s.');
  }
  if (e instanceof Anthropic.APIError) return new JudgeError('other', `Claude API error ${e.status ?? ''}: ${e.message}`);
  return new JudgeError('other', String((e as Error)?.message ?? e));
}
