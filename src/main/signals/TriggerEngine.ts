import { EventEmitter } from 'node:events';
import type { Candidate, SignalTick } from '@shared/types';
import type { Clock } from '../core/clock';
import { newId } from '../core/ids';
import type { SignalStore } from './SignalStore';

export const W = 10_000;                 // look-back for trigger signals (ms)
export const TICK_MS = 1_000;
export const TRIGGER_COOLDOWN_MS = 20_000;
export const SWEEP_EVERY_MS = 60_000;
export const WINDOW_BEFORE_MS = 45_000;
export const WINDOW_AFTER_MS = 15_000;
export const GRACE_MS = 6_000;           // wait after windowEnd so late signals arrive (§2 step 8)
export const MAX_MERGED_WINDOW_MS = 120_000;
export const BASELINE_HALF_LIFE_MS = 5 * 60_000;
export const MIC_FLOOR_DB = -60;

export const KEYWORDS = ['clip', 'lol', 'lmao', 'lmfao', 'omg', 'wtf', 'kekw', 'pog', 'poggers', '?!', '😂', '🤣', '💀', '😭'] as const;

export const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : Number.isFinite(x) ? x : 0);

export interface ScoreInputs {
  chatRatio: number;  // chat rate vs baseline
  loudDb: number;     // mic dB over baseline
  keywords: number;   // messages with a keyword
  money: number;      // super chats / stickers / new members
}

/** Design §4 weights. 4x chat = full marks, +12 dB = full marks, 5 keyword messages = full marks. */
export function triggerScore(i: ScoreInputs): number {
  return 0.40 * clamp01((i.chatRatio - 1) / 3)
       + 0.30 * clamp01(i.loudDb / 12)
       + 0.20 * clamp01(i.keywords / 5)
       + 0.10 * (i.money > 0 ? 1 : 0);
}

/** Exponential moving average with a time half-life. */
export class Baseline {
  chatRate: number | null = null;
  micDb: number | null = null;
  constructor(private halfLifeMs = BASELINE_HALF_LIFE_MS) {}
  update(chatRate: number, micPeakDb: number, dtMs = TICK_MS) {
    const a = 1 - Math.pow(0.5, dtMs / this.halfLifeMs);
    this.chatRate = this.chatRate == null ? chatRate : this.chatRate + a * (chatRate - this.chatRate);
    if (micPeakDb > -100) {
      const v = Math.max(micPeakDb, MIC_FLOOR_DB);
      this.micDb = this.micDb == null ? v : this.micDb + a * (v - this.micDb);
    }
  }
}

/** Fraction of the shorter window covered by the overlap. */
export function overlapFraction(a: { windowStart: number; windowEnd: number }, b: { windowStart: number; windowEnd: number }): number {
  const ov = Math.min(a.windowEnd, b.windowEnd) - Math.max(a.windowStart, b.windowStart);
  if (ov <= 0) return 0;
  return ov / Math.min(a.windowEnd - a.windowStart, b.windowEnd - b.windowStart);
}

/** Candidates waiting for their window to fill, with >50 % overlaps merged (§2 step 7). */
export class CandidateQueue {
  items: Candidate[] = [];
  add(c: Candidate): Candidate {
    for (const e of this.items) {
      const mergedLen = Math.max(e.windowEnd, c.windowEnd) - Math.min(e.windowStart, c.windowStart);
      if (overlapFraction(e, c) > 0.5 && mergedLen <= MAX_MERGED_WINDOW_MS) {
        e.windowStart = Math.min(e.windowStart, c.windowStart);
        e.windowEnd = Math.max(e.windowEnd, c.windowEnd);
        if (c.kind === 'trigger') {
          e.reason = e.kind === 'sweep' ? c.reason : `${e.reason}; ${c.reason}`;
          e.kind = 'trigger';
        }
        return e;
      }
    }
    this.items.push(c);
    return c;
  }
  /** Remove and return candidates whose window plus grace has passed. */
  takeReady(now: number): Candidate[] {
    const ready = this.items.filter((c) => now >= c.windowEnd + GRACE_MS);
    this.items = this.items.filter((c) => !ready.includes(c));
    return ready;
  }
  /** Remove everything (session end): windows that have not finished are cut short at `now`. */
  drain(now: number): Candidate[] {
    const all = this.items.map((c) => ({ ...c, windowEnd: Math.min(c.windowEnd, now) }));
    this.items = [];
    return all.filter((c) => c.windowEnd - c.windowStart >= 10_000);
  }
  get size() { return this.items.length; }
}

export interface TriggerEngineOptions {
  threshold: number;        // default 0.6
  sweeps: boolean;          // create sweep candidates (off when auto-clip is off)
  /**
   * How far behind real time to score. Chat is stamped back by the stream
   * latency, so chat about a moment only arrives `latency` later; scoring
   * now - lagMs lines chat up with the mic for the same moment. Use
   * streamLatencyMs + 2000 (chat delivery) when chat is on, 0 when it is off.
   */
  lagMs?: number;
  /**
   * Where lagMs should be, asked every tick (link mode: how late chat is
   * actually arriving). lagMs moves toward it by at most LAG_STEP_MS a tick,
   * so scored time never runs backwards.
   */
  lagTarget?: () => number | null;
}

export const LAG_STEP_MS = 500;

/**
 * Every second, scores the recent past from cheap signals and decides *when to
 * ask* Claude. Emits 'tick' (SignalTick) and 'candidate' (Candidate, ready to judge).
 */
export class TriggerEngine extends EventEmitter {
  readonly baseline = new Baseline();
  readonly queue = new CandidateQueue();
  private lastTriggerAt = -Infinity;
  private lastActivityAt: number;
  private timer: { clear(): void } | null = null;
  private sessionId = '';

  constructor(private store: SignalStore, private clock: Clock, public opts: TriggerEngineOptions) {
    super();
    this.lastActivityAt = clock.now();
  }

  start(sessionId: string) {
    this.sessionId = sessionId;
    this.lastActivityAt = this.scoredNow();
    this.lastTriggerAt = -Infinity;
    this.timer?.clear();
    this.timer = this.clock.setInterval(() => this.tick(this.clock.now()), TICK_MS);
  }

  stop(): Candidate[] {
    this.timer?.clear();
    this.timer = null;
    return this.queue.drain(this.clock.now());
  }

  /** Scored time, behind the wall clock by lagMs. */
  private scoredNow() { return this.clock.now() - (this.opts.lagMs ?? 0); }

  /** Called by the judge so sweeps only cover time nobody looked at. */
  markJudged(now: number) { this.lastActivityAt = Math.max(this.lastActivityAt, now); }

  measure(now: number): ScoreInputs & { chatRate: number; micPeak: number } {
    const s = this.store;
    const chatRate = s.chatCount(now - W, now) / (W / 60_000);
    const chatRatio = chatRate / Math.max(this.baseline.chatRate ?? 0, 5);
    const micPeak = s.peakDb('mic', now - 5_000, now);
    const loudDb = micPeak > -100 && this.baseline.micDb != null ? micPeak - this.baseline.micDb : 0;
    const keywords = s.chatMatches(now - W, now, KEYWORDS);
    const money = s.chatKinds(now - W, now, ['superChat', 'superSticker', 'newSponsor']);
    return { chatRate, chatRatio, loudDb, keywords, money, micPeak };
  }

  tick(wallNow: number) {
    const target = this.opts.lagTarget?.();
    if (target != null && Number.isFinite(target)) {
      const cur = this.opts.lagMs ?? 0;
      this.opts.lagMs = cur + Math.max(-LAG_STEP_MS, Math.min(LAG_STEP_MS, target - cur));
    }
    // Score the moment `lag` ago, once every signal about it has arrived.
    const now = wallNow - (this.opts.lagMs ?? 0);
    const m = this.measure(now);
    const score = triggerScore(m);
    const lastSecPeak = this.store.peakDb('mic', now - 1_000, now);
    this.emit('tick', {
      ts: now,
      chatPerMin: Math.round(m.chatRate * 10) / 10,
      micDb: Math.round(lastSecPeak),
      micOverBaseline: Math.round(m.loudDb * 10) / 10,
      triggerScore: Math.round(score * 100) / 100,
    } satisfies SignalTick);

    this.baseline.update(m.chatRate, lastSecPeak);

    if (score >= this.opts.threshold && now - this.lastTriggerAt > TRIGGER_COOLDOWN_MS) {
      this.lastTriggerAt = now;
      this.lastActivityAt = now;
      this.emit('queued', this.queue.add({ id: newId(), sessionId: this.sessionId, kind: 'trigger', reason: describe(m, this.store, now), windowStart: now - WINDOW_BEFORE_MS, windowEnd: now + WINDOW_AFTER_MS, createdAt: now }));
    } else if (this.opts.sweeps && now - this.lastActivityAt > SWEEP_EVERY_MS) {
      this.lastActivityAt = now;
      this.emit('queued', this.queue.add({ id: newId(), sessionId: this.sessionId, kind: 'sweep', reason: 'sweep', windowStart: now - SWEEP_EVERY_MS, windowEnd: now, createdAt: now }));
    }

    for (const c of this.queue.takeReady(wallNow)) this.emit('candidate', c);
  }
}

/** "chat x4.2, mic +15 dB, kw: lol x9, super chat" */
export function describe(m: ScoreInputs, store: SignalStore, now: number): string {
  const parts: string[] = [];
  if (m.chatRatio > 1.2) parts.push(`chat x${m.chatRatio.toFixed(1)}`);
  if (m.loudDb >= 3) parts.push(`mic +${Math.round(m.loudDb)} dB`);
  if (m.keywords > 0) {
    let best = '';
    let bestN = 0;
    for (const k of KEYWORDS) {
      const n = store.chatMatches(now - W, now, [k]);
      if (n > bestN) { bestN = n; best = k; }
    }
    parts.push(`kw: ${best.toUpperCase()} x${bestN}`);
  }
  if (m.money > 0) parts.push(`${m.money} super chat/member`);
  return parts.join(', ') || 'trigger';
}
