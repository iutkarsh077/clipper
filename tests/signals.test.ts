import { FakeClock } from '../src/main/core/clock';
import { SignalStore } from '../src/main/signals/SignalStore';
import {
  Baseline, CandidateQueue, GRACE_MS, TriggerEngine, WINDOW_AFTER_MS, WINDOW_BEFORE_MS,
  overlapFraction, triggerScore,
} from '../src/main/signals/TriggerEngine';
import type { Candidate } from '../src/shared/types';

const T0 = Date.UTC(2026, 11, 7, 12, 0, 0);

function cand(start: number, end: number, kind: Candidate['kind'] = 'trigger', reason = 'r'): Candidate {
  return { id: `${start}-${end}`, sessionId: 's', reason, kind, windowStart: start, windowEnd: end, createdAt: end };
}

describe('triggerScore (design §4 weights)', () => {
  it('is 0 for a quiet stream', () => {
    expect(triggerScore({ chatRatio: 1, loudDb: 0, keywords: 0, money: 0 })).toBe(0);
  });
  it('gives each signal its weight at full marks', () => {
    expect(triggerScore({ chatRatio: 4, loudDb: 0, keywords: 0, money: 0 })).toBeCloseTo(0.40);
    expect(triggerScore({ chatRatio: 1, loudDb: 12, keywords: 0, money: 0 })).toBeCloseTo(0.30);
    expect(triggerScore({ chatRatio: 1, loudDb: 0, keywords: 5, money: 0 })).toBeCloseTo(0.20);
    expect(triggerScore({ chatRatio: 1, loudDb: 0, keywords: 0, money: 1 })).toBeCloseTo(0.10);
    expect(triggerScore({ chatRatio: 10, loudDb: 40, keywords: 50, money: 3 })).toBeCloseTo(1.0);
  });
  it('scales linearly below full marks and never goes negative', () => {
    expect(triggerScore({ chatRatio: 2.5, loudDb: 6, keywords: 0, money: 0 })).toBeCloseTo(0.40 * 0.5 + 0.30 * 0.5);
    expect(triggerScore({ chatRatio: 0.2, loudDb: -20, keywords: 0, money: 0 })).toBe(0);
    expect(triggerScore({ chatRatio: NaN, loudDb: 0, keywords: 0, money: 0 })).toBe(0);
  });
  it('chat spike plus a shout crosses the 0.6 threshold; chat alone does not', () => {
    expect(triggerScore({ chatRatio: 4, loudDb: 12, keywords: 0, money: 0 })).toBeGreaterThanOrEqual(0.6);
    expect(triggerScore({ chatRatio: 4, loudDb: 0, keywords: 5, money: 0 })).toBeGreaterThanOrEqual(0.6);
    expect(triggerScore({ chatRatio: 6, loudDb: 0, keywords: 0, money: 1 })).toBeLessThan(0.6);
  });
});

describe('Baseline', () => {
  it('starts at the first value and moves halfway in one half-life', () => {
    const b = new Baseline(60_000);
    b.update(10, -30);
    expect(b.chatRate).toBe(10);
    expect(b.micDb).toBe(-30);
    for (let i = 0; i < 60; i++) b.update(30, -10, 1000);
    expect(b.chatRate!).toBeCloseTo(20, 5);
    expect(b.micDb!).toBeCloseTo(-20, 5);
  });
  it('ignores silence markers and clamps the mic floor', () => {
    const b = new Baseline();
    b.update(0, -100);
    expect(b.micDb).toBeNull();
    b.update(0, -90);
    expect(b.micDb).toBe(-60);
  });
});

describe('CandidateQueue', () => {
  it('measures overlap against the shorter window', () => {
    expect(overlapFraction(cand(0, 60_000), cand(30_000, 90_000))).toBeCloseTo(0.5);
    expect(overlapFraction(cand(0, 60_000), cand(60_000, 120_000))).toBe(0);
    expect(overlapFraction(cand(0, 60_000), cand(10_000, 20_000))).toBe(1);
  });
  it('merges windows that overlap by more than half, keeping trigger reasons', () => {
    const q = new CandidateQueue();
    q.add(cand(0, 60_000, 'trigger', 'chat x4'));
    const m = q.add(cand(20_000, 80_000, 'trigger', 'mic +14 dB'));
    expect(q.size).toBe(1);
    expect(m.windowStart).toBe(0);
    expect(m.windowEnd).toBe(80_000);
    expect(m.reason).toBe('chat x4; mic +14 dB');
  });
  it('does not merge at exactly 50 % or past the 120 s cap', () => {
    const q = new CandidateQueue();
    q.add(cand(0, 60_000));
    q.add(cand(30_000, 90_000));
    expect(q.size).toBe(2);
    const q2 = new CandidateQueue();
    q2.add(cand(0, 100_000));
    q2.add(cand(20_000, 130_000));
    expect(q2.size).toBe(2);
  });
  it('a trigger merged into a sweep turns it into a trigger', () => {
    const q = new CandidateQueue();
    q.add(cand(0, 60_000, 'sweep', 'sweep'));
    const m = q.add(cand(10_000, 70_000, 'trigger', 'kw: LOL x6'));
    expect(m.kind).toBe('trigger');
    expect(m.reason).toBe('kw: LOL x6');
  });
  it('releases a candidate only after windowEnd + grace', () => {
    const q = new CandidateQueue();
    q.add(cand(0, 60_000));
    expect(q.takeReady(60_000 + GRACE_MS - 1)).toHaveLength(0);
    expect(q.takeReady(60_000 + GRACE_MS)).toHaveLength(1);
    expect(q.size).toBe(0);
  });
  it('drain cuts open windows short and drops ones under 10 s', () => {
    const q = new CandidateQueue();
    q.add(cand(0, 60_000));
    q.add(cand(95_000, 155_000));
    const out = q.drain(100_000);
    expect(out).toHaveLength(1);
    expect(out[0].windowEnd).toBe(60_000);
  });
});

describe('SignalStore', () => {
  it('keeps late chat in time order and prunes past 5 minutes', () => {
    const clock = new FakeClock(T0);
    const s = new SignalStore(clock);
    s.pushChat({ ts: T0 - 1000, author: 'a', text: 'one', kind: 'text' });
    s.pushChat({ ts: T0 - 5000, author: 'b', text: 'late', kind: 'text' });
    expect(s.chatBetween(T0 - 10_000, T0).map((m) => m.text)).toEqual(['late', 'one']);
    clock.advance(5 * 60_000 - 2000);
    s.pushChat({ ts: clock.now(), author: 'c', text: 'new', kind: 'text' });
    expect(s.chat.items.map((m) => m.text)).toEqual(['one', 'new']);
  });
  it('matches keywords on word boundaries and emoji anywhere', () => {
    const s = new SignalStore(new FakeClock(T0));
    for (const text of ['LOL', 'lollipop', 'clip it', 'eclipse', '😂😂', 'what?!']) s.pushChat({ ts: T0, author: 'x', text, kind: 'text' });
    expect(s.chatMatches(T0, T0 + 1, ['lol'])).toBe(1);
    expect(s.chatMatches(T0, T0 + 1, ['clip'])).toBe(1);
    expect(s.chatMatches(T0, T0 + 1, ['😂', '?!'])).toBe(2);
  });
  it('reports peak dB overall and per second', () => {
    const s = new SignalStore(new FakeClock(T0));
    s.pushLevel({ ts: T0 + 100, input: 'mic', peakDb: -30 });
    s.pushLevel({ ts: T0 + 900, input: 'mic', peakDb: -12 });
    s.pushLevel({ ts: T0 + 1500, input: 'desktop', peakDb: -3 });
    s.pushLevel({ ts: T0 + 2500, input: 'mic', peakDb: -40 });
    expect(s.peakDb('mic', T0, T0 + 3000)).toBe(-12);
    expect(s.peaksPerSecond('mic', T0, T0 + 3000)).toEqual([-12, -100, -40]);
    expect(s.peakDb('desktop', T0, T0 + 1000)).toBe(-100);
  });
  it('samples frames evenly', () => {
    const s = new SignalStore(new FakeClock(T0));
    for (let i = 0; i < 30; i++) s.pushFrame({ ts: T0 + i * 2000, jpegBase64: String(i) });
    const f = s.sampleFrames(T0, T0 + 60_000, 15);
    expect(f).toHaveLength(15);
    expect(f[0].ts - T0).toBeLessThanOrEqual(4000);
    expect(f[14].ts - T0).toBeGreaterThanOrEqual(56_000);
    expect(new Set(f.map((x) => x.ts)).size).toBe(15);
  });
  it('notifies subscribers of every signal', () => {
    const s = new SignalStore(new FakeClock(T0));
    const seen: string[] = [];
    const off = s.subscribe((e) => seen.push(e.type));
    s.pushFrame({ ts: T0, jpegBase64: '' });
    s.pushTranscript({ ts: T0, text: 'hi' });
    off();
    s.pushChat({ ts: T0, author: 'a', text: 'x', kind: 'text' });
    expect(seen).toEqual(['frame', 'transcript']);
  });
});

/** Quiet stream: 6 chat msgs/min and mic around -30 dB, with an optional spike. */
function runStream(opts: { seconds: number; sweeps?: boolean; spikes?: number[]; threshold?: number }) {
  const clock = new FakeClock(T0);
  const store = new SignalStore(clock);
  const engine = new TriggerEngine(store, clock, { threshold: opts.threshold ?? 0.6, sweeps: opts.sweeps ?? false });
  const out: Candidate[] = [];
  const ticks: number[] = [];
  engine.on('candidate', (c: Candidate) => out.push(c));
  engine.on('tick', (t: { triggerScore: number }) => ticks.push(t.triggerScore));
  engine.start('sess');
  const spikes = new Set(opts.spikes ?? []);
  for (let s = 0; s < opts.seconds; s++) {
    const spiking = [...spikes].some((t) => s >= t && s < t + 8);
    for (let k = 0; k < 10; k++) store.pushLevel({ ts: clock.now() + k * 100, input: 'mic', peakDb: spiking ? -14 : -30 + (k % 3) });
    if (s % 10 === 0) store.pushChat({ ts: clock.now(), author: 'a', text: 'nice', kind: 'text' });
    if (spiking) for (let k = 0; k < 4; k++) store.pushChat({ ts: clock.now() + k * 200, author: `v${k}`, text: k % 2 ? 'LOL' : 'omg 😂', kind: 'text' });
    clock.advance(1000);
  }
  return { engine, clock, out, ticks };
}

describe('TriggerEngine', () => {
  it('stays quiet on a calm stream', () => {
    const { out, ticks } = runStream({ seconds: 300 });
    expect(out).toHaveLength(0);
    expect(Math.max(...ticks.slice(30))).toBeLessThan(0.3);
  });

  it('fires once for a chat + mic spike, with the 45 s / 15 s window, after the grace period', () => {
    const { out } = runStream({ seconds: 200, spikes: [120] });
    expect(out).toHaveLength(1);
    const c = out[0];
    expect(c.kind).toBe('trigger');
    expect(c.windowEnd - c.windowStart).toBe(WINDOW_BEFORE_MS + WINDOW_AFTER_MS);
    const firedAt = c.windowStart + WINDOW_BEFORE_MS;
    expect(firedAt - T0).toBeGreaterThanOrEqual(120_000);
    expect(firedAt - T0).toBeLessThanOrEqual(128_000);
    expect(c.reason).toMatch(/chat x/);
    expect(c.reason).toMatch(/mic \+\d+ dB/);
    expect(c.reason).toMatch(/kw: /);
  });

  it('respects the 20 s cooldown and merges close spikes into one candidate', () => {
    const { out } = runStream({ seconds: 220, spikes: [120, 135] });
    expect(out).toHaveLength(1);
    const c = out[0];
    expect(c.windowEnd - c.windowStart).toBeGreaterThan(60_000);
    expect(c.reason.split(';').length).toBe(2);
  });

  it('keeps spikes far apart as separate candidates', () => {
    const { out } = runStream({ seconds: 300, spikes: [100, 220] });
    expect(out).toHaveLength(2);
  });

  it('sweeps every 60 s of unjudged time when sweeps are on', () => {
    const { out } = runStream({ seconds: 250, sweeps: true });
    expect(out.length).toBe(4);
    for (const c of out) {
      expect(c.kind).toBe('sweep');
      expect(c.windowEnd - c.windowStart).toBe(60_000);
    }
    // Back to back: each sweep starts where the previous one ended (within a tick).
    for (let i = 1; i < out.length; i++) expect(Math.abs(out[i].windowStart - out[i - 1].windowEnd)).toBeLessThanOrEqual(1000);
  });

  it('a trigger resets the sweep timer', () => {
    const { out } = runStream({ seconds: 200, sweeps: true, spikes: [50] });
    const kinds = out.map((c) => c.kind);
    expect(kinds[0]).toBe('trigger');
    const sweeps = out.filter((c) => c.kind === 'sweep');
    for (const sw of sweeps) expect(sw.windowStart - T0).toBeGreaterThanOrEqual(50_000);
  });

  it('with a lag, scores the moment lagMs ago and releases the candidate on wall time', () => {
    const clock = new FakeClock(T0);
    const store = new SignalStore(clock);
    const engine = new TriggerEngine(store, clock, { threshold: 0.6, sweeps: false, lagMs: 12_000 });
    const out: Candidate[] = [];
    engine.on('candidate', (c: Candidate) => out.push(c));
    engine.start('s');
    for (let s = 0; s < 200; s++) {
      const spiking = s >= 100 && s < 108;
      for (let k = 0; k < 10; k++) store.pushLevel({ ts: clock.now() + k * 100, input: 'mic', peakDb: spiking ? -10 : -30 });
      // Chat stamped at its moment but delivered 12 s later.
      if (s >= 112 && s < 120) for (let k = 0; k < 4; k++) store.pushChat({ ts: clock.now() - 12_000 + k * 200, author: 'v', text: 'omg', kind: 'text' });
      clock.advance(1000);
    }
    expect(out).toHaveLength(1);
    const moment = out[0].windowStart + WINDOW_BEFORE_MS;
    expect(moment - T0).toBeGreaterThanOrEqual(100_000);
    expect(moment - T0).toBeLessThanOrEqual(106_000);
  });

  it('stop() drains the candidate still waiting for its window', () => {
    const { engine, out } = runStream({ seconds: 130, spikes: [120] });
    expect(out).toHaveLength(0);
    const left = engine.stop();
    expect(left).toHaveLength(1);
    expect(left[0].windowEnd - T0).toBe(130_000);
  });
});
