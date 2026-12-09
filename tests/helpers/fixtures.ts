import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export const FIXTURE_DIR = join(tmpdir(), 'clipper-fixtures');

/** Luma (Y) value used for second `s` of the fixture video. */
export const lumaForSecond = (s: number) => 16 + 2 * s;

/**
 * A fake Replay Buffer file: `seconds` long, 1080p30, H.264 + AAC in MKV.
 * Each whole second has a flat grey level lumaForSecond(s), so a cut's first
 * frame tells which second of the file it starts in.
 */
export function replayFixture(seconds = 90, size = '1920x1080'): string {
  mkdirSync(FIXTURE_DIR, { recursive: true });
  const out = join(FIXTURE_DIR, `replay_${seconds}s_${size}.mkv`);
  if (existsSync(out)) return out;
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `color=c=black:s=${size}:r=30:d=${seconds},format=yuv420p,geq=lum='16+2*floor(T)':cb=128:cr=128`,
    '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${seconds}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-c:a', 'aac', '-shortest', out,
  ]);
  return out;
}

export function tempDir(prefix = 'clipper-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function probeDuration(file: string): number {
  return parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file]).toString());
}

/** Mean luma of the first frame. */
export function firstFrameLuma(file: string): number {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-i', file, '-frames:v', '1', '-vf', 'signalstats,metadata=print:key=lavfi.signalstats.YAVG', '-f', 'null', '-'], { encoding: 'utf8' });
  const m = /YAVG=([\d.]+)/.exec(r.stderr);
  if (!m) throw new Error('no luma: ' + r.stderr.slice(-300));
  return parseFloat(m[1]);
}

/** Which whole second of the fixture a frame with this luma came from. */
export const secondForLuma = (y: number) => Math.round((y - 16) / 2);
