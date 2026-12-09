import { rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { CaptionLine, ShortStyle } from '@shared/types';
import { log } from '../core/log';
import { run } from '../core/proc';

// ---------------------------------------------------------------------------
// A 16:9 clip becomes a 1080x1920 YouTube Short: Claude's layout, the title
// at the top for the first seconds, and the streamer's speech as captions.
// ---------------------------------------------------------------------------

export const SHORT_W = 1080;
export const SHORT_H = 1920;
/** Stack layout: the facecam panel on top; gameplay fills the rest. */
export const FACE_H = 640;
/** How long the title stays on screen. */
export const TITLE_S = 4;
/** Words per caption on screen at once. */
export const CAPTION_WORDS = 4;

/** An even size of at least 2 px (x264 needs even sizes). */
const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
/** An even offset, rounded down so it never pushes a crop past the edge. */
const evenOff = (n: number) => Math.max(0, Math.floor(n / 2) * 2);
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

/** x offset of a `w`-wide slice of a `sw`-wide picture, centred on crop_x (0..1). */
export function cropOffset(sw: number, w: number, cropX: number): number {
  return evenOff(clamp(cropX * sw - w / 2, 0, Math.max(0, sw - w)));
}

/**
 * The ffmpeg filter graph for one Short. Input [0:v] is the clip, output
 * [v] is 1080x1920. `ass` is the captions file name (relative to the
 * folder ffmpeg runs in), or null for none.
 */
export function shortFilter(style: ShortStyle, srcW: number, srcH: number, ass: string | null): string {
  const subs = ass ? `subtitles=${ass}` : 'null';
  const scaledW = (h: number) => even((srcW * h) / srcH);
  let layout = style.layout;
  // A picture narrower than 9:16 can't be cropped to fill; show it whole.
  if (layout !== 'fit' && scaledW(layout === 'stack' ? SHORT_H - FACE_H : SHORT_H) < SHORT_W) layout = 'fit';
  if (layout === 'stack') {
    const f = style.facecam;
    const fw = even(f.w * srcW), fh = even(f.h * srcH);
    const fx = evenOff(clamp(f.x * srcW, 0, srcW - fw)), fy = evenOff(clamp(f.y * srcH, 0, srcH - fh));
    const gh = SHORT_H - FACE_H;
    const gx = cropOffset(scaledW(gh), SHORT_W, style.crop_x);
    return `[0:v]split=2[a][b];`
      + `[a]crop=${fw}:${fh}:${fx}:${fy},scale=${SHORT_W}:${FACE_H}:force_original_aspect_ratio=increase,crop=${SHORT_W}:${FACE_H}[top];`
      + `[b]scale=-2:${gh},crop=${SHORT_W}:${gh}:${gx}:0[bot];`
      + `[top][bot]vstack,setsar=1,${subs}[v]`;
  }
  if (layout === 'crop') {
    const x = cropOffset(scaledW(SHORT_H), SHORT_W, style.crop_x);
    return `[0:v]scale=-2:${SHORT_H},crop=${SHORT_W}:${SHORT_H}:${x}:0,setsar=1,${subs}[v]`;
  }
  return `[0:v]split=2[a][b];`
    + `[a]scale=${SHORT_W}:${SHORT_H}:force_original_aspect_ratio=increase,crop=${SHORT_W}:${SHORT_H},boxblur=20:2,eq=brightness=-0.08[bg];`
    + `[b]scale=${SHORT_W}:-2[fg];`
    + `[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1,${subs}[v]`;
}

export function buildShortArgs(input: string, filter: string, output: string): string[] {
  return [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', input, '-filter_complex', filter,
    '-map', '[v]', '-map', '0:a?',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p',
    '-c:a', 'copy', '-movflags', '+faststart',
    output,
  ];
}

/** "0:00:03.25" */
export function assTime(s: number): string {
  const cs = Math.max(0, Math.round(s * 100));
  const h = Math.floor(cs / 360000), m = Math.floor((cs % 360000) / 6000), sec = Math.floor((cs % 6000) / 100), c = cs % 100;
  return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(c).padStart(2, '0')}`;
}

/** Text safe inside an ASS event: no override blocks or line breaks from the source. */
export function assText(t: string): string {
  return t.replace(/[{}]/g, '').replace(/\\/g, '/').replace(/\s+/g, ' ').trim();
}

/** Whisper's markers for no speech, e.g. "[BLANK_AUDIO]" or "(music)". */
const NOT_SPEECH = /^\s*[[(*][^\])*]*[\])*]\s*$/;

export interface CaptionChunk { start: number; end: number; text: string; }

/**
 * Splits speech lines (seconds from the clip start) into short captions of
 * up to CAPTION_WORDS words. A line has no end time, so it lasts until the
 * next line or about 0.45 s a word, whichever is sooner; its chunks share
 * that time by word count.
 */
export function captionChunks(lines: CaptionLine[], durationS: number): CaptionChunk[] {
  const speech = lines.filter((l) => !NOT_SPEECH.test(l.text) && assText(l.text)).sort((a, b) => a.s - b.s);
  const out: CaptionChunk[] = [];
  speech.forEach((l, i) => {
    const words = assText(l.text).split(' ');
    const next = speech[i + 1]?.s ?? Infinity;
    const end = Math.min(next, l.s + 0.5 + words.length * 0.45, durationS);
    if (!(end - Math.max(0, l.s) > 0.2)) return;
    const per = (end - l.s) / words.length;
    // Words spoken before the clip began are dropped; the rest keep their pace.
    const first = l.s < 0 ? Math.min(words.length, Math.floor(-l.s / per)) : 0;
    for (let w = first; w < words.length; w += CAPTION_WORDS) {
      const n = Math.min(CAPTION_WORDS, words.length - w);
      out.push({ start: round2(Math.max(0, l.s + w * per)), end: round2(l.s + (w + n) * per), text: words.slice(w, w + n).join(' ') });
    }
  });
  return out;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** The ASS subtitle file: the title at the top for TITLE_S seconds, captions in the lower third. */
export function buildAss(title: string, lines: CaptionLine[], durationS: number): string {
  const head = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${SHORT_W}`,
    `PlayResY: ${SHORT_H}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    // White bold text on a see-through black box, top centre.
    'Style: Title,Arial,66,&H00FFFFFF,&H00FFFFFF,&H60000000,&H00000000,1,0,0,0,100,100,0,0,3,16,0,8,80,80,150,1',
    // Big white words with a thick black outline, lower third.
    'Style: Caption,Arial,88,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,1,0,0,0,100,100,0,0,1,7,3,2,70,70,520,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  const ev: string[] = [];
  const t = assText(title);
  if (t) ev.push(`Dialogue: 1,${assTime(0)},${assTime(Math.min(TITLE_S, durationS))},Title,,0,0,0,,{\\fad(200,400)}${t}`);
  for (const c of captionChunks(lines, durationS)) ev.push(`Dialogue: 0,${assTime(c.start)},${assTime(c.end)},Caption,,0,0,0,,${c.text}`);
  return [...head, ...ev, ''].join('\n');
}

export interface ShortTools { ffmpegPath: string; ffprobePath: string; }

/** Width and height of the clip's video. */
export async function probeSize(ffprobePath: string, file: string): Promise<{ w: number; h: number }> {
  const r = await run(ffprobePath, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', file], { timeoutMs: 30_000 });
  try {
    const j = JSON.parse(r.stdout) as { streams?: { width?: number; height?: number }[] };
    const s = j.streams?.[0];
    if (s?.width && s.height) return { w: s.width, h: s.height };
  } catch { /* below */ }
  throw new Error(`ffprobe could not read the clip's size: ${r.stderr.trim().slice(-200)}`);
}

async function probeLength(ffprobePath: string, file: string): Promise<number> {
  const r = await run(ffprobePath, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { timeoutMs: 30_000 });
  const d = parseFloat(r.stdout.trim());
  return Number.isFinite(d) ? d : 60;
}

/** The Short's file name next to the clip: clip.mp4 -> clip.short.mp4 (with a stamp when remade). */
export function shortPathFor(clipPath: string, stamp?: number): string {
  return clipPath.replace(/\.mp4$/i, '') + (stamp ? `.short${stamp}.mp4` : '.short.mp4');
}

/**
 * Writes the 1080x1920 Short. When this ffmpeg can't draw subtitles, the
 * Short is still made, without title and captions, and `note` says so.
 */
export async function makeShort(tools: ShortTools, clipPath: string, out: string, style: ShortStyle, title: string, captions: CaptionLine[]): Promise<{ path: string; note: string }> {
  const { w, h } = await probeSize(tools.ffprobePath, clipPath);
  const dur = await probeLength(tools.ffprobePath, clipPath);
  const dir = dirname(out);
  // A plain relative name: Windows paths (C:\...) would need escaping inside the filter.
  const assName = basename(out).replace(/\.mp4$/i, '') + '.ass';
  writeFileSync(join(dir, assName), buildAss(title, captions, dur), 'utf8');
  const layout = layoutName(style, w, h);
  try {
    let r = await run(tools.ffmpegPath, buildShortArgs(clipPath, shortFilter(style, w, h, assName), out), { timeoutMs: 300_000, cwd: dir });
    if (r.code === 0) return { path: out, note: layout };
    const err = r.stderr.trim().slice(-300);
    log.warn(`Short with captions failed, trying without: ${err}`);
    r = await run(tools.ffmpegPath, buildShortArgs(clipPath, shortFilter(style, w, h, null), out), { timeoutMs: 300_000, cwd: dir });
    if (r.code === 0) return { path: out, note: `${layout}; no title or captions, because this ffmpeg could not draw them (${err.slice(-120)})` };
    rmSync(out, { force: true });
    throw new Error(`ffmpeg could not make the Short: ${r.stderr.trim().slice(-300)}`);
  } finally {
    rmSync(join(dir, assName), { force: true });
  }
}

/** Which layout the Short really got, in words. */
export function layoutName(style: ShortStyle, w: number, h: number): string {
  const f = shortFilter(style, w, h, null);
  if (f.includes('vstack')) return 'facecam on top, gameplay below';
  if (f.includes('boxblur')) return 'whole frame on a blurred background';
  return 'cropped to the action';
}
