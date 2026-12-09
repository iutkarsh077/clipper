import { FakeClock } from '../core/clock';
import { SignalStore, type ChatMessage, type LevelSample, type TranscriptLine } from './SignalStore';
import { TriggerEngine } from './TriggerEngine';

/** One line of a session's signals.jsonl. */
export interface RecordedLine { type: string; ts: number; data?: unknown; }

export interface ReplayResult {
  threshold: number;
  triggers: number[];      // times the trigger engine fired
  marks: number[];         // Ctrl+Shift+M marks and hotkey clips
  hits: number[];          // marks with a trigger within ±matchMs
  missed: number[];        // marks with no trigger near them
  extra: number[];         // triggers with no mark near them
  sweeps: number;
  start: number;
  end: number;
}

export function parseJsonl(text: string): RecordedLine[] {
  const out: RecordedLine[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const o = JSON.parse(line) as RecordedLine;
      if (typeof o.type === 'string' && typeof o.ts === 'number') out.push(o);
    } catch { /* a line cut off by a crash */ }
  }
  return out;
}

/**
 * Feeds a recorded session through SignalStore + TriggerEngine on a fake clock
 * and compares where it would have triggered with where you marked moments.
 * Signals are pushed when they would have arrived: chat after the stream
 * latency + 2 s (its stored ts is already corrected back), speech 6 s after it
 * was said. Like the live app, the engine scores latency + 2 s behind.
 */
export function replaySignals(lines: RecordedLine[], opts: { threshold: number; sweeps?: boolean; matchMs?: number; lagMs?: number }): ReplayResult {
  const matchMs = opts.matchMs ?? 15_000;
  const session = lines.find((l) => l.type === 'session');
  const latency = (session?.data as { streamLatencyMs?: number } | undefined)?.streamLatencyMs ?? 10_000;
  const arrival = (l: RecordedLine) => (l.type === 'chat' ? l.ts + latency + 1500 : l.type === 'transcript' ? l.ts + 6_000 : l.ts);
  const events = lines
    .filter((l) => ['level', 'chat', 'transcript', 'frame', 'mark', 'manual-clip'].includes(l.type))
    .map((l, i) => ({ l, at: arrival(l), i }))
    .sort((a, b) => a.at - b.at || a.i - b.i);
  const start = Math.min(session?.ts ?? Infinity, ...(events.length ? [events[0].at] : [0]));
  const end = events.length ? events[events.length - 1].at : start;

  const clock = new FakeClock(start);
  const store = new SignalStore(clock);
  const hasChat = lines.some((l) => l.type === 'chat');
  const engine = new TriggerEngine(store, clock, { threshold: opts.threshold, sweeps: opts.sweeps ?? false, lagMs: opts.lagMs ?? (hasChat ? latency + 2000 : 0) });
  const triggers: number[] = [];
  let sweeps = 0;
  const add = engine.queue.add.bind(engine.queue);
  engine.queue.add = (c) => {
    if (c.kind === 'trigger') triggers.push(c.createdAt); else sweeps++;
    return add(c);
  };
  const marks: number[] = [];
  engine.start('replay');
  for (const { l, at } of events) {
    if (at > clock.now()) clock.advance(at - clock.now());
    switch (l.type) {
      case 'level': store.pushLevel(l.data as LevelSample); break;
      case 'chat': store.pushChat(l.data as ChatMessage); break;
      case 'transcript': store.pushTranscript(l.data as TranscriptLine); break;
      case 'frame': store.pushFrame({ ts: l.ts, jpegBase64: '' }); break;
      case 'mark': case 'manual-clip': marks.push(l.ts); break;
    }
  }
  clock.advance(20_000);
  engine.stop();

  const near = (t: number, list: number[]) => list.some((x) => Math.abs(x - t) <= matchMs);
  return {
    threshold: opts.threshold,
    triggers, marks, sweeps, start, end,
    hits: marks.filter((m) => near(m, triggers)),
    missed: marks.filter((m) => !near(m, triggers)),
    extra: triggers.filter((t) => !near(t, marks)),
  };
}

export function formatReplay(r: ReplayResult): string {
  const at = (t: number) => {
    const s = Math.round((t - r.start) / 1000);
    return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  };
  const mins = Math.max(1, (r.end - r.start) / 60_000);
  return [
    `threshold ${r.threshold.toFixed(2)}: ${r.triggers.length} triggers (${(r.triggers.length / mins * 60).toFixed(1)}/hour), ` +
      `${r.hits.length}/${r.marks.length} marks caught, ${r.extra.length} triggers with no mark`,
    r.missed.length ? `  missed marks at ${r.missed.map(at).join(', ')}` : '',
    r.extra.length ? `  unmarked triggers at ${r.extra.map(at).join(', ')}` : '',
  ].filter(Boolean).join('\n');
}
