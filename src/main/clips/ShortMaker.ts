import { rmSync } from 'node:fs';
import type { ShortStyle } from '@shared/types';
import { run } from '../core/proc';

// ---------------------------------------------------------------------------
// A 16:9 clip becomes a 1080x1920 YouTube Short in Claude's layout. No text
// is drawn on the video; the title and description are for YouTube's boxes.
// ---------------------------------------------------------------------------

export const SHORT_W = 1080;
export const SHORT_H = 1920;
/** Stack layout: the facecam panel on top; gameplay fills the rest. */
export const FACE_H = 640;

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
 * [v] is 1080x1920.
 */
export function shortFilter(style: ShortStyle, srcW: number, srcH: number): string {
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
      + `[top][bot]vstack,setsar=1[v]`;
  }
  if (layout === 'crop') {
    const x = cropOffset(scaledW(SHORT_H), SHORT_W, style.crop_x);
    return `[0:v]scale=-2:${SHORT_H},crop=${SHORT_W}:${SHORT_H}:${x}:0,setsar=1[v]`;
  }
  return `[0:v]split=2[a][b];`
    + `[a]scale=${SHORT_W}:${SHORT_H}:force_original_aspect_ratio=increase,crop=${SHORT_W}:${SHORT_H},boxblur=20:2,eq=brightness=-0.08[bg];`
    + `[b]scale=${SHORT_W}:-2[fg];`
    + `[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1[v]`;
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

/** The Short's file name next to the clip: clip.mp4 -> clip.short.mp4 (with a stamp when remade). */
export function shortPathFor(clipPath: string, stamp?: number): string {
  return clipPath.replace(/\.mp4$/i, '') + (stamp ? `.short${stamp}.mp4` : '.short.mp4');
}

/** Writes the 1080x1920 Short: the 9:16 video only, with no text drawn on it. */
export async function makeShort(tools: ShortTools, clipPath: string, out: string, style: ShortStyle): Promise<{ path: string; note: string }> {
  const { w, h } = await probeSize(tools.ffprobePath, clipPath);
  const r = await run(tools.ffmpegPath, buildShortArgs(clipPath, shortFilter(style, w, h), out), { timeoutMs: 300_000 });
  if (r.code !== 0) {
    rmSync(out, { force: true });
    throw new Error(`ffmpeg could not make the Short: ${r.stderr.trim().slice(-300)}`);
  }
  return { path: out, note: layoutName(style, w, h) };
}

/** Which layout the Short really got, in words. */
export function layoutName(style: ShortStyle, w: number, h: number): string {
  const f = shortFilter(style, w, h);
  if (f.includes('vstack')) return 'facecam on top, gameplay below';
  if (f.includes('boxblur')) return 'whole frame on a blurred background';
  return 'cropped to the action';
}
