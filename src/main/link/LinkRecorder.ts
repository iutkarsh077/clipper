import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { Clock } from '../core/clock';
import { log } from '../core/log';
import { run as runProc } from '../core/proc';
import { transcribeChunk, CHUNK_SECONDS } from '../capture/MicTranscriber';
import { mulToDb } from '../obs/LevelMeter';
import type { SignalStore } from '../signals/SignalStore';

export const SEGMENT_SECONDS = 10;
export const FRAME_EVERY_S = 2;
export const LEVEL_RATE = 8000;
export const RETAIN_MS = 6 * 60_000;

export interface LinkRecorderOptions {
  ffmpegPath: string;
  whisperPath: string;
  whisperModelPath: string;
  /** Working folder for the rolling recording (e.g. %TEMP%\clipper\link). */
  workDir: string;
}

/**
 * One ffmpeg reads the live stream in real time (-re) and writes:
 *  1. 10 s MPEG-TS segments, copied without re-encoding: the rolling buffer clips are cut from;
 *  2. a 768-wide JPEG every 2 s for Claude;
 *  3. 5 s 16 kHz mono WAV chunks for whisper;
 *  4. 8 kHz mono PCM on stdout for the loudness meter.
 * Reading at real-time speed keeps every signal stamped on the same clock.
 */
export function buildLinkRecorderArgs(inputArgs: string[], runDir: string): string[] {
  // Sound comes from the last input: the same one as the video, or a separate audio stream.
  const a = Math.max(0, inputArgs.filter((x) => x === '-i').length - 1);
  return [
    '-hide_banner', '-loglevel', 'info', '-y',
    ...inputArgs,
    '-map', '0:v:0', '-map', `${a}:a:0?`, '-c', 'copy',
    '-f', 'segment', '-segment_time', String(SEGMENT_SECONDS), '-segment_format', 'mpegts',
    join(runDir, 'seg_%06d.ts'),
    '-map', '0:v:0', '-vf', `fps=1/${FRAME_EVERY_S},scale=768:-2`, '-q:v', '5',
    '-f', 'image2', join(runDir, 'frame_%06d.jpg'),
    '-map', `${a}:a:0`, '-ac', '1', '-ar', '16000',
    '-f', 'segment', '-segment_time', String(CHUNK_SECONDS), '-reset_timestamps', '1',
    join(runDir, 'aud_%06d.wav'),
    '-map', `${a}:a:0`, '-ac', '1', '-ar', String(LEVEL_RATE), '-f', 's16le', 'pipe:1',
  ];
}

export function hlsInputArgs(hlsUrl: string, audioUrl?: string): string[] {
  return audioUrl ? ['-re', '-i', hlsUrl, '-re', '-i', audioUrl] : ['-re', '-i', hlsUrl];
}

/** "Opening '…seg_000012.ts' for writing" → { kind: 'seg', n: 12 }. */
export function parseOpened(line: string): { kind: 'seg' | 'aud'; n: number; path: string } | null {
  const m = /Opening '(.*(seg|aud)_(\d{6})\.(?:ts|wav))' for writing/.exec(line);
  return m ? { kind: m[2] as 'seg' | 'aud', n: parseInt(m[3], 10), path: m[1] } : null;
}

/** Peak dBFS of each 100 ms block of signed 16-bit little-endian samples. */
export function blockPeaks(pcm: Buffer, samplesPerBlock = LEVEL_RATE / 10): number[] {
  const out: number[] = [];
  const n = Math.floor(pcm.length / 2);
  for (let b = 0; b + samplesPerBlock <= n; b += samplesPerBlock) {
    let peak = 0;
    for (let i = b; i < b + samplesPerBlock; i++) {
      const v = Math.abs(pcm.readInt16LE(i * 2));
      if (v > peak) peak = v;
    }
    out.push(mulToDb(peak / 32768));
  }
  return out;
}

interface Segment { n: number; path: string; openedAt: number; run: number; }

/** Joins MPEG-TS segments byte for byte (whole 188-byte packets only). */
function joinBytes(segs: Segment[], out: string) {
  const fd = openSync(out, 'w');
  try {
    for (const s of segs) {
      let data: Buffer;
      try { data = readFileSync(s.path); } catch { continue; }
      writeSync(fd, data, 0, data.length - (data.length % 188));
    }
  } finally { closeSync(fd); }
}

/**
 * Records a YouTube live stream on this PC for link mode and feeds frames,
 * loudness and speech into the SignalStore. saveRecent() hands ClipCutter a
 * file of the last few minutes, the way OBS's Replay Buffer does.
 *
 * Emits 'state' ('recording' | 'error' | 'off', detail?) and
 * 'exit' (code, stopping) when ffmpeg ends.
 */
export class LinkRecorder extends EventEmitter {
  private proc: ChildProcess | null = null;
  private runNo = 0;
  private runDir = '';
  private segments: Segment[] = [];
  private runEnds = new Map<number, number>();
  private audStarts = new Map<number, number>();
  private lastAud = -1;
  private pcmRest = Buffer.alloc(0);
  private frameSeen = new Map<string, number>();
  private timer: { clear(): void } | null = null;
  private work: Promise<void> = Promise.resolve();
  private stopping = false;
  private saveNo = 0;
  framesPushed = 0;

  constructor(private store: SignalStore, private clock: Clock, public opts: LinkRecorderOptions) { super(); }

  get running() { return !!this.proc; }

  /** Deletes everything from earlier sessions. */
  reset() {
    // Best effort: on Windows a file another process still holds can't be deleted yet,
    // and that must never stop a session from starting or ending.
    try { rmSync(this.opts.workDir, { recursive: true, force: true }); } catch (e) { log.warn(`Could not clear the old recording: ${(e as Error).message}`); }
    this.segments = [];
    this.runEnds.clear();
    this.runNo = 0;
  }

  /** Starts (or restarts, after a dropped connection) recording into a new run folder. */
  start(inputArgs: string[]) {
    if (this.proc) return;
    this.runNo++;
    this.runDir = join(this.opts.workDir, `run${this.runNo}-${Date.now()}`); // a new name, so leftovers can't clash
    mkdirSync(this.runDir, { recursive: true });
    this.audStarts.clear();
    this.lastAud = -1;
    this.pcmRest = Buffer.alloc(0);
    this.frameSeen.clear();
    this.stopping = false;
    const run = this.runNo;
    const dir = this.runDir;
    const p = spawn(this.opts.ffmpegPath, buildLinkRecorderArgs(inputArgs, dir), { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = p;
    let buf = '';
    let tail = '';
    p.stderr!.on('data', (d: Buffer) => {
      const s = d.toString();
      tail = (tail + s).slice(-3000);
      buf += s;
      const lines = buf.split(/\r?\n|\r/);
      buf = lines.pop() ?? '';
      for (const line of lines) this.onLine(line, run);
    });
    p.stdout!.on('data', (d: Buffer) => this.onPcm(d));
    p.on('error', (e) => { this.proc = null; this.emit('state', 'error', `Could not start ffmpeg: ${e.message}`); });
    p.on('close', (code) => {
      this.proc = null;
      this.runEnds.set(run, this.clock.now());
      this.timer?.clear();
      this.timer = null;
      this.pollFrames(dir, true);
      if (this.lastAud >= 0) this.enqueue(dir, this.lastAud);
      if (!this.stopping) log.warn(`Link recorder exited (${code}): ${tail.trim().split(/\r?\n/).slice(-3).join(' | ')}`);
      this.emit('exit', code ?? -1, this.stopping);
      if (this.stopping) this.emit('state', 'off');
    });
    this.timer?.clear();
    this.timer = this.clock.setInterval(() => { this.pollFrames(dir, false); this.prune(); }, 500);
  }

  private onLine(line: string, run: number) {
    const o = parseOpened(line);
    if (!o) return;
    const now = this.clock.now();
    if (o.kind === 'seg') {
      if (!this.segments.some((s) => s.run === run)) this.emit('state', 'recording');
      this.segments.push({ n: o.n, path: o.path, openedAt: now, run });
    } else {
      this.audStarts.set(o.n, now);
      if (o.n > 0) this.enqueue(this.runDir, o.n - 1);
      this.lastAud = o.n;
    }
  }

  private onPcm(d: Buffer) {
    const all = this.pcmRest.length ? Buffer.concat([this.pcmRest, d]) : d;
    const block = (LEVEL_RATE / 10) * 2;
    const whole = all.length - (all.length % block);
    const peaks = blockPeaks(all.subarray(0, whole));
    this.pcmRest = Buffer.from(all.subarray(whole));
    const now = this.clock.now();
    peaks.forEach((db, i) => this.store.pushLevel({ ts: now - (peaks.length - 1 - i) * 100, input: 'mic', peakDb: db }));
  }

  private enqueue(dir: string, n: number) {
    const start = this.audStarts.get(n);
    if (start == null) return;
    this.audStarts.delete(n);
    const wav = join(dir, `aud_${String(n).padStart(6, '0')}.wav`);
    if (!this.opts.whisperModelPath) { rmSync(wav, { force: true }); return; }
    this.work = this.work
      .then(() => transcribeChunk(this.opts, wav, start, this.store))
      .catch((e) => log.debug(`Transcribe stream chunk ${n} failed: ${e}`));
  }

  /** Pushes each finished frame, stamped with when it first appeared. */
  pollFrames(dir = this.runDir, all = false) {
    let names: string[];
    try { names = readdirSync(dir).filter((f) => /^frame_\d{6}\.jpg$/.test(f)).sort(); } catch { return; }
    const now = this.clock.now();
    for (const f of names) if (!this.frameSeen.has(f)) this.frameSeen.set(f, now);
    // The newest file may still be being written; it's taken on the next poll.
    const ready = all ? names : names.slice(0, -1);
    for (const f of ready) {
      const full = join(dir, f);
      try {
        const jpg = readFileSync(full);
        if (jpg.length > 0) { this.store.pushFrame({ ts: this.frameSeen.get(f) ?? now, jpegBase64: jpg.toString('base64') }); this.framesPushed++; }
      } catch (e) { log.debug(`Frame ${f}: ${e}`); }
      rmSync(full, { force: true });
      this.frameSeen.delete(f);
    }
  }

  /** Drops segments older than RETAIN_MS (the current run's open segment always stays). */
  prune() {
    const cutoff = this.clock.now() - RETAIN_MS;
    while (this.segments.length > 1 && this.segments[1].openedAt < cutoff) {
      const s = this.segments.shift()!;
      rmSync(s.path, { force: true });
    }
  }

  /**
   * Joins the recorded segments that cover `from`..now into one MPEG-TS file
   * and returns its path and the clock time its first frame was recorded.
   * Segments from one ffmpeg run are joined byte for byte. When the stream
   * reconnected in between, the earlier run is joined on too (with ffmpeg's
   * concat), so a clip right after a reconnect isn't cut to a few seconds.
   * The newest run keeps exact times; the earlier part shifts by the gap.
   */
  async saveRecent(from: number): Promise<{ path: string; fileStart: number }> {
    const all = this.segments;
    if (!all.length) throw new Error('Nothing has been recorded from the stream yet.');
    let i = 0;
    for (let k = 0; k < all.length; k++) if (all[k].openedAt <= from - 1000) i = k;
    const groups: Segment[][] = [];
    for (const seg of all.slice(i)) {
      const g = groups[groups.length - 1];
      if (g && g[0].run === seg.run) g.push(seg); else groups.push([seg]);
    }
    const last = groups[groups.length - 1];
    const out = join(this.opts.workDir, `replay_${++this.saveNo}.ts`);
    if (groups.length === 1) {
      joinBytes(last, out);
      return { path: out, fileStart: last[0].openedAt };
    }
    const parts = groups.map((g, k) => { const part = join(this.opts.workDir, `replay_${this.saveNo}_part${k}.ts`); joinBytes(g, part); return part; });
    const list = join(this.opts.workDir, `replay_${this.saveNo}.txt`);
    writeFileSync(list, parts.map((f) => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n') + '\n');
    try {
      const r = await runProc(this.opts.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-map', '0', '-c', 'copy', '-f', 'mpegts', out], { timeoutMs: 120_000 });
      if (r.code !== 0) throw new Error(r.stderr.trim().slice(-300));
      // Earlier runs last from their first segment until that ffmpeg stopped.
      let before = 0;
      for (let k = 0; k < groups.length - 1; k++) {
        const g = groups[k];
        const endAt = this.runEnds.get(g[0].run) ?? groups[k + 1][0].openedAt;
        before += Math.max(0, endAt - g[0].openedAt);
      }
      return { path: out, fileStart: last[0].openedAt - before };
    } catch (e) {
      log.warn(`Could not join the recording across a reconnect (${(e as Error).message}); using the part since the reconnect`);
      joinBytes(last, out);
      return { path: out, fileStart: last[0].openedAt };
    } finally {
      for (const f of [...parts, list]) rmSync(f, { force: true });
    }
  }

  /** Stops ffmpeg and waits for the last speech chunk. Keeps the segments for pending cuts. */
  async stop() {
    const p = this.proc;
    this.stopping = true;
    if (p) {
      try { p.stdin?.write('q'); } catch { /* ignore */ }
      await new Promise<void>((res) => {
        const t = setTimeout(() => { p.kill('SIGKILL'); res(); }, 4000);
        p.once('close', () => { clearTimeout(t); res(); });
      });
    }
    await this.work;
  }

  /** Deletes the rolling recording; call after the last clip is cut. */
  cleanup() {
    if (this.proc) return;
    this.reset();
  }
}
