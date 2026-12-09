import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { closeSync, existsSync, mkdirSync, openSync, readSync, rmSync, statSync } from 'node:fs';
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
  private partial = '';
  private file = '';
  private stopping = false;
  private seen = 0;
  private runNo = 0;

  constructor(private store: SignalStore, private clock: Clock, public opts: LiveChatReaderOptions) { super(); }

  get messagesSeen() { return this.seen; }

  start(videoUrl: string) {
    if (this.proc) { killTree(this.proc, true); this.proc = null; } // an old reader that never closed
    // A new folder each time: on Windows a file another process still holds can't be deleted,
    // and that used to stop the whole session from starting.
    try { rmSync(this.opts.workDir, { recursive: true, force: true }); } catch { /* still open somewhere; the new folder avoids it */ }
    const runDir = join(this.opts.workDir, `run${++this.runNo}-${Date.now()}`);
    mkdirSync(runDir, { recursive: true });
    this.file = join(runDir, 'chat.live_chat.json');
    this.pos = 0;
    this.partial = '';
    this.stopping = false;
    const args = [...jsRuntimeArgs(this.opts.ytDlpPath), '--no-warnings', '--ignore-no-formats-error', '--skip-download', '--write-subs', '--sub-langs', 'live_chat', '--no-part', '--no-playlist', '-o', join(runDir, 'chat'), videoUrl];
    const p = spawn(this.opts.ytDlpPath, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    this.proc = p;
    let tail = '';
    p.stderr!.on('data', (d: Buffer) => { tail = (tail + d.toString()).slice(-2000); });
    p.on('error', (e) => { this.proc = null; this.emit('state', 'error', `Could not start yt-dlp for chat: ${e.message}`); });
    // 'exit', not 'close': a leftover child can keep the pipes open long after yt-dlp itself ends.
    p.on('exit', (code) => {
      if (this.proc !== p) return;
      this.proc = null;
      this.poll();
      if (!this.stopping) {
        if (code !== 0) log.warn(`Chat reader exited (${code}): ${tail.trim().split(/\r?\n/).slice(-2).join(' | ')}`);
        this.emit('state', code === 0 ? 'off' : 'error', code === 0 ? 'Chat ended.' : 'Live chat stopped; clips still use video and audio.');
      }
    });
    this.timer?.clear();
    this.timer = this.clock.setInterval(() => this.poll(), 1000);
    this.emit('state', 'live');
  }

  /** Reads lines added since the last poll; exposed for tests. */
  poll() {
    if (!this.file || !existsSync(this.file)) return;
    let size: number;
    try { size = statSync(this.file).size; } catch { return; }
    if (size < this.pos) { this.pos = 0; this.partial = ''; } // file was restarted
    if (size === this.pos) return;
    const fd = openSync(this.file, 'r');
    try {
      const buf = Buffer.alloc(size - this.pos);
      readSync(fd, buf, 0, buf.length, this.pos);
      this.pos = size;
      const text = this.partial + buf.toString('utf8');
      const lines = text.split('\n');
      this.partial = lines.pop() ?? '';
      for (const line of lines) {
        for (const m of parseLiveChatLine(line)) {
          this.seen++;
          this.store.pushChat({ ...m, ts: m.ts - this.opts.latencyMs });
        }
      }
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
