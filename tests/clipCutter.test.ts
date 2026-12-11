import { describe, it, expect } from 'vitest';
import { planCut, buildCutArgs, buildThumbArgs, slugify, clipBaseName, MIN_CLIP_SECONDS, fitClip } from '../src/main/clips/ClipCutter';

describe('every clip is 20 to 60 s', () => {
  const T = 1_765_000_000_000;
  const file = [T - 300_000, T] as const;
  it('grows a short request evenly to 20 s', () => {
    expect(fitClip(...file, T - 40_000, T - 36_000)).toEqual({ start: T - 48_000, end: T - 28_000 });
  });
  it('shrinks a long request to 60 s around its middle', () => {
    expect(fitClip(...file, T - 200_000, T - 100_000)).toEqual({ start: T - 180_000, end: T - 120_000 });
  });
  it('slides a clip at the very end (or start) of the recording back inside it', () => {
    expect(fitClip(...file, T - 4_000, T + 2_000)).toEqual({ start: T - 20_000, end: T });
    expect(fitClip(...file, T - 301_000, T - 299_000)).toEqual({ start: T - 300_000, end: T - 280_000 });
  });
  it('keeps a 60 s manual clip as it is, and gives what there is when less is recorded', () => {
    expect(fitClip(...file, T - 60_000, T)).toEqual({ start: T - 60_000, end: T });
    expect(fitClip(T - 12_000, T, T - 60_000, T)).toEqual({ start: T - 12_000, end: T });
  });
});

describe('ClipCutter offset maths', () => {
  const T = 1_765_000_000_000;

  it('maps the design example: 300 s file saved at T, clip [T-75 s, T-47 s]', () => {
    const p = planCut(T, 300, T - 75_000, T - 46_500)!;
    // fileStart = T - 300 s, so ss = 225 s; t = 28.5 s
    expect(p.ss).toBe(225);
    expect(p.t).toBe(28.5);
    expect(p.truncated).toBe(false);
  });

  it('"clip last 60 s" on a 90 s file starts 30 s in', () => {
    const p = planCut(T, 90, T - 60_000, T)!;
    expect(p).toMatchObject({ ss: 30, t: 60, truncated: false });
  });

  it('handles fractional durations from ffprobe', () => {
    const p = planCut(T, 299.967, T - 60_000, T - 30_000)!;
    expect(p.ss).toBeCloseTo(239.967, 3);
    expect(p.t).toBe(30);
  });

  it('clamps a clip that starts before the file', () => {
    const p = planCut(T, 60, T - 80_000, T - 30_000)!;
    expect(p.ss).toBe(0);
    expect(p.t).toBe(30);
    expect(p.start).toBe(T - 60_000);
    expect(p.truncated).toBe(true);
  });

  it('clamps a clip that ends after the file', () => {
    const p = planCut(T, 300, T - 20_000, T + 5_000)!;
    expect(p.ss).toBe(280);
    expect(p.t).toBe(20);
    expect(p.truncated).toBe(true);
  });

  it('returns null when the moment has left the buffer', () => {
    expect(planCut(T, 300, T - 400_000, T - 310_000)).toBeNull();
    expect(planCut(T, 300, T - 302_000, T - 300_000 + (MIN_CLIP_SECONDS - 1) * 1000)).toBeNull();
  });

  it('returns null for empty or invalid input', () => {
    expect(planCut(T, 0, T - 10_000, T)).toBeNull();
    expect(planCut(T, 300, T, T - 10_000)).toBeNull();
    expect(planCut(T, NaN, T - 10_000, T)).toBeNull();
  });

  it('builds a frame-exact re-encode command', () => {
    const args = buildCutArgs('in.mkv', { ss: 225, t: 28.5 }, 'out.mp4');
    expect(args.join(' ')).toContain('-ss 225.000 -i in.mkv -t 28.500 -c:v libx264 -preset veryfast -crf 20 -pix_fmt yuv420p -c:a aac -b:a 160k -movflags +faststart out.mp4');
    expect(buildThumbArgs('in.mkv', 225, 't.jpg').join(' ')).toContain('-ss 226.000 -i in.mkv -frames:v 1');
  });

  it('makes safe file names', () => {
    expect(slugify('Walked straight off the cliff mid-fight!!')).toBe('walked-straight-off-the-cliff-mid-fight');
    expect(slugify('???')).toBe('clip');
    expect(slugify('Ünïcödé: <bad>/\\path')).toBe('unicode-badpath');
    const d = new Date(2026, 11, 7, 18, 20, 14).getTime();
    expect(clipBaseName(d, 'Epic fail')).toBe('20261207-182014_epic-fail');
  });
});

describe('trimming a clip from the review page', () => {
  it('cuts the chosen part to new files, makes a new thumbnail and removes the old files', async () => {
    const { copyFileSync, existsSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { trimClip } = await import('../src/main/clips/ClipCutter');
    const { replayFixture, tempDir, probeDuration, firstFrameLuma, secondForLuma } = await import('./helpers/fixtures');
    const dir = tempDir();
    const src = join(dir, '20261207-125000_big-play.mp4');
    copyFileSync(replayFixture(90), src);
    const r = await trimClip('ffmpeg', { path: src, thumb_path: null, start_ts: 1_000_000 }, 10, 25, 42);
    expect(r.path).toBe(join(dir, '20261207-125000_big-play.t42.mp4'));
    expect(probeDuration(r.path)).toBeGreaterThan(14.9);
    expect(probeDuration(r.path)).toBeLessThan(15.2);
    expect(secondForLuma(firstFrameLuma(r.path))).toBe(10);
    expect(r.thumb_path && existsSync(r.thumb_path)).toBe(true);
    expect(existsSync(src)).toBe(false);
    expect(r).toMatchObject({ start_ts: 1_010_000, end_ts: 1_025_000 });
    // A second trim replaces the .t42 suffix instead of stacking another.
    const r2 = await trimClip('ffmpeg', r, 2, 8, 43);
    expect(r2.path).toBe(join(dir, '20261207-125000_big-play.t43.mp4'));
    // Re-encoding a 30 fps MP4 can shift the cut by one frame (33 ms), which can land on the end of second 11.
    expect([11, 12]).toContain(secondForLuma(firstFrameLuma(r2.path)));
    await expect(trimClip('ffmpeg', r2, 5, 5.5)).rejects.toThrow(/at least 1 s/);
  }, 60_000);
});
