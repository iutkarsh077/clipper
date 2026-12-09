import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeApp } from './helpers/session';
import { waitFor } from './helpers/harness';
import { firstFrameLuma, probeDuration, secondForLuma } from './helpers/fixtures';

describe('M1: session start/stop and the "clip last 60 s" hotkey', () => {
  it('starts a session and the Replay Buffer when the stream starts, and restores it on stop', async () => {
    const app = await makeApp();
    app.server.startStream();
    await waitFor(() => app.sessions.sessionId !== null);
    await waitFor(() => app.server.state.replayBuffer);
    const sid = app.sessions.sessionId!;
    expect(await app.db.getSession(sid)).toMatchObject({ model: 'claude-haiku-5-5', ended_at: null });
    app.server.stopStream();
    await waitFor(() => app.sessions.sessionId === null);
    expect(app.server.state.replayBuffer).toBe(false); // we started it, so we stop it
    expect((await app.db.getSession(sid))!.ended_at).toBeTypeOf('number');
    await app.close();
  });

  it('leaves a Replay Buffer the user already had running', async () => {
    const app = await makeApp();
    app.server.state.replayBuffer = true;
    app.server.startStream();
    await waitFor(() => app.sessions.sessionId !== null);
    app.server.stopStream();
    await waitFor(() => app.sessions.sessionId === null);
    expect(app.server.state.replayBuffer).toBe(true);
    expect(app.server.requests.some((r) => r.requestType === 'StartReplayBuffer')).toBe(false);
    await app.close();
  });

  it('picks up a stream that was already live when the app connected', async () => {
    const app = await makeApp();
    app.server.state.streaming = true;
    await app.obs.disconnect();
    await app.obs.connect();
    await waitFor(() => app.sessions.sessionId !== null);
    await app.close();
  });

  it('produces a correct 60 s MP4 + thumbnail from the Replay Buffer', async () => {
    const app = await makeApp();
    app.server.startStream();
    await waitFor(() => app.sessions.sessionId !== null);
    const t0 = Date.now();
    const row = await app.sessions.clipNow();
    const elapsed = Date.now() - t0;
    console.log(`hotkey -> MP4 on disk: ${elapsed} ms (1080p30 source, this cloud CPU)`);

    expect(existsSync(row.path)).toBe(true);
    expect(row.path).toMatch(/[\\/]\d{8}-\d{6}_manual-clip\.mp4$/);
    expect(row.thumb_path && existsSync(row.thumb_path)).toBe(true);
    expect(probeDuration(row.path)).toBeGreaterThan(59.9);
    expect(probeDuration(row.path)).toBeLessThan(60.2);
    // The file is 90 s and ends "now", so the last 60 s start at second 30.
    expect(secondForLuma(firstFrameLuma(row.path))).toBe(30);
    expect(row.end_ts - row.start_ts).toBe(60_000);
    expect(await app.db.listClips(row.session_id)).toHaveLength(1);
    // replay file removed after cutting
    expect(readdirSync(app.dir).filter((f) => f.endsWith('.mkv'))).toEqual([]);
    // signal log records the manual clip for the replay harness
    const log = readFileSync(join(app.settings.clipsDir, app.sessions.sessionId!, 'signals.jsonl'), 'utf8');
    expect(log).toContain('"type":"manual-clip"');
    await app.close();
  });

  it('serves several queued clips from one SaveReplayBuffer', async () => {
    const app = await makeApp();
    app.server.state.replayBuffer = true;
    const now = app.clock.now();
    const [a, b] = await Promise.all([
      app.cutter.cut({ sessionId: 's', candidateId: 'c1', clipStart: now - 80_000, clipEnd: now - 60_000, title: 'First', category: 'fail', score: 80 }),
      app.cutter.cut({ sessionId: 's', candidateId: 'c2', clipStart: now - 25_000, clipEnd: now - 10_000, title: 'Second', category: 'play', score: 90 }),
    ]);
    expect(app.server.requests.filter((r) => r.requestType === 'SaveReplayBuffer')).toHaveLength(1);
    expect(secondForLuma(firstFrameLuma(a.path))).toBe(10);
    // A 15 s request grows evenly to the 20 s minimum: it starts 2.5 s earlier.
    expect(secondForLuma(firstFrameLuma(b.path))).toBe(62);
    expect(probeDuration(a.path)).toBeCloseTo(20, 0);
    expect(probeDuration(b.path)).toBeCloseTo(20, 0);
    await app.close();
  });

  it('works without a live stream (manual session) and fails clearly when the Replay Buffer is off', async () => {
    const app = await makeApp();
    await expect(app.sessions.clipNow()).rejects.toThrow(/Replay Buffer/);
    app.server.state.replayBuffer = true;
    const row = await app.sessions.clipNow();
    expect(row.session_id).toMatch(/^manual-\d{8}$/);
    await app.close();
  });
});
