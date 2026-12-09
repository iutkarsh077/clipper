import { run } from '../core/proc';

// Link mode: the user gives a YouTube channel link (or a live video link) and
// Clipper records the stream on their PC with yt-dlp + ffmpeg. yt-dlp is free
// and open source; nothing here signs in to YouTube.

/** Muxed HLS formats are what YouTube serves for live streams; cap at 1080p. */
export const LIVE_FORMAT = 'best[height<=1080][protocol^=m3u8]/best[protocol^=m3u8]/best';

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

export function buildResolveArgs(url: string): string[] {
  return [
    '--no-warnings', '--no-playlist', '--ignore-no-formats-error',
    '-f', LIVE_FORMAT,
    '-O', '%(id)s', '-O', '%(live_status)s', '-O', '%(title)s', '-O', 'urls',
    url,
  ];
}

export type LiveCheck =
  | { live: true; videoId: string; title: string; hlsUrl: string }
  | { live: false; reason: string };

/** Reads yt-dlp's four printed lines (id, live_status, title, url). */
export function parseResolveOutput(code: number, stdout: string, stderr: string): LiveCheck {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (code === 0 && lines.length >= 4 && lines[1] === 'is_live' && /^https?:\/\//.test(lines[3])) {
    return { live: true, videoId: lines[0], title: lines[2], hlsUrl: lines[3] };
  }
  if (code === 0 && lines.length >= 2) {
    const status = lines[1];
    if (status === 'is_upcoming') return { live: false, reason: 'The stream is scheduled but hasn\'t started yet.' };
    if (status === 'was_live' || status === 'post_live') return { live: false, reason: 'That stream has ended.' };
    if (status === 'not_live' || status === 'NA') return { live: false, reason: 'That link is a regular video, not a live stream.' };
  }
  const err = stderr.trim().split(/\r?\n/).filter((l) => /ERROR/.test(l)).pop() ?? stderr.trim().split(/\r?\n/).pop() ?? '';
  if (/not currently live|is not live|will begin|Premieres in|This live event/i.test(err)) return { live: false, reason: 'The channel isn\'t live right now.' };
  if (/Unsupported URL|Incomplete YouTube ID|does not exist|not found|404/i.test(err)) return { live: false, reason: 'YouTube says that channel or video doesn\'t exist. Check the link.' };
  if (/Sign in to confirm/i.test(err)) return { live: false, reason: 'YouTube is asking yt-dlp to sign in (it sometimes does this to stop bots). Try again later, or update yt-dlp.' };
  return { live: false, reason: err.replace(/^ERROR:\s*/, '').slice(0, 300) || `yt-dlp exited with code ${code}` };
}

/** Asks yt-dlp whether the link is live now and, if so, for its HLS address. */
export async function checkLive(ytDlpPath: string, input: string): Promise<LiveCheck> {
  const url = liveUrlFor(input);
  if (!url) return { live: false, reason: 'That doesn\'t look like a YouTube channel or live link.' };
  let r;
  try {
    r = await run(ytDlpPath, buildResolveArgs(url), { timeoutMs: 60_000 });
  } catch (e) {
    return { live: false, reason: `Could not run yt-dlp (${(e as Error).message}). Install it and set its path on the Setup page.` };
  }
  return parseResolveOutput(r.code, r.stdout, r.stderr);
}
