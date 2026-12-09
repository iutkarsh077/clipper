import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { formatReplay, parseJsonl, replaySignals, type RecordedLine } from '../src/main/signals/replay';
import { tempDir } from './helpers/fixtures';

const T0 = Date.UTC(2026, 11, 7, 12, 0, 0);

/** A 10-minute recording: calm chat and mic, two loud moments, one quiet moment you marked. */
function recording(): RecordedLine[] {
  const out: RecordedLine[] = [{ type: 'session', ts: T0, data: { sessionId: 's', streamLatencyMs: 10_000 } }];
  const loud = [150, 400];
  for (let s = 0; s < 600; s++) {
    const t = T0 + s * 1000;
    const spiking = loud.some((x) => s >= x && s < x + 8);
    for (let k = 0; k < 10; k++) out.push({ type: 'level', ts: t + k * 100, data: { ts: t + k * 100, input: 'mic', peakDb: spiking ? -12 : -32 + (k % 4) } });
    if (s % 2 === 0) out.push({ type: 'frame', ts: t });
    if (s % 8 === 0) out.push({ type: 'chat', ts: t, data: { ts: t, author: 'a', text: 'nice', kind: 'text' } });
    if (spiking) for (let k = 0; k < 4; k++) out.push({ type: 'chat', ts: t + k * 200, data: { ts: t + k * 200, author: `v${k}`, text: 'LMAO 💀', kind: 'text' } });
  }
  out.push({ type: 'mark', ts: T0 + 153_000 });
  out.push({ type: 'manual-clip', ts: T0 + 405_000 });
  out.push({ type: 'mark', ts: T0 + 520_000 });
  return out;
}

describe('replay harness', () => {
  it('parses jsonl and skips a line cut off by a crash', () => {
    const lines = parseJsonl('{"type":"mark","ts":1}\n\n{"type":"level","ts":2,"data":{}}\n{"type":"cha');
    expect(lines.map((l) => l.type)).toEqual(['mark', 'level']);
  });

  it('finds the loud moments and reports the quiet mark as missed', () => {
    const r = replaySignals(recording(), { threshold: 0.6 });
    expect(r.triggers).toHaveLength(2);
    expect(r.hits).toEqual([T0 + 153_000, T0 + 405_000]);
    expect(r.missed).toEqual([T0 + 520_000]);
    expect(r.extra).toEqual([]);
    expect(formatReplay(r)).toMatch(/2\/3 marks caught, 0 triggers with no mark\n  missed marks at 0:08:40/);
  });

  it('lines up late chat with the mic for the same moment', () => {
    // Chat about the 150 s moment arrives ~11.5 s later. Scoring 12 s behind real time
    // sees the shout and the chat together, and stamps the trigger at the moment itself.
    const r = replaySignals(recording(), { threshold: 0.6 });
    expect(r.triggers[0] - T0).toBeGreaterThanOrEqual(150_000);
    expect(r.triggers[0] - T0).toBeLessThanOrEqual(154_000);
    // Scoring at real time instead never sees chat and mic together, so nothing fires.
    expect(replaySignals(recording(), { threshold: 0.6, lagMs: 0 }).triggers).toHaveLength(0);
  });

  it('a very high threshold catches nothing; a low one catches more', () => {
    expect(replaySignals(recording(), { threshold: 0.99 }).triggers).toHaveLength(0);
    expect(replaySignals(recording(), { threshold: 0.3 }).triggers.length).toBeGreaterThanOrEqual(2);
  });

  it('runs from the command line', () => {
    const f = join(tempDir(), 'signals.jsonl');
    writeFileSync(f, recording().map((l) => JSON.stringify(l)).join('\n'));
    const r = spawnSync('npx', ['tsx', 'tools/replay.ts', f, '--threshold', '0.6'], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/threshold 0\.60: 2 triggers/);
  }, 60_000);
});
