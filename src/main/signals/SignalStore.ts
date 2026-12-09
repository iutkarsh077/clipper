import type { Clock } from '../core/clock';

export interface Frame { ts: number; jpegBase64: string; }
export interface LevelSample { ts: number; input: 'mic' | 'desktop'; peakDb: number; }
export interface TranscriptLine { ts: number; text: string; }
export type ChatKind = 'text' | 'superChat' | 'superSticker' | 'newSponsor';
export interface ChatMessage { ts: number; author: string; text: string; kind: ChatKind; }

export type SignalEvent =
  | { type: 'frame'; data: Frame }
  | { type: 'level'; data: LevelSample }
  | { type: 'transcript'; data: TranscriptLine }
  | { type: 'chat'; data: ChatMessage };

/** Ring buffer pruned by age. Items are kept sorted by ts (late chat is inserted in place). */
class TimeRing<T extends { ts: number }> {
  items: T[] = [];
  constructor(private maxAgeMs: number, private maxItems: number) {}
  push(item: T, now: number) {
    const a = this.items;
    if (!a.length || a[a.length - 1].ts <= item.ts) a.push(item);
    else {
      let i = a.length - 1;
      while (i > 0 && a[i - 1].ts > item.ts) i--;
      a.splice(i, 0, item);
    }
    this.prune(now);
  }
  prune(now: number) {
    const cutoff = now - this.maxAgeMs;
    let drop = 0;
    while (drop < this.items.length && this.items[drop].ts < cutoff) drop++;
    if (this.items.length - drop > this.maxItems) drop = this.items.length - this.maxItems;
    if (drop) this.items.splice(0, drop);
  }
  /** Items with from <= ts < to. */
  range(from: number, to: number): T[] {
    const a = this.items;
    let lo = 0, hi = a.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (a[m].ts < from) lo = m + 1; else hi = m; }
    const out: T[] = [];
    for (let i = lo; i < a.length && a[i].ts < to; i++) out.push(a[i]);
    return out;
  }
  clear() { this.items = []; }
}

const RETAIN_MS = 5 * 60_000;

/**
 * In-memory ring buffers (last 5 min) of frames, levels, transcript and chat,
 * all keyed by the same clock (design §1).
 */
export class SignalStore {
  readonly frames = new TimeRing<Frame>(RETAIN_MS, 200);
  readonly levels = new TimeRing<LevelSample>(RETAIN_MS, 2 * 3000 + 100);
  readonly transcript = new TimeRing<TranscriptLine>(RETAIN_MS, 1000);
  readonly chat = new TimeRing<ChatMessage>(RETAIN_MS, 20_000);
  private listeners: ((e: SignalEvent) => void)[] = [];

  constructor(private clock: Clock) {}

  /** Observe every pushed signal (used by the signal recorder). */
  subscribe(fn: (e: SignalEvent) => void) {
    this.listeners.push(fn);
    return () => { this.listeners = this.listeners.filter((x) => x !== fn); };
  }
  private notify(e: SignalEvent) { for (const l of this.listeners) l(e); }

  pushFrame(f: Frame) { this.frames.push(f, this.clock.now()); this.notify({ type: 'frame', data: f }); }
  pushLevel(l: LevelSample) { this.levels.push(l, this.clock.now()); this.notify({ type: 'level', data: l }); }
  pushTranscript(t: TranscriptLine) { this.transcript.push(t, this.clock.now()); this.notify({ type: 'transcript', data: t }); }
  pushChat(m: ChatMessage) { this.chat.push(m, this.clock.now()); this.notify({ type: 'chat', data: m }); }

  clear() { this.frames.clear(); this.levels.clear(); this.transcript.clear(); this.chat.clear(); }

  chatCount(from: number, to: number): number { return this.chat.range(from, to).length; }

  /** Number of chat messages in [from, to) that contain any keyword (case-insensitive). */
  chatMatches(from: number, to: number, keywords: readonly string[]): number {
    const kws = keywords.map((k) => k.toLowerCase());
    let n = 0;
    for (const m of this.chat.range(from, to)) {
      const t = m.text.toLowerCase();
      if (kws.some((k) => (/^[a-z]+$/.test(k) ? new RegExp(`\\b${k}\\b`).test(t) : t.includes(k)))) n++;
    }
    return n;
  }

  chatKinds(from: number, to: number, kinds: readonly ChatKind[]): number {
    return this.chat.range(from, to).filter((m) => kinds.includes(m.kind)).length;
  }

  /** Peak dB of an input in [from, to); -100 when there are no samples. */
  peakDb(input: 'mic' | 'desktop', from: number, to: number): number {
    let peak = -100;
    for (const l of this.levels.range(from, to)) if (l.input === input && l.peakDb > peak) peak = l.peakDb;
    return peak;
  }

  /** Peak dB per whole second across [from, to). */
  peaksPerSecond(input: 'mic' | 'desktop', from: number, to: number): number[] {
    const n = Math.max(0, Math.ceil((to - from) / 1000));
    const out = new Array<number>(n).fill(-100);
    for (const l of this.levels.range(from, to)) {
      if (l.input !== input) continue;
      const i = Math.floor((l.ts - from) / 1000);
      if (l.peakDb > out[i]) out[i] = l.peakDb;
    }
    return out.map((x) => Math.round(x));
  }

  /** Up to `count` frames evenly spread across [from, to). */
  sampleFrames(from: number, to: number, count: number): Frame[] {
    const all = this.frames.range(from, to);
    if (all.length <= count) return all;
    const out: Frame[] = [];
    const step = (to - from) / count;
    let j = 0;
    for (let i = 0; i < count; i++) {
      const target = from + step * (i + 0.5);
      while (j + 1 < all.length && Math.abs(all[j + 1].ts - target) <= Math.abs(all[j].ts - target)) j++;
      if (!out.length || out[out.length - 1] !== all[j]) out.push(all[j]);
    }
    return out;
  }

  transcriptBetween(from: number, to: number) { return this.transcript.range(from, to); }
  chatBetween(from: number, to: number) { return this.chat.range(from, to); }
}
