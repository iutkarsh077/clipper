import Anthropic from '@anthropic-ai/sdk';
import { FakeClock } from '../src/main/core/clock';
import { SignalStore } from '../src/main/signals/SignalStore';
import {
  DECISION_SCHEMA, FRAMES_PER_WINDOW, HighlightJudge, MAX_CHAT_LINES, SYSTEM_PROMPT, classify, costOf, sanitizeDecision, thin,
  type MessagesClient,
} from '../src/main/ai/HighlightJudge';
import type { Candidate, Decision } from '../src/shared/types';

const T0 = Date.UTC(2026, 11, 7, 12, 0, 0);
const cand: Candidate = { id: 'c1', sessionId: 's', reason: 'chat x4.2, mic +15 dB', kind: 'trigger', windowStart: T0, windowEnd: T0 + 60_000, createdAt: T0 + 45_000 };

function filledStore() {
  const clock = new FakeClock(T0 + 70_000);
  const store = new SignalStore(clock);
  for (let i = 0; i < 30; i++) store.pushFrame({ ts: T0 + i * 2000, jpegBase64: `IMG${i}` });
  store.pushTranscript({ ts: T0 + 40_500, text: 'NO WAY did that just happen' });
  for (let i = 0; i < 400; i++) store.pushChat({ ts: T0 + 41_000 + i * 10, author: `u${i}`, text: i % 2 ? 'LOL' : 'omg', kind: 'text' });
  store.pushChat({ ts: T0 + 44_000, author: 'big', text: 'take my money', kind: 'superChat' });
  for (let i = 0; i < 600; i++) store.pushLevel({ ts: T0 + i * 100, input: 'mic', peakDb: i >= 400 && i < 450 ? -8 : -30 });
  return store;
}

const decision: Decision = { is_highlight: true, score: 88, start_s: 32, end_s: 55, category: 'reaction', title: 'He did NOT see that coming', reason: 'Jump scare at 40 s, chat explodes at 41 s.', description: 'A test clip.\n#gaming #shorts', layout: 'fit', crop_x: 0.5, facecam: { x: 0, y: 0, w: 0, h: 0 } };

function stubClient(reply: Partial<Anthropic.Beta.BetaMessage> | Error) {
  const calls: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
  const client: MessagesClient = {
    beta: { messages: { create: async (body) => {
      calls.push(body);
      if (reply instanceof Error) throw reply;
      return {
        id: 'msg_1', type: 'message', role: 'assistant', model: body.model, stop_reason: 'end_turn', stop_sequence: null,
        content: [{ type: 'text', text: JSON.stringify(decision), citations: null }],
        usage: { input_tokens: 9000, output_tokens: 120, cache_read_input_tokens: 300, cache_creation_input_tokens: 0 },
        ...reply,
      } as unknown as Anthropic.Beta.BetaMessage;
    } } },
    models: { list: async () => ({}) },
  };
  return { client, calls };
}

describe('HighlightJudge request (design §5)', () => {
  it('sends 15 labelled frames, speech, thinned chat and mic levels with a cached system prompt', () => {
    const judge = new HighlightJudge(stubClient({}).client, filledStore());
    const req = judge.buildRequest(cand, 'claude-haiku-5-5');
    expect(req.model).toBe('claude-haiku-5-5');
    expect(req.max_tokens).toBe(4096);
    expect(req.system).toEqual([{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }]);
    expect(req.output_config).toEqual({ effort: 'low', format: { type: 'json_schema', schema: DECISION_SCHEMA } });
    expect(req.thinking).toBeUndefined();
    expect(req.betas).toBeUndefined();
    expect(req.fallbacks).toBeUndefined();

    const content = req.messages[0].content as Anthropic.Beta.BetaContentBlockParam[];
    const images = content.filter((b) => b.type === 'image');
    expect(images).toHaveLength(FRAMES_PER_WINDOW);
    const texts = content.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text);
    expect(texts[0]).toBe('Window: 60 s. Trigger: chat x4.2, mic +15 dB. Times are seconds from window start.');
    // Each image follows its time label.
    const firstImg = content.findIndex((b) => b.type === 'image');
    expect((content[firstImg - 1] as { text: string }).text).toMatch(/^\[frame t=\d+\.\ds\]$/);
    const speech = texts.find((t) => t.startsWith('Streamer speech'))!;
    expect(speech).toContain('[40.5s] NO WAY did that just happen');
    const chat = texts.find((t) => t.startsWith('Chat'))!;
    expect(chat.split('\n').length - 1).toBe(MAX_CHAT_LINES);
    const mic = texts.find((t) => t.startsWith('Mic peak'))!;
    expect(mic.split(': ')[1].split(',')).toHaveLength(60);
    expect(mic).toContain('-8');
  });

  it('notes a missing frame feed instead of sending no images silently', () => {
    const judge = new HighlightJudge(stubClient({}).client, new SignalStore(new FakeClock(T0)));
    const content = judge.buildRequest(cand, 'claude-haiku-5-5').messages[0].content as Anthropic.Beta.BetaContentBlockParam[];
    expect(content.some((b) => b.type === 'text' && b.text.includes('no frames captured'))).toBe(true);
  });

  it('asks for the server-side fallback on Opus and Sonnet only', () => {
    const judge = new HighlightJudge(stubClient({}).client, filledStore());
    for (const m of ['claude-opus-5-5', 'claude-sonnet-5-5']) {
      const r = judge.buildRequest(cand, m);
      expect(r.betas).toEqual(['server-side-fallback-2026-07-01']);
      expect(r.fallbacks).toBe('default');
    }
  });

  it('uses a schema that structured outputs accept', () => {
    const json = JSON.stringify(DECISION_SCHEMA);
    expect(DECISION_SCHEMA.additionalProperties).toBe(false);
    expect(json).not.toMatch(/minimum|maximum|minLength|maxLength/);
    expect([...DECISION_SCHEMA.required].sort()).toEqual(Object.keys(DECISION_SCHEMA.properties).sort());
  });
});

describe('HighlightJudge responses', () => {
  it('parses the decision and prices the call', async () => {
    const { client, calls } = stubClient({});
    const r = await new HighlightJudge(client, filledStore()).judge(cand, 'claude-haiku-5-5');
    expect(calls).toHaveLength(1);
    expect(r.refused).toBe(false);
    expect(r.decision).toEqual(decision);
    expect(r.costUsd).toBeCloseTo((9000 * 0.10 + 300 * 0.01 + 120 * 0.50) / 1e6, 9);
  });

  it('keeps Claude\'s times inside the window and the clip 20-60 s long', () => {
    expect(sanitizeDecision({ ...decision, start_s: -5, end_s: 90 }, 60)).toMatchObject({ start_s: 0, end_s: 60 });
    expect(sanitizeDecision({ ...decision, start_s: 50, end_s: 20 }, 60)).toMatchObject({ start_s: 20, end_s: 50 });
    expect(sanitizeDecision({ ...decision, start_s: 30, end_s: 33 }, 60)).toMatchObject({ start_s: 21.5, end_s: 41.5 });
    expect(sanitizeDecision({ ...decision, start_s: 57, end_s: 59 }, 60)).toMatchObject({ start_s: 40, end_s: 60 });
    expect(sanitizeDecision({ ...decision, start_s: 0, end_s: 120 }, 120)).toMatchObject({ start_s: 0, end_s: 60 });
    expect(sanitizeDecision({ ...decision, score: 140.4 }, 60).score).toBe(100);
    expect(sanitizeDecision({ ...decision, title: '   ' }, 60).title).toBe('Highlight');
  });

  it('treats a refusal as "not a highlight" and still counts the cost', async () => {
    const { client } = stubClient({ stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: null }, content: [] } as never);
    const r = await new HighlightJudge(client, filledStore()).judge(cand, 'claude-haiku-5-5');
    expect(r.refused).toBe(true);
    expect(r.decision.is_highlight).toBe(false);
    expect(r.decision.reason).toMatch(/declined/);
    expect(r.costUsd).toBeGreaterThan(0);
  });

  it('treats unreadable output as "not a highlight"', async () => {
    const { client } = stubClient({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"is_highlight": tr', citations: null }] } as never);
    const r = await new HighlightJudge(client, filledStore()).judge(cand, 'claude-haiku-5-5');
    expect(r.decision.is_highlight).toBe(false);
    expect(r.decision.reason).toMatch(/max_tokens/);
  });

  it('prices each model, with cache writes at 1.25x input', () => {
    const u = { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000, cache_read_input_tokens: 1_000_000 };
    expect(costOf('claude-haiku-5-5', u)).toBeCloseTo(0.10 + 0.50 + 0.125 + 0.01, 6);
    expect(costOf('claude-sonnet-5-5', u)).toBeCloseTo(2 + 10 + 2.5 + 0.10, 6);
    expect(costOf('claude-opus-5-5', u)).toBeCloseTo(4 + 20 + 5 + 0.20, 6);
  });

  it('thins long lists evenly', () => {
    expect(thin([1, 2, 3], 5)).toEqual([1, 2, 3]);
    expect(thin([...Array(10).keys()], 5)).toEqual([0, 2, 4, 6, 8]);
  });
});

describe('Claude API errors', () => {
  const h = new Headers();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const err = (Cls: any, status: number, message: string): Error => new Cls(status, { type: 'error', error: { type: 'x', message } }, message, h);

  it('sorts errors into what pauses auto-clipping and for how long', () => {
    expect(classify(err(Anthropic.AuthenticationError, 401, 'invalid x-api-key')).kind).toBe('auth');
    expect(classify(err(Anthropic.PermissionDeniedError, 403, 'nope')).kind).toBe('auth');
    expect(classify(err(Anthropic.RateLimitError, 429, 'rate')).kind).toBe('rate');
    expect(classify(err(Anthropic.BadRequestError, 400, 'Your credit balance is too low to access the Anthropic API.')).kind).toBe('credit');
    expect(classify(err(Anthropic.PaymentRequiredError, 402, 'pay')).kind).toBe('credit');
    expect(classify(err(Anthropic.OverloadedError, 529, 'Overloaded')).kind).toBe('temporary');
    expect(classify(err(Anthropic.InternalServerError, 500, 'oops')).kind).toBe('temporary');
    expect(classify(new Anthropic.APIConnectionError({ message: 'down' })).kind).toBe('temporary');
    expect(classify(err(Anthropic.BadRequestError, 400, 'image too large')).kind).toBe('other');
  });

  it('a failed call raises a JudgeError with a readable message', async () => {
    const { client } = stubClient(err(Anthropic.AuthenticationError, 401, 'invalid x-api-key'));
    await expect(new HighlightJudge(client, filledStore()).judge(cand, 'claude-haiku-5-5')).rejects.toMatchObject({ kind: 'auth', message: expect.stringMatching(/key was rejected/) });
  });
});
