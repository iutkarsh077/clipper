import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { log } from '../core/log';
import { run } from '../core/proc';

// Link mode: the user gives a YouTube channel link (or a live video link) and
// Clipper records the stream on their PC with yt-dlp + ffmpeg. yt-dlp is free
// and open source; nothing here signs in to YouTube.

/**
 * Which stream to record, first match wins: one HLS stream with sound
 * (capped at 1080p), then separate HLS video + audio, then anything with
 * video and sound in one, then any video + audio pair. A pair makes yt-dlp
 * print two addresses, and the recorder reads both.
 */
export const LIVE_FORMAT = [
  'b[height<=1080][protocol^=m3u8]', 'b[protocol^=m3u8]',
  'bv*[height<=1080][protocol^=m3u8]+ba[protocol^=m3u8]', 'bv*[protocol^=m3u8]+ba[protocol^=m3u8]',
  'b[height<=1080]', 'bv*[height<=1080]+ba', 'b', 'bv*+ba',
].join('/');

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
  /** audioUrl is set when YouTube gives video and sound as separate streams. */
  | { live: true; videoId: string; title: string; hlsUrl: string; audioUrl?: string }
  | { live: false; reason: string };

/** The last yt-dlp line starting with the given tag, without the tag. */
function lastLine(stderr: string, tag: 'ERROR' | 'WARNING'): string {
  const l = stderr.split(/\r?\n/).map((x) => x.trim()).filter((x) => x.startsWith(`${tag}:`)).pop();
  return l ? l.slice(tag.length + 1).trim().slice(0, 300) : '';
}

const NEEDS_JS = /JavaScript runtime|challenge solv|Signature solving|n challenge|js-runtimes/i;
const DENO_HINT = 'yt-dlp now needs Deno, a free JavaScript runtime, to read YouTube video streams. Install it with "winget install DenoLand.Deno" (or put deno.exe in the same folder as yt-dlp.exe), then restart Clipper and press Check again.';

export interface ResolveContext {
  /** The deno.exe Clipper passed to yt-dlp, if it found one. */
  deno?: string;
  /** One line about the formats yt-dlp saw, from describeFormats(). */
  formats?: string;
}

/** Why yt-dlp found a live video but no stream to record, and what to do. */
function noStreamHint(stderr: string, ctx: ResolveContext): string {
  const warning = lastLine(stderr, 'WARNING');
  const saw = ctx.formats ? ` yt-dlp found ${ctx.formats}.` : '';
  if (NEEDS_JS.test(stderr)) {
    return ctx.deno
      ? `Clipper gave yt-dlp Deno (${ctx.deno}), but yt-dlp still couldn't unlock the stream.${saw} Update yt-dlp with "yt-dlp -U", and use the yt-dlp.exe from yt-dlp's GitHub releases page (it includes the part that works with Deno).`
      : `${DENO_HINT}${saw}`;
  }
  if (/Only images are available/i.test(stderr) || ctx.formats?.startsWith('only preview')) {
    return `YouTube gave yt-dlp only preview pictures for this stream, not the video. That usually means yt-dlp couldn't unlock the stream.${ctx.deno ? ` Clipper gave yt-dlp Deno (${ctx.deno}).` : ' Clipper didn\'t find Deno, which newer yt-dlp needs for YouTube: install it with "winget install DenoLand.Deno", then restart Clipper.'} Update yt-dlp with "yt-dlp -U" and try again. If it still fails, run: yt-dlp -v -F <your channel link>/live and send the output.`;
  }
  const deno = ctx.deno ? '' : ' Clipper didn\'t find Deno, which newer yt-dlp needs for YouTube: install it with "winget install DenoLand.Deno", then restart Clipper.';
  return `${saw}${deno} Update yt-dlp with "yt-dlp -U" and try again.${warning ? ` yt-dlp said: ${warning}` : ''}`.trim();
}

/**
 * Reads yt-dlp's printed lines (id, live_status, title, then one or two
 * stream addresses, or NA when yt-dlp found the video but no stream).
 */
export function parseResolveOutput(code: number, stdout: string, stderr: string, ctx: ResolveContext = {}): LiveCheck {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const warning = lastLine(stderr, 'WARNING');
  if (code === 0 && lines.length >= 2) {
    const [videoId, status, title = ''] = lines;
    const urls = lines.slice(3).filter((l) => /^https?:\/\//.test(l));
    if (status === 'is_live') {
      if (urls.length >= 2) return { live: true, videoId, title, hlsUrl: urls[0], audioUrl: urls[1] };
      if (urls.length === 1) return { live: true, videoId, title, hlsUrl: urls[0] };
      return { live: false, reason: `The channel is live now ("${title}"), but yt-dlp couldn't get the video stream, so Clipper can't record it yet. ${noStreamHint(stderr, ctx)}` };
    }
    if (status === 'is_upcoming') return { live: false, reason: 'The stream is scheduled but hasn\'t started yet.' };
    if (status === 'was_live' || status === 'post_live') return { live: false, reason: 'That stream has ended.' };
    if (status === 'not_live' || status === 'NA') return { live: false, reason: 'That link is a regular video, not a live stream.' };
  }
  const err = lastLine(stderr, 'ERROR') || stderr.trim().split(/\r?\n/).pop()?.trim() || '';
  if (/not currently live|is not live|will begin|Premieres in|This live event/i.test(err)) return { live: false, reason: 'The channel isn\'t live right now. Clipper checks again every minute.' };
  if (/Unsupported URL|Incomplete YouTube ID|does not exist|not found|404/i.test(err)) return { live: false, reason: 'YouTube says that channel or video doesn\'t exist. Check the link.' };
  if (/Sign in to confirm/i.test(err)) return { live: false, reason: 'YouTube is asking yt-dlp to sign in (it sometimes does this to stop bots). Try again later, or update yt-dlp.' };
  if (NEEDS_JS.test(stderr) && code !== 0) return { live: false, reason: noStreamHint(stderr, ctx) };
  if (err && code !== 0) return { live: false, reason: `yt-dlp couldn't read that link: ${err.replace(/^(ERROR|WARNING):\s*/, '').slice(0, 300)}` };
  if (code === 0 && lines.length === 0) {
    return { live: false, reason: `yt-dlp found no live video at that link. If the channel is live, update yt-dlp with "yt-dlp -U" and try again.${warning ? ` yt-dlp said: ${warning}` : ''}` };
  }
  return { live: false, reason: `yt-dlp gave an answer Clipper didn't understand (exit code ${code}). Update yt-dlp with "yt-dlp -U" and try again.${warning ? ` yt-dlp said: ${warning}` : ''}` };
}

/** yt-dlp arguments that list a video's formats as one JSON array. */
export function buildFormatListArgs(url: string, extra: string[] = []): string[] {
  return [...extra, '--no-playlist', '--ignore-no-formats-error', '-O', '%(formats.:.{format_id,protocol,vcodec,acodec,height})j', url];
}

interface FormatInfo { format_id?: string; protocol?: string; vcodec?: string; acodec?: string; height?: number }

/** Sums up a format list in a few words, e.g. "3 formats: 2 video-only, 1 audio-only (m3u8_native)". */
export function describeFormats(stdout: string): string | undefined {
  let list: FormatInfo[];
  try { list = JSON.parse(stdout.trim().split(/\r?\n/).pop() ?? ''); } catch { return undefined; }
  if (!Array.isArray(list)) return undefined;
  if (list.length === 0) return 'no formats at all';
  const has = (c?: string) => !!c && c !== 'none';
  const n = { both: 0, video: 0, audio: 0, pictures: 0 };
  for (const f of list) {
    if (f.protocol === 'mhtml' || /^sb\d/.test(f.format_id ?? '')) n.pictures++;
    else if (has(f.vcodec) && has(f.acodec)) n.both++;
    else if (has(f.vcodec)) n.video++;
    else if (has(f.acodec)) n.audio++;
    else n.both++; // codecs unknown: often a muxed HLS stream
  }
  const parts = [
    n.both && `${n.both} with video and sound`, n.video && `${n.video} video-only`,
    n.audio && `${n.audio} audio-only`, n.pictures && `${n.pictures} preview-picture`,
  ].filter(Boolean);
  const protocols = [...new Set(list.map((f) => f.protocol).filter((p) => p && p !== 'mhtml'))];
  if (n.pictures === list.length) return 'only preview pictures, no video stream';
  return `${list.length} formats: ${parts.join(', ')}${protocols.length ? ` (${protocols.join(', ')})` : ''}`;
}

/** Asks yt-dlp whether the link is live now and, if so, for its HLS address. */
export async function checkLive(ytDlpPath: string, input: string): Promise<LiveCheck> {
  const url = liveUrlFor(input);
  if (!url) return { live: false, reason: 'That doesn\'t look like a YouTube channel or live link.' };
  const js = jsRuntimeArgs(ytDlpPath);
  const ctx: ResolveContext = { deno: js[1]?.replace(/^deno:/, '') };
  let r;
  try {
    r = await run(ytDlpPath, buildResolveArgs(url, js), { timeoutMs: 60_000 });
  } catch (e) {
    return { live: false, reason: `Could not run yt-dlp (${(e as Error).message}). Install it and set its path on the Setup page.` };
  }
  let out = parseResolveOutput(r.code, r.stdout, r.stderr, ctx);
  if (!out.live && /live now/.test(out.reason)) {
    // Live but nothing recordable: ask yt-dlp what it did see, so the message (and the log) can say.
    const videoId = r.stdout.split(/\r?\n/)[0]?.trim();
    try {
      const f = await run(ytDlpPath, buildFormatListArgs(`https://www.youtube.com/watch?v=${videoId}`, js), { timeoutMs: 60_000 });
      ctx.formats = describeFormats(f.stdout);
      log.info(`yt-dlp formats for ${videoId}: ${f.stdout.trim().slice(0, 4000)}`);
    } catch { /* the first message still stands */ }
    log.warn(`yt-dlp live check stderr: ${r.stderr.trim().slice(0, 4000)}`);
    out = parseResolveOutput(r.code, r.stdout, r.stderr, ctx);
  }
  return out;
}
