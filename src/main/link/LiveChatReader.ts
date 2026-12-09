import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { closeSync, existsSync, mkdirSync, openSync, readSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Clock } from '../core/clock';
import { log } from '../core/log';
import type { ChatKind, ChatMessage, SignalStore } from '../signals/SignalStore';
import { jsRuntimeArgs } from './resolve';
import { killTree } from '../core/proc';

// Reads a public live chat with yt-dlp (no Google sign-in, no API quota):
//   yt-dlp --skip-download --write-subs --sub-langs live_chat --no-part -o <dir>/chat <video>
// yt-dlp appends one JSON object per line to chat.live_chat.json as messages
// arrive; this tails that file.

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (v && typeof v === 'object' ? (v as Json) : undefined);

function runsText(m: unknown): string {
  const o = obj(m);
  if (!o) return '';
  if (typeof o.simpleText === 'string') return o.simpleText;
  const runs = Array.isArray(o.runs) ? o.runs : [];
  return runs.map((r) => {
    const ro = obj(r) ?? {};
    if (typeof ro.text === 'string') return ro.text;
    const emoji = obj(ro.emoji);
    const sc = emoji && Array.isArray(emoji.shortcuts) ? emoji.shortcuts[0] : undefined;
    return typeof sc === 'string' ? sc : '';
  }).join('');
}

const RENDERERS: [string, ChatKind][] = [
  ['liveChatTextMessageRenderer', 'text'],
  ['liveChatPaidMessageRenderer', 'superChat'],
  ['liveChatPaidStickerRenderer', 'superSticker'],
  ['liveChatMembershipItemRenderer', 'newSponsor'],
  ['liveChatSponsorshipsGiftPurchaseAnnouncementRenderer', 'newSponsor'],
];

function fromItem(item: Json): ChatMessage | null {
  for (const [key, kind] of RENDERERS) {
    let r = obj(item[key]);
    if (!r) continue;
    // Gift announcements nest the useful part one level down.
    const header = obj(obj(r.header)?.liveChatSponsorshipsHeaderRenderer);
    if (header) r = { ...header, timestampUsec: r.timestampUsec, authorName: header.authorName ?? r.authorName };
    const usec = Number(r.timestampUsec);
    if (!Number.isFinite(usec) || usec <= 0) return null;
    let text = runsText(r.message);
    if (kind === 'superChat') text = `${runsText(r.purchaseAmountText)} ${text}`.trim();
    if (kind === 'superSticker') text = `${runsText(r.purchaseAmountText)} sticker`.trim();
    if (kind === 'newSponsor') text = runsText(r.headerSubtext) || runsText(r.primaryText) || runsText(r.message) || 'new member';
    return { ts: Math.round(usec / 1000), author: runsText(r.authorName) || '?', text, kind };
  }
  return null;
}

/**
 * Parses one line of yt-dlp's live_chat JSON. Handles both the replay-style
 * wrapper yt-dlp writes ({replayChatItemAction:{actions:[…]}}) and a bare
 * action ({addChatItemAction:{item:…}}). Returns [] for anything that isn't a
 * chat message (tickers, deletions, polls) or a broken line.
 */
export function parseLiveChatLine(line: string): ChatMessage[] {
  let data: Json;
  try { data = JSON.parse(line) as Json; } catch { return []; }
  const replay = obj(data.replayChatItemAction);
  const actions = replay && Array.isArray(replay.actions) ? replay.actions : [data];
  const out: ChatMessage[] = [];
  for (const a of actions) {
    const item = obj(obj(obj(a)?.addChatItemAction)?.item);
    if (!item) continue;
    const m = fromItem(item);
    if (m) out.push(m);
  }
  return out;
}

/**
 * How late chat reaches us, and how far off this PC's clock is from YouTube's.
 *
 * yt-dlp asks YouTube for new chat, then waits the `timeoutMs` YouTube gives
 * (often 5 to 10 s) before it writes the batch, so a message lands here
 * anywhere from a few seconds to about 20 s after it was sent. Scoring has to
 * look that far back or it never sees the chat. Message times come from
 * YouTube's clock; if this PC's clock is off, every message looks like it is
 * from the future or from long ago, so the shift is measured and taken out.
 */
export class ChatTiming {
  private delays: number[] = [];   // arrival - YouTube time, last 300 messages
  private shift = 0;               // added to YouTube times to put them on this PC's clock

  /** Records a batch that arrived at `now` and returns the shift to add to its times. */
  add(now: number, times: number[]): number {
    for (const t of times) this.delays.push(now - t);
    if (this.delays.length > 300) this.delays.splice(0, this.delays.length - 300);
    const min = Math.min(...this.delays);
    // A message can't arrive before it was sent: a negative delay means this PC's clock is behind.
    // Every message older than 90 s means the clock is ahead (or chat stalled for a long time).
    let want = 0;
    if (min < -1000) want = min - 500;
    else if (min > 90_000) want = min - 3000;
    if (Math.abs(want - this.shift) > 2000) this.shift = want;
    return this.shift;
  }

  get clockShiftMs() { return this.shift; }

  /** How far back scoring should look so most chat has arrived (null until there is enough chat). */
  lagHint(): number | null {
    if (this.delays.length < 10) return null;
    const d = this.delays.map((x) => x - this.shift).sort((a, b) => a - b);
    const p90 = d[Math.floor(d.length * 0.9)];
    return Math.min(45_000, Math.max(0, Math.round(p90 + 1500)));
  }

  reset() { this.delays = []; this.shift = 0; }
}

export interface LiveChatReaderOptions {
  ytDlpPath: string;
  workDir: string;
  /** Subtract from YouTube's timestamps; 0 in link mode (we watch with viewers' delay too). */
  latencyMs: number;
}

/**
 * Runs yt-dlp's live chat download for one video and pushes each message into
 * the SignalStore. Emits 'state' ('live' | 'error' | 'off', detail?).
 */
export class LiveChatReader extends EventEmitter {
  private proc: ChildProcess | null = null;
  private timer: { clear(): void } | null = null;
  private pos = 0;
  private partial: Buffer = Buffer.alloc(0);
  private exited = false;
  private file = '';
  private stopping = false;
  private seen = 0;
  private runNo = 0;
  private startedAt = 0;
  private lastNote = 0;
  private warnedQuiet = false;
  private tail = '';
  readonly timing = new ChatTiming();

  constructor(private store: SignalStore, private clock: Clock, public opts: LiveChatReaderOptions) { super(); }

  get messagesSeen() { return this.seen; }
  /** How far back scoring should look so chat has arrived; null until enough chat came in. */
  lagHint() { return this.timing.lagHint(); }

  start(videoUrl: string) {
    if (this.proc) { killTree(this.proc, true); this.proc = null; } // an old reader that never closed
    // A new folder each time: on Windows a file another process still holds can't be deleted,
    // and that used to stop the whole session from starting.
    try { rmSync(this.opts.workDir, { recursive: true, force: true }); } catch { /* still open somewhere; the new folder avoids it */ }
    const runDir = join(this.opts.workDir, `run${++this.runNo}-${Date.now()}`);
    mkdirSync(runDir, { recursive: true });
    this.file = join(runDir, 'chat.live_chat.json');
    this.pos = 0;
    this.partial = Buffer.alloc(0);
    this.stopping = false;
    this.exited = false;
    this.seen = 0;
    this.startedAt = this.clock.now();
    this.lastNote = 0;
    this.warnedQuiet = false;
    this.timing.reset();
    log.info(`Chat reader started for ${videoUrl}, writing to ${this.file}`);
    const args = [...jsRuntimeArgs(this.opts.ytDlpPath), '--no-warnings', '--ignore-no-formats-error', '--skip-download', '--write-subs', '--sub-langs', 'live_chat', '--no-part', '--no-playlist', '-o', join(runDir, 'chat'), videoUrl];
    const p = spawn(this.opts.ytDlpPath, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    this.proc = p;
    this.tail = '';
    p.stderr!.on('data', (d: Buffer) => { this.tail = (this.tail + d.toString()).slice(-2000); });
    p.on('error', (e) => { this.proc = null; this.emit('state', 'error', `Could not start yt-dlp for chat: ${e.message}`); });
    // 'exit', not 'close': a leftover child can keep the pipes open long after yt-dlp itself ends.
    p.on('exit', (code) => {
      if (this.proc !== p) return;
      this.proc = null;
      this.exited = true;
      this.poll();
      if (!this.stopping) {
        log.warn(`Chat reader exited (${code}) after ${this.seen} messages: ${this.lastErr() || 'no message from yt-dlp'}`);
        this.emit('state', code === 0 ? 'off' : 'error', code === 0 ? 'Chat ended.' : 'Live chat stopped; clips still use video and audio.');
      }
    });
    this.timer?.clear();
    this.timer = this.clock.setInterval(() => this.poll(), 1000);
    this.emit('state', 'live', 'Waiting for the first chat messages.');
  }

  /** The last couple of lines yt-dlp printed on stderr. */
  private lastErr() { return this.tail.trim().split(/\r?\n/).slice(-2).join(' | '); }

  /** Shows how chat is going on the Chat pill, and says so in the log when nothing arrives. */
  private note(now: number) {
    if (this.seen > 0) {
      if (now - this.lastNote < 5000) return;
      this.lastNote = now;
      const lag = this.timing.lagHint();
      const shift = this.timing.clockShiftMs;
      const parts = [`${this.seen.toLocaleString('en-US')} chat messages read`];
      if (lag != null) parts.push(`arriving about ${Math.round(lag / 1000)} s late`);
      if (Math.abs(shift) >= 2000) parts.push(`PC clock is ${Math.round(Math.abs(shift) / 1000)} s ${shift < 0 ? 'behind' : 'ahead of'} YouTube (corrected)`);
      this.emit('state', 'live', parts.join(', ') + '.');
    } else if (!this.warnedQuiet && now - this.startedAt > 60_000) {
      this.warnedQuiet = true;
      const file = existsSync(this.file) ? 'the chat file exists but has no messages' : 'the chat file was never created';
      log.warn(`No chat messages after 60 s (${file}: ${this.file}). yt-dlp says: ${this.lastErr() || 'nothing'}`);
      this.emit('state', 'live', `No chat messages yet (${file}). ${this.lastErr()}`.trim());
    }
  }

  /** Reads lines added since the last poll; exposed for tests. */
  poll() {
    const now = this.clock.now();
    const data = this.readNew();
    if (data.length) {
      // Only whole lines; the rest (and any half-written character) waits for the next read.
      const all = this.partial.length ? Buffer.concat([this.partial, data]) : data;
      const end = all.lastIndexOf(0x0a);
      this.partial = Buffer.from(end < 0 ? all : all.subarray(end + 1));
      const batch: ChatMessage[] = [];
      if (end >= 0) for (const line of all.subarray(0, end).toString('utf8').split('\n')) batch.push(...parseLiveChatLine(line));
      if (batch.length) {
        const shift = this.timing.add(now, batch.map((m) => m.ts));
        for (const m of batch) {
          this.seen++;
          this.store.pushChat({ ...m, ts: m.ts + shift - this.opts.latencyMs });
        }
      }
    }
    if (!this.stopping && !this.exited) this.note(now);
  }

  /**
   * Reads whatever was added to the chat file since last time. Reads until the
   * end instead of trusting the file size: on Windows the size another process
   * is still writing can read as stale.
   */
  private readNew(): Buffer {
    const none = Buffer.alloc(0);
    if (!this.file || !existsSync(this.file)) return none;
    let fd: number;
    try { fd = openSync(this.file, 'r'); } catch { return none; }
    try {
      const chunks: Buffer[] = [];
      const buf = Buffer.alloc(64 * 1024);
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, this.pos);
        if (n <= 0) break;
        chunks.push(Buffer.from(buf.subarray(0, n)));
        this.pos += n;
      }
      if (!chunks.length && this.pos > 0) {
        // Nothing new: check the file wasn't started over (shorter than what we read).
        const probe = readSync(fd, Buffer.alloc(1), 0, 1, this.pos - 1);
        if (probe === 0) { this.pos = 0; this.partial = none; return this.readNew(); }
      }
      return Buffer.concat(chunks);
    } catch (e) {
      log.warn(`Could not read the chat file: ${(e as Error).message}`);
      return none;
    } finally { closeSync(fd); }
  }

  async stop() {
    this.stopping = true;
    this.timer?.clear();
    this.timer = null;
    const p = this.proc;
    if (p) {
      this.proc = null;
      killTree(p);
      await new Promise<void>((res) => {
        if (p.exitCode !== null || p.signalCode !== null) { res(); return; }
        const t = setTimeout(() => { killTree(p, true); res(); }, 3000);
        p.once('exit', () => { clearTimeout(t); res(); });
      });
    }
    this.poll();
    this.emit('state', 'off');
  }
}
