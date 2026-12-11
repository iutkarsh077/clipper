import { EventEmitter } from 'node:events';
import { mkdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ClipRow } from '@shared/types';
import type { Clock } from '../core/clock';
import { newId } from '../core/ids';
import { log } from '../core/log';
import { run } from '../core/proc';
import type { ObsApi } from '../obs/ObsClient';

// ---------------------------------------------------------------------------
// Pure maths (unit-tested): design §2 step 10.
// ---------------------------------------------------------------------------

export interface CutPlan {
  /** Seek offset into the replay file, seconds. */
  ss: number;
  /** Clip length, seconds. */
  t: number;
  /** Clock time of the first frame actually cut. */
  start: number;
  /** Clock time of the last frame actually cut. */
  end: number;
  /** True when the requested range was trimmed to fit the file. */
  truncated: boolean;
}

export const MIN_CLIP_SECONDS = 3;

/**
 * Maps a clip [clipStart, clipEnd] (clock ms) onto a replay file that ends at
 * `fileEnd` (clock ms) and lasts `durationS` seconds.
 *   fileStart = fileEnd - D
 *   ss        = (clipStart - fileStart) / 1000
 * The range is clamped to the file; returns null when less than
 * MIN_CLIP_SECONDS of the clip is inside the file.
 */
export function planCut(fileEnd: number, durationS: number, clipStart: number, clipEnd: number): CutPlan | null {
  if (!(durationS > 0) || clipEnd <= clipStart) return null;
  const fileStart = fileEnd - durationS * 1000;
  const start = Math.max(clipStart, fileStart);
  const end = Math.min(clipEnd, fileEnd);
  if ((end - start) / 1000 < MIN_CLIP_SECONDS) return null;
  return {
    ss: round3((start - fileStart) / 1000),
    t: round3((end - start) / 1000),
    start,
    end,
    truncated: start !== clipStart || end !== clipEnd,
  };
}

/** Every clip, manual or automatic, is this long. */
export const CLIP_MIN_S = 20;
export const CLIP_MAX_S = 60;

/**
 * Makes a clip request 20 to 60 s long and slides it inside what is
 * recorded, so a moment right at the end (or start) of the recording still
 * gets a full-length clip. A shorter request grows evenly around its middle;
 * a longer one keeps its middle too.
 */
export function fitClip(fileStart: number, fileEnd: number, clipStart: number, clipEnd: number, minS = CLIP_MIN_S, maxS = CLIP_MAX_S): { start: number; end: number } {
  const len = Math.min(maxS * 1000, Math.max(minS * 1000, clipEnd - clipStart));
  const mid = (clipStart + clipEnd) / 2;
  let start = mid - len / 2;
  let end = start + len;
  if (end > fileEnd) { end = fileEnd; start = end - len; }
  if (start < fileStart) { start = fileStart; end = Math.min(fileEnd, start + len); }
  return { start, end };
}

/** ffmpeg arguments for a frame-exact re-encoded cut (design §2 step 10.4). */
export function buildCutArgs(input: string, plan: Pick<CutPlan, 'ss' | 't'>, output: string): string[] {
  return [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-ss', plan.ss.toFixed(3), '-i', input, '-t', plan.t.toFixed(3),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', // 4:2:0 so every player can show it
    '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart',
    output,
  ];
}

/** ffmpeg arguments for the thumbnail one second into the clip. */
export function buildThumbArgs(input: string, ss: number, output: string): string[] {
  return ['-hide_banner', '-loglevel', 'error', '-y', '-ss', (ss + 1).toFixed(3), '-i', input, '-frames:v', '1', '-q:v', '3', output];
}

export function slugify(title: string): string {
  const s = title.toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-');
  return (s || 'clip').slice(0, 40).replace(/-$/, '');
}

/** "20261207-182014_epic-fail" in local time. */
export function clipBaseName(startTs: number, title: string): string {
  const d = new Date(startTs);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}_${slugify(title)}`;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

// ---------------------------------------------------------------------------
// Cutter service
// ---------------------------------------------------------------------------

export interface ClipRequest {
  sessionId: string;
  candidateId: string | null;
  clipStart: number;
  clipEnd: number;
  title: string;
  category: string | null;
  score: number | null;
}

export interface ClipCutterOptions {
  ffmpegPath: string;
  ffprobePath: string;
  clipsDir: string;
  /** Delete OBS's replay file after the clips it serves are cut. */
  deleteReplayAfterCut: boolean;
  /** How long to wait for ReplayBufferSaved. */
  saveTimeoutMs?: number;
}

interface Pending { req: ClipRequest; resolve: (r: ClipRow) => void; reject: (e: Error) => void; }

/**
 * Link mode's stand-in for OBS's Replay Buffer: returns a file of recent
 * stream that starts at clock time fileStart and covers at least `from`.
 */
export type RecentSaver = (from: number) => Promise<{ path: string; fileStart: number }>;

/**
 * Saves OBS's Replay Buffer, maps clip times onto the saved file, and cuts
 * MP4 + JPG with ffmpeg. One SaveReplayBuffer serves every queued clip it
 * covers (design §2 step 10.5).
 *
 * Emits 'clip' (ClipRow) after each clip is written.
 */
export class ClipCutter extends EventEmitter {
  private queue: Pending[] = [];
  private busy = false;
  private saver: RecentSaver | null = null;

  constructor(
    private obs: ObsApi,
    private clock: Clock,
    private opts: ClipCutterOptions,
    private onRow: (row: ClipRow) => void | Promise<void> = () => undefined,
  ) { super(); }

  configure(opts: Partial<ClipCutterOptions>) { this.opts = { ...this.opts, ...opts }; }

  pending() { return this.queue.length + (this.busy ? 1 : 0); }

  /** Use a link-mode recording instead of OBS (null switches back to OBS). */
  setSaver(saver: RecentSaver | null) { this.saver = saver; }

  /** Queue a clip; resolves once its MP4 is on disk. */
  cut(req: ClipRequest): Promise<ClipRow> {
    return new Promise((resolve, reject) => {
      this.queue.push({ req, resolve, reject });
      // Defer so clips requested in the same tick share one SaveReplayBuffer.
      queueMicrotask(() => void this.pump());
    });
  }

  private async pump() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.queue.length) {
        const batch = this.queue.splice(0);
        await this.processBatch(batch);
      }
    } finally {
      this.busy = false;
    }
  }

  private async processBatch(batch: Pending[]) {
    let saved: { path: string; fileEnd: number; durationS: number };
    try {
      if (this.saver) {
        // Ask for 20 s before the earliest start, so a short or late request can still be slid to full length.
        const from = Math.min(...batch.map((p) => p.req.clipStart)) - CLIP_MIN_S * 1000;
        saved = await this.saveEnough(from);
      } else saved = await this.saveReplay();
    } catch (e) {
      for (const p of batch) p.reject(e as Error);
      return;
    }
    log.info(`Replay saved: ${saved.path} (${saved.durationS.toFixed(1)} s)`);
    for (const p of batch) {
      try {
        p.resolve(await this.cutOne(p.req, saved));
      } catch (e) {
        p.reject(e as Error);
      }
    }
    if ((this.opts.deleteReplayAfterCut || this.saver) && !this.queue.length) {
      try { rmSync(saved.path, { force: true }); } catch (e) { log.warn(`Could not delete replay ${saved.path}: ${e}`); }
    }
  }

  /**
   * Link mode: gets the recent recording, and when less than a full clip
   * has been recorded yet (the recording just started or reconnected),
   * waits for the rest before cutting.
   */
  private async saveEnough(from: number): Promise<{ path: string; fileEnd: number; durationS: number }> {
    const needS = CLIP_MIN_S + 1;
    for (let attempt = 0; ; attempt++) {
      const r = await this.saver!(from);
      const durationS = await this.probeDuration(r.path);
      if (durationS >= needS || attempt >= 2) return { path: r.path, fileEnd: r.fileStart + durationS * 1000, durationS };
      log.info(`Only ${durationS.toFixed(1)} s recorded so far; waiting for ${needS} s before cutting`);
      try { rmSync(r.path, { force: true }); } catch { /* removed later */ }
      await new Promise((res) => setTimeout(res, Math.ceil(needS - durationS + 1) * 1000));
    }
  }

  /**
   * Sends SaveReplayBuffer and waits for ReplayBufferSaved. The file's end is
   * taken as the moment the request was sent: OBS writes the buffer up to
   * that point, and writing 300 s to disk can take a second or two, so the
   * event's arrival time would shift every clip slightly early.
   */
  private saveReplay(): Promise<{ path: string; fileEnd: number; durationS: number }> {
    return new Promise((resolve, reject) => {
      let done = false;
      const sentAt = this.clock.now();
      const onSaved = async (ev: { savedReplayPath: string }) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.obs.off('ReplayBufferSaved', onSaved);
        try {
          const durationS = await this.probeDuration(ev.savedReplayPath);
          resolve({ path: ev.savedReplayPath, fileEnd: sentAt, durationS });
        } catch (e) {
          reject(e as Error);
        }
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        this.obs.off('ReplayBufferSaved', onSaved);
        reject(new Error('OBS did not report a saved replay in time. Is the Replay Buffer running?'));
      }, this.opts.saveTimeoutMs ?? 20_000);
      this.obs.on('ReplayBufferSaved', onSaved);
      this.obs.call('SaveReplayBuffer').catch((e: Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.obs.off('ReplayBufferSaved', onSaved);
        reject(new Error(`OBS refused SaveReplayBuffer: ${e.message}. Is the Replay Buffer running?`));
      });
    });
  }

  async probeDuration(file: string): Promise<number> {
    const r = await run(this.opts.ffprobePath, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { timeoutMs: 30_000 });
    const d = parseFloat(r.stdout.trim());
    if (r.code !== 0 || !Number.isFinite(d)) throw new Error(`ffprobe could not read ${file}: ${r.stderr.trim()}`);
    return d;
  }

  private async cutOne(req: ClipRequest, saved: { path: string; fileEnd: number; durationS: number }): Promise<ClipRow> {
    // The full-length clip around the moment has to reach into the file; only then is it slid inside.
    const wanted = fitClip(-Infinity, Infinity, req.clipStart, req.clipEnd);
    const inFile = planCut(saved.fileEnd, saved.durationS, wanted.start, wanted.end);
    const fit = fitClip(saved.fileEnd - saved.durationS * 1000, saved.fileEnd, req.clipStart, req.clipEnd);
    const plan = inFile && planCut(saved.fileEnd, saved.durationS, fit.start, fit.end);
    if (!plan) throw new Error(this.saver ? 'That moment is no longer in the recording (it keeps the last 6 minutes).' : 'The moment is no longer in the Replay Buffer. Raise Maximum Replay Time in OBS.');
    if (plan.t < CLIP_MIN_S - 0.5) log.warn(`Clip "${req.title}" is ${plan.t.toFixed(1)} s: only that much was recorded`);
    const dir = join(this.opts.clipsDir, req.sessionId);
    mkdirSync(dir, { recursive: true });
    let base = clipBaseName(plan.start, req.title);
    let n = 2;
    while (existsSync(join(dir, `${base}.mp4`))) base = `${clipBaseName(plan.start, req.title)}-${n++}`;
    const mp4 = join(dir, `${base}.mp4`);
    const jpg = join(dir, `${base}.jpg`);
    const started = this.clock.now();
    const r = await run(this.opts.ffmpegPath, buildCutArgs(saved.path, plan, mp4), { timeoutMs: 180_000 });
    if (r.code !== 0) throw new Error(`ffmpeg failed: ${r.stderr.trim().slice(-400)}`);
    // Thumbnail from the middle of the finished clip: it starts on a keyframe, so the frame decodes
    // cleanly, and the middle is more telling than a stream's first, often black, second.
    const th = await run(this.opts.ffmpegPath, buildThumbArgs(mp4, Math.max(0, plan.t / 2 - 1), jpg), { timeoutMs: 30_000 });
    log.info(`Cut ${mp4} (${plan.t.toFixed(1)} s) in ${this.clock.now() - started} ms`);
    const row: ClipRow = {
      id: newId(),
      session_id: req.sessionId,
      candidate_id: req.candidateId,
      start_ts: Math.round(plan.start),
      end_ts: Math.round(plan.end),
      path: mp4,
      thumb_path: th.code === 0 ? jpg : null,
      title: req.title,
      category: req.category,
      score: req.score,
      status: 'new',
      feedback: null,
    };
    try { await this.onRow(row); } catch (e) { log.error(`Could not save clip ${row.id} to the database: ${e}`); }
    this.emit('clip', row);
    return row;
  }
}

/** Re-cut a saved clip file to [startS, endS] seconds of itself (review-screen trim). */
export async function trimFile(ffmpegPath: string, input: string, startS: number, endS: number, output: string) {
  const r = await run(ffmpegPath, buildCutArgs(input, { ss: startS, t: endS - startS }, output), { timeoutMs: 180_000 });
  if (r.code !== 0) throw new Error(`ffmpeg failed: ${r.stderr.trim().slice(-400)}`);
}

/**
 * Trims a clip to [startS, endS] seconds of itself. Writes new files next to
 * the old ones (the review player may still have the old MP4 open on
 * Windows), makes a new thumbnail, then removes the old files if it can.
 */
export async function trimClip(ffmpegPath: string, row: Pick<ClipRow, 'path' | 'thumb_path' | 'start_ts'>, startS: number, endS: number, stamp = Date.now()) {
  if (!(endS - startS >= 1)) throw new Error('Choose an end at least 1 s after the start.');
  const base = row.path.replace(/(\.t\d+)?\.mp4$/i, '');
  const path = `${base}.t${stamp}.mp4`;
  const thumb = `${base}.t${stamp}.jpg`;
  try {
    await trimFile(ffmpegPath, row.path, Math.max(0, startS), endS, path);
    const r = await run(ffmpegPath, buildThumbArgs(path, 0, thumb), { timeoutMs: 60_000 });
    const thumbOk = r.code === 0;
    for (const old of [row.path, row.thumb_path]) if (old) { try { rmSync(old, { force: true }); } catch { /* still open; harmless */ } }
    return {
      path, thumb_path: thumbOk ? thumb : null,
      start_ts: row.start_ts + Math.round(Math.max(0, startS) * 1000),
      end_ts: row.start_ts + Math.round(endS * 1000),
    };
  } catch (e) {
    rmSync(path, { force: true });
    rmSync(thumb, { force: true });
    throw e;
  }
}
