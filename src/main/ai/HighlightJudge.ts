import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import type { Candidate, Decision } from '@shared/types';
import { modelInfo } from '@shared/models';
import type { SignalStore } from '../signals/SignalStore';

export const SYSTEM_PROMPT = `You pick short highlight clips from a live gameplay stream for YouTube Shorts and social posts.
A highlight is: a funny moment, an impressive play, a big fail, a strong reaction from the
streamer, or a moment chat clearly reacts to. Not a highlight: menus, loading screens, idle talk,
reading donations, anything showing private information.
Return is_highlight=false unless a viewer who missed it would want to watch it.
Choose start_s a few seconds before the build-up and end_s just after the reaction ends.
Clips are 10-60 s long. Use only times inside the window.
score is 0-100: how much a viewer who missed it would want to watch it.
title is a short, punchy clip title (max 70 characters). reason says what happens and when, citing times.
Chat timestamps are already shifted back by the stream latency, so they line up with frames and speech.`;

// Structured outputs: every object needs additionalProperties:false; no numeric min/max.
export const DECISION_SCHEMA = {
  type: 'object',
  properties: {
    is_highlight: { type: 'boolean' },
    score: { type: 'integer' },
    start_s: { type: 'number' },
    end_s: { type: 'number' },
    category: { type: 'string', enum: ['funny', 'play', 'fail', 'reaction', 'chat', 'other'] },
    title: { type: 'string' },
    reason: { type: 'string' },
  },
  required: ['is_highlight', 'score', 'start_s', 'end_s', 'category', 'title', 'reason'],
  additionalProperties: false,
} as const;

const DecisionZ = z.object({
  is_highlight: z.boolean(),
  score: z.number(),
  start_s: z.number(),
  end_s: z.number(),
  category: z.enum(['funny', 'play', 'fail', 'reaction', 'chat', 'other']),
  title: z.string(),
  reason: z.string(),
});

export const FRAMES_PER_WINDOW = 15;
export const MAX_CHAT_LINES = 150;
export const MIN_CLIP_S = 10;
export const MAX_CLIP_S = 60;

/** Keep Claude's times inside the window and 10–60 s long; clamp score to 0–100. */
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
  return { ...d, score, start_s: round1(start), end_s: round1(end), title: d.title.trim().slice(0, 100) || 'Highlight' };
}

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
    const noHighlight = (reason: string): Decision => ({ is_highlight: false, score: 0, start_s: 0, end_s: Math.min(windowS, MIN_CLIP_S), category: 'other', title: '', reason });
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
