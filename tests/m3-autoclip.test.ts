import Anthropic from '@anthropic-ai/sdk';
import { existsSync } from 'node:fs';
import { HighlightJudge, type MessagesClient } from '../src/main/ai/HighlightJudge';
import type { SignalStore } from '../src/main/signals/SignalStore';
import type { Decision } from '../src/shared/types';
import { makeApp } from './helpers/session';
import { waitFor } from './helpers/harness';
import { firstFrameLuma, probeDuration, secondForLuma } from './helpers/fixtures';

type Reply = Decision | Error;

/** A judge whose API calls go to a stub that answers from a script. */
function scriptedJudge(replies: Reply[], calls: Anthropic.Beta.MessageCreateParamsNonStreaming[]) {
  return (store: SignalStore) => {
    const client: MessagesClient = {
      beta: { messages: { create: async (body) => {
        calls.push(body);
        const r = replies.shift() ?? { is_highlight: false, score: 0, start_s: 0, end_s: 10, category: 'other', title: '', reason: 'nothing', description: 'A test clip.\n#gaming #shorts', layout: 'fit', crop_x: 0.5, facecam: { x: 0, y: 0, w: 0, h: 0 } };
        if (r instanceof Error) throw r;
        return {
          id: `msg_${calls.length}`, type: 'message', role: 'assistant', model: body.model, stop_reason: 'end_turn', stop_sequence: null,
          content: [{ type: 'text', text: JSON.stringify(r), citations: null }],
          usage: { input_tokens: 20_000, output_tokens: 150, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        } as unknown as Anthropic.Beta.BetaMessage;
      } } },
      models: { list: async () => ({}) },
    };
    return new HighlightJudge(client, store);
  };
}

/** Plays `seconds` of a stream into the store: calm, with a shout and chat burst at `spikeAt`. */
async function play(app: Awaited<ReturnType<typeof makeApp>>, seconds: number, spikeAt: number | null) {
  const t0 = app.clock.now();
  for (let s = 0; s < seconds; s++) {
    const now = t0 + s * 1000;
    const spiking = spikeAt != null && s >= spikeAt && s < spikeAt + 6;
    for (let k = 0; k < 10; k++) app.store.pushLevel({ ts: now + k * 100, input: 'mic', peakDb: spiking ? -9 : -32 + (k % 3) });
    if (s % 10 === 0) app.store.pushChat({ ts: now, author: 'regular', text: 'gg', kind: 'text' });
    if (spiking) for (let k = 0; k < 5; k++) app.store.pushChat({ ts: now + k * 150, author: `v${k}`, text: 'LMAO 💀', kind: 'text' });
    app.clock.advance(1000);
    await new Promise((r) => setImmediate(r));
  }
}

const highlight: Decision = { is_highlight: true, score: 91, start_s: 35, end_s: 55, category: 'funny', title: 'The chair broke mid-sentence', reason: 'Chair collapses at 44 s, chat explodes.', description: 'A test clip.\n#gaming #shorts', layout: 'fit', crop_x: 0.5, facecam: { x: 0, y: 0, w: 0, h: 0 } };

describe('M3: trigger -> Claude -> clip', () => {
  it('cuts the clip Claude picked, at the times Claude chose, and records cost and decision', async () => {
    const calls: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
    const app = await makeApp({ judge: scriptedJudge([highlight], calls) });
    app.server.startStream();
    await waitFor(() => app.sessions.sessionId !== null);
    const sid = app.sessions.sessionId!;
    const start = app.clock.now();
    await play(app, 52, 30);
    await waitFor(async () => (await app.db.listClips(sid)).length === 1, 30_000);

    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe('claude-haiku-5-5');
    const clip = (await app.db.listClips(sid))[0];
    expect(clip).toMatchObject({ title: 'The chair broke mid-sentence', category: 'funny', score: 91 });
    expect(clip.end_ts - clip.start_ts).toBe(20_000);
    expect(existsSync(clip.path)).toBe(true);
    expect(probeDuration(clip.path)).toBeGreaterThan(19.9);
    expect(probeDuration(clip.path)).toBeLessThan(20.2);

    // Trigger fired at ~30 s, so the window is ~[-15 s, 45 s] and Claude's 35 s mark is ~20 s.
    const cand = (await app.db.listCandidates(sid))[0];
    expect(clip.start_ts).toBe(cand.window_start + 35_000);
    // The replay file is 90 s and ends when it was saved (at 51-52 s), so it starts at about -38.5 s.
    const saveAt = app.clock.now();
    const expectedSecond = Math.floor((clip.start_ts - (saveAt - 90_000)) / 1000);
    expect(Math.abs(secondForLuma(firstFrameLuma(clip.path)) - expectedSecond)).toBeLessThanOrEqual(1);
    expect(cand.reason).toMatch(/mic \+\d+ dB/);
    expect(JSON.parse(cand.decision_json!)).toMatchObject({ is_highlight: true, score: 91 });
    expect(cand.cost_usd).toBeCloseTo((20_000 * 0.10 + 150 * 0.50) / 1e6, 9);
    expect((await app.db.getSession(sid))!.cost_usd).toBeCloseTo(cand.cost_usd!, 9);
    expect(start).toBeLessThan(clip.start_ts);
    await app.close();
  });

  it("turns the clip into a 9:16 Short with the judge's own title, description and layout (no extra request)", async () => {
    const calls: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
    const pick: Decision = { ...highlight, layout: 'crop', crop_x: 0.3, description: 'The chair gave up at the worst moment.\n#gaming #fail #shorts' };
    const app = await makeApp({ judge: scriptedJudge([pick], calls), settings: { makeShorts: true } });
    app.sessions.shortWaitMs = 0;
    app.server.startStream();
    await waitFor(() => app.sessions.sessionId !== null);
    const sid = app.sessions.sessionId!;
    await play(app, 52, 30);
    await waitFor(async () => (await app.db.listClips(sid))[0]?.short_status === 'ready', 90_000);
    const clip = (await app.db.listClips(sid))[0];
    expect(clip).toMatchObject({
      title: 'The chair broke mid-sentence',
      description: 'The chair gave up at the worst moment.\n#gaming #fail #shorts',
      short_style: { layout: 'crop', crop_x: 0.3 },
      short_note: 'cropped to the action',
    });
    expect(existsSync(clip.short_path!)).toBe(true);
    expect(existsSync(clip.path)).toBe(true); // the 16:9 clip stays
    expect(calls).toHaveLength(1);
    await app.close();
  }, 150_000);

  it('does not cut when Claude scores below your threshold', async () => {
    const calls: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
    const app = await makeApp({ judge: scriptedJudge([{ ...highlight, score: 55 }], calls), settings: { scoreThreshold: 70 } });
    app.server.startStream();
    await waitFor(() => app.sessions.sessionId !== null);
    const sid = app.sessions.sessionId!;
    await play(app, 52, 30);
    await waitFor(() => calls.length === 1);
    await waitFor(async () => (await app.db.listCandidates(sid))[0]?.decision_json != null);
    await new Promise((r) => setTimeout(r, 300));
    expect(await app.db.listClips(sid)).toHaveLength(0);
    expect(app.server.requests.some((r) => r.requestType === 'SaveReplayBuffer')).toBe(false);
    await app.close();
  });

  it('sweeps quiet stretches every 60 s so Claude sees them too', async () => {
    const calls: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
    const app = await makeApp({ judge: scriptedJudge([], calls) });
    app.server.startStream();
    await waitFor(() => app.sessions.sessionId !== null);
    await play(app, 130, null);
    await waitFor(() => calls.length === 2);
    const first = (calls[0].messages[0].content as Anthropic.Beta.BetaContentBlockParam[])[0] as { text: string };
    expect(first.text).toMatch(/Trigger: sweep/);
    await app.close();
  });

  it('stops asking Claude at the spend cap; the hotkey still works', async () => {
    const calls: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
    // Each call costs $0.002075; a $0.003 cap allows two.
    const app = await makeApp({ judge: scriptedJudge([], calls), settings: { spendCapUsd: 0.003 } });
    app.server.startStream();
    await waitFor(() => app.sessions.sessionId !== null);
    await play(app, 200, null);
    await new Promise((r) => setTimeout(r, 300));
    expect(calls).toHaveLength(2);
    expect(app.banners.some((b) => /Spend cap of \$0\.00/.test(b.text))).toBe(true);
    const row = await app.sessions.clipNow();
    expect(existsSync(row.path)).toBe(true);
    await app.close();
  });

  it('pauses on a rejected key until a new key is saved', async () => {
    const calls: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
    const bad = new Anthropic.AuthenticationError(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, 'invalid x-api-key', new Headers());
    const app = await makeApp({ judge: scriptedJudge([bad], calls) });
    app.server.startStream();
    await waitFor(() => app.sessions.sessionId !== null);
    await play(app, 140, null);
    await new Promise((r) => setTimeout(r, 300));
    expect(calls).toHaveLength(1);
    expect(app.banners.some((b) => /key was rejected/.test(b.text))).toBe(true);
    app.sessions.resumeJudge();
    await play(app, 70, null);
    await waitFor(() => calls.length === 2);
    await app.close();
  });

  it('waits out an overloaded API for 30 s, then carries on', async () => {
    const calls: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
    const busy = new Anthropic.OverloadedError(529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, 'Overloaded', new Headers());
    const app = await makeApp({ judge: scriptedJudge([busy], calls) });
    app.server.startStream();
    await waitFor(() => app.sessions.sessionId !== null);
    await play(app, 140, null);
    await waitFor(() => calls.length === 2);
    expect(app.banners.some((b) => /busy right now/.test(b.text))).toBe(true);
    await app.close();
  });
});
