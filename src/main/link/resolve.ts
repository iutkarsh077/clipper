import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { run } from '../core/proc';

// Link mode: the user gives a YouTube channel link (or a live video link) and
// Clipper records the stream on their PC with yt-dlp + ffmpeg. yt-dlp is free
// and open source; nothing here signs in to YouTube.

/** Muxed HLS formats are what YouTube serves for live streams; cap at 1080p. */
export const LIVE_FORMAT = 'b[height<=1080][protocol^=m3u8]/b[protocol^=m3u8]/b';

/**
 * Newer yt-dlp needs a JavaScript runtime (Deno) to get YouTube's video
 * addresses. yt-dlp finds deno on PATH by itself; this also finds a deno.exe
 * put next to yt-dlp.exe, in C:\tools, or where Deno's installers put it, so
 * it works without touching PATH. Returns the extra yt-dlp arguments.
 */
export function jsRuntimeArgs(
  ytDlpPath: string,
  env: { exists: (p: string) => boolean; home?: string; localAppData?: string; windows: boolean } = {
    exists: existsSync, home: process.env.USERPROFILE ?? process.env.HOME, localAppData: process.env.LOCALAPPDATA, windows: process.platform === 'win32',
  },
): string[] {
  const exe = env.windows ? 'deno.exe' : 'deno';
  const places: string[] = [];
  if (isAbsolute(ytDlpPath)) places.push(join(dirname(ytDlpPath), exe));
  if (env.windows) places.push(join('C:\\tools', exe), join('C:\\tools', 'deno', exe));
  if (env.home) places.push(join(env.home, '.deno', 'bin', exe));
  if (env.windows && env.localAppData) places.push(join(env.localAppData, 'Microsoft', 'WinGet', 'Links', exe));
  const found = places.find((p) => env.exists(p));
  return found ? ['--js-runtimes', `deno:${found}`] : [];
}

/**
 * Turns what the user pasted into the URL yt-dlp should look at:
 * a channel (https://www.youtube.com/@name, /channel/UC…, /c/…, /user/…, or a
 * bare @name) becomes its /live page; a video, /live/ID or youtu.be link is
 * used as it is. Returns null when it isn't a YouTube link.
 */
export function liveUrlFor(input: string): string | null {
  let s = input.trim();
  if (!s) return null;
  if (/^@[\w.-]+$/.test(s)) return `https://www.youtube.com/${s}/live`;
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/^(www|m)\./, '');
  if (host === 'youtu.be') return /^\/[\w-]{6,}$/.test(u.pathname) ? `https://www.youtube.com/watch?v=${u.pathname.slice(1)}` : null;
  if (host !== 'youtube.com') return null;
  const path = u.pathname.replace(/\/+$/, '');
  const v = u.searchParams.get('v');
  if (path === '/watch' && v) return `https://www.youtube.com/watch?v=${v}`;
  const liveId = /^\/live\/([\w-]{6,})$/.exec(path);
  if (liveId) return `https://www.youtube.com/watch?v=${liveId[1]}`;
  const ch = /^\/(@[\w.-]+|channel\/[\w-]+|c\/[^/]+|user\/[^/]+)(\/.*)?$/.exec(path);
  if (ch) return `https://www.youtube.com/${ch[1]}/live`;
  return null;
}

export function buildResolveArgs(url: string, extra: string[] = []): string[] {
  return [
    ...extra, '--no-playlist', '--ignore-no-formats-error',
    '-f', LIVE_FORMAT,
    '-O', '%(id)s', '-O', '%(live_status)s', '-O', '%(title)s', '-O', 'urls',
    url,
  ];
}

export type LiveCheck =
  | { live: true; videoId: string; title: string; hlsUrl: string }
  | { live: false; reason: string };

/** The last yt-dlp line starting with the given tag, without the tag. */
function lastLine(stderr: string, tag: 'ERROR' | 'WARNING'): string {
  const l = stderr.split(/\r?\n/).map((x) => x.trim()).filter((x) => x.startsWith(`${tag}:`)).pop();
  return l ? l.slice(tag.length + 1).trim().slice(0, 300) : '';
}

const NEEDS_JS = /JavaScript runtime|challenge solv|Signature solving|n challenge|js-runtimes/i;
const DENO_HINT = 'yt-dlp now needs Deno, a free JavaScript runtime, to read YouTube video streams. Install it with "winget install DenoLand.Deno" (or put deno.exe in the same folder as yt-dlp.exe), then restart Clipper and press Check again.';

/**
 * Reads yt-dlp's printed lines (id, live_status, title, then the stream
 * address, or NA when yt-dlp found the video but no stream address).
 */
export function parseResolveOutput(code: number, stdout: string, stderr: string): LiveCheck {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const warning = lastLine(stderr, 'WARNING');
  if (code === 0 && lines.length >= 2) {
    const [videoId, status, title = ''] = lines;
    const url = lines.slice(3).find((l) => /^https?:\/\//.test(l));
    if (status === 'is_live') {
      if (url) return { live: true, videoId, title, hlsUrl: url };
      const hint = NEEDS_JS.test(stderr) ? DENO_HINT
        : `Update yt-dlp with "yt-dlp -U" and try again.${warning ? ` yt-dlp said: ${warning}` : ''}`;
      return { live: false, reason: `The channel is live now ("${title}"), but yt-dlp couldn't get the video stream, so Clipper can't record it yet. ${hint}` };
    }
    if (status === 'is_upcoming') return { live: false, reason: 'The stream is scheduled but hasn\'t started yet.' };
    if (status === 'was_live' || status === 'post_live') return { live: false, reason: 'That stream has ended.' };
    if (status === 'not_live' || status === 'NA') return { live: false, reason: 'That link is a regular video, not a live stream.' };
  }
  const err = lastLine(stderr, 'ERROR') || stderr.trim().split(/\r?\n/).pop()?.trim() || '';
  if (/not currently live|is not live|will begin|Premieres in|This live event/i.test(err)) return { live: false, reason: 'The channel isn\'t live right now. Clipper checks again every minute.' };
  if (/Unsupported URL|Incomplete YouTube ID|does not exist|not found|404/i.test(err)) return { live: false, reason: 'YouTube says that channel or video doesn\'t exist. Check the link.' };
  if (/Sign in to confirm/i.test(err)) return { live: false, reason: 'YouTube is asking yt-dlp to sign in (it sometimes does this to stop bots). Try again later, or update yt-dlp.' };
  if (NEEDS_JS.test(stderr) && code !== 0) return { live: false, reason: DENO_HINT };
  if (err && code !== 0) return { live: false, reason: `yt-dlp couldn't read that link: ${err.replace(/^(ERROR|WARNING):\s*/, '').slice(0, 300)}` };
  if (code === 0 && lines.length === 0) {
    return { live: false, reason: `yt-dlp found no live video at that link. If the channel is live, update yt-dlp with "yt-dlp -U" and try again.${warning ? ` yt-dlp said: ${warning}` : ''}` };
  }
  return { live: false, reason: `yt-dlp gave an answer Clipper didn't understand (exit code ${code}). Update yt-dlp with "yt-dlp -U" and try again.${warning ? ` yt-dlp said: ${warning}` : ''}` };
}

/** Asks yt-dlp whether the link is live now and, if so, for its HLS address. */
export async function checkLive(ytDlpPath: string, input: string): Promise<LiveCheck> {
  const url = liveUrlFor(input);
  if (!url) return { live: false, reason: 'That doesn\'t look like a YouTube channel or live link.' };
  let r;
  try {
    r = await run(ytDlpPath, buildResolveArgs(url, jsRuntimeArgs(ytDlpPath)), { timeoutMs: 60_000 });
  } catch (e) {
    return { live: false, reason: `Could not run yt-dlp (${(e as Error).message}). Install it and set its path on the Setup page.` };
  }
  return parseResolveOutput(r.code, r.stdout, r.stderr);
}
