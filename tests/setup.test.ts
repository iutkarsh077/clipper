import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectTools, toolFound, toolReport, type DetectEnv } from '../src/main/settings/detectTools';
import { SettingsStore, defaultSettings } from '../src/main/settings/Settings';
import { tempDir } from './helpers/fixtures';

const winEnv = (files: string[], pathDirs: string[] = []): DetectEnv => ({
  pathDirs, roots: ['C:\\tools', 'C:\\Users\\u\\tools'], exists: (p) => files.includes(p), windows: true,
});

describe('finding the tools on a Windows PC', () => {
  const base = { ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', ytDlpPath: 'yt-dlp', whisperPath: 'whisper-cli', whisperModelPath: '' };

  it('fills in whisper and its model from C:\\tools\\whisper', () => {
    const j = (...p: string[]) => join(...p); // host separator, same as the code under test
    const env = winEnv([j('C:\\tools', 'whisper', 'whisper-cli.exe'), j('C:\\tools', 'whisper', 'ggml-base.en.bin')]);
    expect(detectTools(base, env)).toEqual({ whisperPath: j('C:\\tools', 'whisper', 'whisper-cli.exe'), whisperModelPath: j('C:\\tools', 'whisper', 'ggml-base.en.bin') });
  });

  it('leaves tools that are already on PATH alone, and finds ffmpeg\\bin and yt-dlp.exe', () => {
    const j = (...p: string[]) => join(...p);
    const env = winEnv([j('D:\\bin', 'yt-dlp.exe'), j('C:\\tools', 'ffmpeg', 'bin', 'ffmpeg.exe'), j('C:\\tools', 'ffmpeg', 'bin', 'ffprobe.exe')], ['D:\\bin']);
    expect(detectTools(base, env)).toEqual({ ffmpegPath: j('C:\\tools', 'ffmpeg', 'bin', 'ffmpeg.exe'), ffprobePath: j('C:\\tools', 'ffmpeg', 'bin', 'ffprobe.exe') });
    expect(toolFound('yt-dlp', env)).toBe(true);
  });

  it('keeps a path you set yourself if it exists, and reports what is missing', () => {
    const env = winEnv(['E:\\my\\ffmpeg.exe']);
    const s = { ...base, ffmpegPath: 'E:\\my\\ffmpeg.exe' };
    expect(detectTools(s, env)).toEqual({});
    expect(toolReport(s, env)).toEqual({ ffmpegPath: true, ffprobePath: false, ytDlpPath: false, whisperPath: false, whisperModelPath: false });
  });
});

describe('settings', () => {
  it('starts in link mode', () => {
    const d = tempDir();
    expect(new SettingsStore(join(d, 'settings.json'), defaultSettings(d, d)).get().sourceMode).toBe('link');
  });
  it('moves settings saved by the older Setup page (with OBS) to link mode', () => {
    const d = tempDir();
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'settings.json'), JSON.stringify({ sourceMode: 'obs', clipsDir: 'X' }));
    const s = new SettingsStore(join(d, 'settings.json'), defaultSettings(d, d)).get();
    expect(s).toMatchObject({ sourceMode: 'link', clipsDir: 'X', setupVersion: 2 });
  });
  it('keeps OBS mode when settings.json asks for it on purpose', () => {
    const d = tempDir();
    writeFileSync(join(d, 'settings.json'), JSON.stringify({ sourceMode: 'obs', setupVersion: 2 }));
    expect(new SettingsStore(join(d, 'settings.json'), defaultSettings(d, d)).get().sourceMode).toBe('obs');
  });
});
