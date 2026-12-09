/**
 * One clock for the whole app (design §1): every signal is stamped with
 * clock.now() in the main process when it is received. Tests and the replay
 * harness swap in a FakeClock.
 */
export interface Clock {
  now(): number;
  setInterval(fn: () => void, ms: number): { clear(): void };
  setTimeout(fn: () => void, ms: number): { clear(): void };
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setInterval(fn, ms) {
    const h = setInterval(fn, ms);
    return { clear: () => clearInterval(h) };
  },
  setTimeout(fn, ms) {
    const h = setTimeout(fn, ms);
    return { clear: () => clearTimeout(h) };
  },
};

interface Timer { at: number; every: number | null; fn: () => void; id: number; }

/** Deterministic clock: advance(ms) fires due timers in order. */
export class FakeClock implements Clock {
  private t: number;
  private timers: Timer[] = [];
  private nextId = 1;
  constructor(start = 1_700_000_000_000) { this.t = start; }
  now() { return this.t; }
  setInterval(fn: () => void, ms: number) { return this.add(fn, ms, ms); }
  setTimeout(fn: () => void, ms: number) { return this.add(fn, ms, null); }
  private add(fn: () => void, ms: number, every: number | null) {
    const timer: Timer = { at: this.t + ms, every, fn, id: this.nextId++ };
    this.timers.push(timer);
    return { clear: () => { this.timers = this.timers.filter((x) => x !== timer); } };
  }
  advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      const due = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.t = due.at;
      if (due.every != null) due.at += due.every; else this.timers = this.timers.filter((x) => x !== due);
      due.fn();
    }
    this.t = end;
  }
  set(t: number) { this.t = t; }
}
