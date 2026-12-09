import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import type { Clock } from '../core/clock';
import { log } from '../core/log';
import { run } from '../core/proc';
import type { SignalStore } from '../signals/SignalStore';

export const CHUNK_SECONDS = 5;

export interface MicTranscriberOptions {
  ffmpegPath: string;
  whisperPath: string;       // whisper-cli(.exe)
  whisperModelPath: string;  // ggml-base.en.bin
  micDevice: string;         // dshow device name
  tempDir: string;           // %TEMP%\clipper
  /** Input format/device args; defaults to Windows dshow. Overridable for tests. */
  inputArgs?: string[];
}

/** ffmpeg args for one long-lived recorder writing 5 s 16 kHz mono WAV chunks. */
export function buildRecorderArgs(o: MicTranscriberOptions): string[] {
  const input = o.inputArgs ?? ['-f', 'dshow', '-i', `audio=${o.micDevice}`];
  return [
    '-hide_banner', '-loglevel', 'info', '-y',
    ...input,
    '-ac', '1', '-ar', '16000',
    '-f', 'segment', '-segment_time', String(CHUNK_SECONDS), '-reset_timestamps', '1',
    join(o.tempDir, 'mic_%06d.wav'),
  ];
}

/** Index of the chunk ffmpeg just opened, from its "Opening '...mic_000012.wav' for writing" log line. */
export function parseOpenedChunk(line: string): number | null {
  const m = /Opening '.*mic_(\d{6})\.wav' for writing/.exec(line);
  return m ? parseInt(m[1], 10) : null;
}

export interface WhisperSegment { fromMs: number; toMs: number; text: string; }

/** Parses whisper.cpp's -oj output; drops blanks and bracketed non-speech tags. */
export function parseWhisperJson(json: string): WhisperSegment[] {
  const data = JSON.parse(json) as { transcription?: { offsets?: { from: number; to: number }; text?: string }[] };
  const out: WhisperSegment[] = [];
  for (const s of data.transcription ?? []) {
    const text = (s.text ?? '').replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*/g, '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    out.push({ fromMs: s.offsets?.from ?? 0, toMs: s.offsets?.to ?? 0, text });
  }
  return out;
}

/**
 * Runs whisper.cpp on one WAV chunk, pushes its lines to the store stamped
 * from chunkStart, and deletes the chunk and whisper's JSON afterwards.
 */
export async function transcribeChunk(
  o: { whisperPath: string; whisperModelPath: string }, wav: string, chunkStart: number, store: SignalStore,
) {
  const outBase = wav.replace(/\.wav$/, '');
  try {
    const r = await run(o.whisperPath, ['-m', o.whisperModelPath, '-f', wav, '-oj', '-of', outBase, '-np', '-nt'], { timeoutMs: 30_000 });
    if (r.code !== 0) throw new Error(r.stderr.trim().slice(-300));
    const segs = parseWhisperJson(readFileSync(`${outBase}.json`, 'utf8'));
    for (const s of segs) store.pushTranscript({ ts: chunkStart + s.fromMs, text: s.text });
  } finally {
    rmSync(wav, { force: true });
    rmSync(`${outBase}.json`, { force: true });
  }
}

/** Parses `ffmpeg -list_devices true -f dshow -i dummy` output into audio device names. */
export function parseDshowAudioDevices(stderr: string): string[] {
  const names: string[] = [];
  let inAudioSection = false;
  for (const line of stderr.split(/\r?\n/)) {
    if (/DirectShow audio devices/i.test(line)) { inAudioSection = true; continue; }
    if (/DirectShow video devices/i.test(line)) { inAudioSection = false; continue; }
    if (/Alternative name/i.test(line)) continue;
    const m = /"([^"]+)"(?:\s+\((audio|video|none)\))?/.exec(line);
    if (!m) continue;
    if (m[2] === 'audio' || (m[2] === undefined && inAudioSection)) names.push(m[1]);
  }
  return [...new Set(names)];
}

export async function listMicDevices(ffmpegPath: string): Promise<string[]> {
  const r = await run(ffmpegPath, ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], { timeoutMs: 15_000 });
  return parseDshowAudioDevices(r.stderr);
}

/**
 * Records the mic with ffmpeg in 5 s WAV chunks and transcribes each closed
 * chunk with whisper.cpp (design §2 step 5). Speech reaches SignalStore 5–6 s
 * after it is spoken. Emits 'state' ('running' | 'error' | 'off', detail?).
 */
export class MicTranscriber extends EventEmitter {
  private proc: ChildProcess | null = null;
  private audioStart = 0;
  private work: Promise<void> = Promise.resolve();
  private stopping = false;
  private lastOpened = -1;

  constructor(private store: SignalStore, private clock: Clock, public opts: MicTranscriberOptions) { super(); }

  start() {
    if (this.proc) return;
    if (!this.opts.micDevice && !this.opts.inputArgs) { this.emit('state', 'off', 'No microphone chosen on the Setup page.'); return; }
    mkdirSync(this.opts.tempDir, { recursive: true });
    for (const f of safeList(this.opts.tempDir)) if (/^mic_\d+\.(wav|json)$/.test(f)) rmSync(join(this.opts.tempDir, f), { force: true });
    this.stopping = false;
    this.lastOpened = -1;
    const p = spawn(this.opts.ffmpegPath, buildRecorderArgs(this.opts), { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    this.proc = p;
    let buf = '';
    let tail = '';
    p.stderr!.on('data', (d: Buffer) => {
      buf += d.toString();
      tail = (tail + d.toString()).slice(-2000);
      const lines = buf.split(/\r?\n|\r/);
      buf = lines.pop() ?? '';
      for (const line of lines) this.onLine(line);
    });
    p.on('error', (e) => { this.emit('state', 'error', `Could not start ffmpeg: ${e.message}`); this.proc = null; });
    p.on('close', (code) => {
      this.proc = null;
      if (this.lastOpened >= 0) this.enqueue(this.lastOpened); // final partial chunk
      if (!this.stopping) {
        log.warn(`Mic recorder exited (${code}): ${tail.trim().split(/\r?\n/).slice(-3).join(' | ')}`);
        this.emit('state', 'error', 'The mic recorder stopped. Check the microphone on the Setup page.');
      } else this.emit('state', 'off');
    });
  }

  private onLine(line: string) {
    const n = parseOpenedChunk(line);
    if (n == null) return;
    if (n === 0) {
      this.audioStart = this.clock.now();
      this.emit('state', 'running');
    }
    if (n > 0) this.enqueue(n - 1);
    this.lastOpened = n;
  }

  private enqueue(n: number) {
    this.work = this.work.then(() => this.transcribe(n)).catch((e) => log.warn(`Transcribe chunk ${n} failed: ${e}`));
  }

  /** Transcribe chunk N and push its lines; exposed for tests. */
  async transcribe(n: number) {
    const wav = join(this.opts.tempDir, `mic_${String(n).padStart(6, '0')}.wav`);
    await transcribeChunk(this.opts, wav, this.audioStart + n * CHUNK_SECONDS * 1000, this.store);
  }

  async stop() {
    const p = this.proc;
    this.stopping = true;
    if (!p) { await this.work; return; }
    try { p.stdin?.write('q'); } catch { /* ignore */ }
    await new Promise<void>((res) => {
      const t = setTimeout(() => { p.kill('SIGKILL'); res(); }, 3000);
      p.once('close', () => { clearTimeout(t); res(); });
    });
    await this.work;
  }
}

function safeList(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}
