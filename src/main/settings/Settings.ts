import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AppSettings } from '@shared/types';
import { DEFAULT_MODEL } from '@shared/models';

export function defaultSettings(home: string, tempDir: string): AppSettings {
  void tempDir;
  return {
    obsHost: '127.0.0.1',
    obsPort: 4455,
    micDevice: '',
    micInputName: 'Mic/Aux',
    desktopInputName: 'Desktop Audio',
    whisperPath: 'whisper-cli',
    whisperModelPath: '',
    ffmpegPath: 'ffmpeg',
    ffprobePath: 'ffprobe',
    clipsDir: join(home, 'Videos', 'Clipper'),
    model: DEFAULT_MODEL,
    scoreThreshold: 70,
    triggerThreshold: 0.6,
    streamLatencyMs: 10_000,
    spendCapUsd: 1,
    hotkey: 'CommandOrControl+Shift+C',
    manualClipSeconds: 60,
    autoClip: true,
    googleClientId: '',
    recordSignals: true,
    sourceMode: 'link',
    youtubeLink: '',
    ytDlpPath: 'yt-dlp',
    setupVersion: 2,
    makeShorts: true,
  };
}

/** Plain JSON settings file (non-secret values only). */
export class SettingsStore {
  private value: AppSettings;
  constructor(private file: string, defaults: AppSettings) {
    let saved: Partial<AppSettings> = {};
    try { saved = JSON.parse(readFileSync(file, 'utf8')); } catch { /* first run */ }
    // Settings saved before the link-only Setup page may say OBS, which the page can no longer change.
    if (saved && !saved.setupVersion) { delete saved.sourceMode; saved.setupVersion = defaults.setupVersion; }
    // Clipper used to keep the clip list in MongoDB; that setting is gone.
    if (saved) delete (saved as Record<string, unknown>).mongoUrl;
    this.value = { ...defaults, ...saved };
  }
  get(): AppSettings { return this.value; }
  update(patch: Partial<AppSettings>): AppSettings {
    this.value = { ...this.value, ...patch };
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.value, null, 2));
    return this.value;
  }
}
