import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppSettings } from '../../src/shared/types';
import { FakeClock } from '../../src/main/core/clock';
import { SignalStore } from '../../src/main/signals/SignalStore';
import { TriggerEngine } from '../../src/main/signals/TriggerEngine';
import { FrameSampler } from '../../src/main/obs/FrameSampler';
import { LevelMeter } from '../../src/main/obs/LevelMeter';
import { MicTranscriber } from '../../src/main/capture/MicTranscriber';
import { ClipCutter } from '../../src/main/clips/ClipCutter';
import { SessionManager } from '../../src/main/session/SessionManager';
import { memoryStore } from '../../src/main/db/Store';
import { defaultSettings } from '../../src/main/settings/Settings';
import type { HighlightJudge } from '../../src/main/ai/HighlightJudge';
import { connectedPair } from './harness';
import { replayFixture, tempDir } from './fixtures';

/** Wires the real main-process components to the mock OBS server and a real ffmpeg. */
export async function makeApp(opts: { judge?: HighlightJudge | null | ((store: SignalStore) => HighlightJudge); settings?: Partial<AppSettings>; replaySeconds?: number } = {}) {
  const pair = await connectedPair();
  const dir = tempDir();
  const fixture = replayFixture(opts.replaySeconds ?? 90);
  let n = 0;
  pair.server.onSaveReplay = () => {
    const p = join(dir, `Replay ${++n}.mkv`);
    copyFileSync(fixture, p);
    return p;
  };
  const clock = new FakeClock(Date.UTC(2026, 11, 7, 12, 50, 0));
  const settings: AppSettings = { ...defaultSettings(dir, dir), clipsDir: join(dir, 'clips'), micDevice: '', recordSignals: true, makeShorts: false, ...opts.settings };
  const db = memoryStore();
  const store = new SignalStore(clock);
  const trigger = new TriggerEngine(store, clock, { threshold: 0.6, sweeps: true });
  const frames = new FrameSampler(pair.obs, store, clock);
  const levels = new LevelMeter(pair.obs, store, clock, { mic: 'Mic/Aux', desktop: 'Desktop Audio' });
  const mic = new MicTranscriber(store, clock, { ffmpegPath: 'ffmpeg', whisperPath: 'whisper-cli', whisperModelPath: '', micDevice: '', tempDir: join(dir, 'tmp') });
  const cutter = new ClipCutter(pair.obs, clock, { ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', clipsDir: settings.clipsDir, deleteReplayAfterCut: true }, (row) => db.insertClip(row));
  const judge = typeof opts.judge === 'function' ? opts.judge(store) : opts.judge ?? null;
  const sessions = new SessionManager({ obs: pair.obs, clock, store, trigger, frames, levels, mic, cutter, db, settings: () => settings, chat: () => null, judge: () => judge });
  const banners: { level: string; text: string }[] = [];
  sessions.on('banner', (b: { level: string; text: string }) => banners.push(b));
  return { ...pair, dir, clock, settings, db, store, trigger, cutter, sessions, banners };
}
