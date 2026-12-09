import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import type { AppSettings } from '@shared/types';

type ToolKey = 'ffmpegPath' | 'ffprobePath' | 'ytDlpPath' | 'whisperPath' | 'whisperModelPath';

export interface DetectEnv {
  /** PATH entries to search for bare command names. */
  pathDirs: string[];
  /** Usually C:\tools, the user profile's tools folder, and the app's own folder. */
  roots: string[];
  exists: (p: string) => boolean;
  windows: boolean;
}

export function defaultDetectEnv(extraRoots: string[] = []): DetectEnv {
  const windows = process.platform === 'win32';
  const home = process.env.USERPROFILE ?? process.env.HOME ?? '';
  const roots = windows
    ? ['C:\\tools', join(home, 'tools'), join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WinGet', 'Links'), ...extraRoots]
    : ['/usr/local/bin', '/usr/bin', join(home, 'tools'), ...extraRoots];
  return { pathDirs: (process.env.PATH ?? '').split(delimiter).filter(Boolean), roots, exists: existsSync, windows };
}

const exe = (name: string, env: DetectEnv) => (env.windows ? `${name}.exe` : name);

/** Where each tool usually ends up after unzipping the release (relative to a root). */
function candidates(key: ToolKey, env: DetectEnv): string[] {
  const e = (n: string) => exe(n, env);
  switch (key) {
    case 'ffmpegPath': return [join('ffmpeg', 'bin', e('ffmpeg')), e('ffmpeg')];
    case 'ffprobePath': return [join('ffmpeg', 'bin', e('ffprobe')), e('ffprobe')];
    case 'ytDlpPath': return [e('yt-dlp'), join('yt-dlp', e('yt-dlp'))];
    case 'whisperPath': return [join('whisper', e('whisper-cli')), join('whisper', 'Release', e('whisper-cli')), e('whisper-cli')];
    case 'whisperModelPath': return [join('whisper', 'ggml-base.en.bin'), join('whisper', 'models', 'ggml-base.en.bin')];
  }
}

const COMMAND: Record<ToolKey, string | null> = {
  ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', ytDlpPath: 'yt-dlp', whisperPath: 'whisper-cli', whisperModelPath: null,
};

/** Is this setting usable: a file that exists, or a command found on PATH? */
export function toolFound(value: string, env: DetectEnv): boolean {
  if (!value) return false;
  if (isAbsolute(value) || /[\\/]/.test(value)) return env.exists(value);
  const names = env.windows && !/\.exe$/i.test(value) ? [`${value}.exe`, value] : [value];
  return env.pathDirs.some((d) => names.some((n) => env.exists(join(d, n))));
}

/**
 * For each tool setting that doesn't point at anything, looks in the usual
 * places (e.g. C:\tools\whisper\whisper-cli.exe) and returns the paths it
 * found. Settings that already work are left alone.
 */
export function detectTools(s: Pick<AppSettings, ToolKey>, env: DetectEnv): Partial<Pick<AppSettings, ToolKey>> {
  const patch: Partial<Pick<AppSettings, ToolKey>> = {};
  for (const key of Object.keys(COMMAND) as ToolKey[]) {
    if (toolFound(s[key], env)) continue;
    for (const root of env.roots) {
      const hit = candidates(key, env).map((c) => join(root, c)).find((p) => env.exists(p));
      if (hit) { patch[key] = hit; break; }
    }
  }
  return patch;
}

export function toolReport(s: Pick<AppSettings, ToolKey>, env: DetectEnv): Record<ToolKey, boolean> {
  return {
    ffmpegPath: toolFound(s.ffmpegPath, env),
    ffprobePath: toolFound(s.ffprobePath, env),
    ytDlpPath: toolFound(s.ytDlpPath, env),
    whisperPath: toolFound(s.whisperPath, env),
    whisperModelPath: toolFound(s.whisperModelPath, env),
  };
}
