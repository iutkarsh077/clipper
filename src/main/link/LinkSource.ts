import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import type { Clock } from '../core/clock';
import { log } from '../core/log';
import type { SignalStore } from '../signals/SignalStore';
import { checkLive, type LiveCheck } from './resolve';
import { LinkRecorder, hlsInputArgs } from './LinkRecorder';
import { LiveChatReader } from './LiveChatReader';

export type LinkState = 'off' | 'checking' | 'waiting' | 'recording' | 'reconnecting' | 'error';

export interface LinkSourceOptions {
  link: string;
  ytDlpPath: string;
  ffmpegPath: string;
  whisperPath: string;
  whisperModelPath: string;
  workDir: string;
}

export interface LinkSourceHooks {
  /** Is it live, and where is the stream? Defaults to yt-dlp. */
  check?: (ytDlpPath: string, link: string) => Promise<LiveCheck>;
  /** ffmpeg input for a stream address. Tests swap in a generated source. */
  inputArgs?: (hlsUrl: string, audioUrl?: string) => string[];
  /** Read chat with yt-dlp (default true). */
  chat?: boolean;
  pollMs?: number;
  retryMs?: number;
}

/**
 * Link mode: watches a YouTube channel or live link, and while it is live
 * records it on this PC (LinkRecorder) and reads its chat (LiveChatReader).
 *
 * Emits 'live' when a stream starts, 'ended' when it is over, and 'changed'
 * whenever state/detail change.
 */
export class LinkSource extends EventEmitter {
  state: LinkState = 'off';
  detail: string | undefined;
  title: string | undefined;
  videoId: string | undefined;
  readonly recorder: LinkRecorder;
  readonly chat: LiveChatReader;
  private pollTimer: { clear(): void } | null = null;
  private current: Extract<LiveCheck, { live: true }> | null = null;
  private capturing = false;
  private failures = 0;
  private checking = false;
  private recheck = false;

  constructor(store: SignalStore, private clock: Clock, public opts: LinkSourceOptions, private hooks: LinkSourceHooks = {}) {
    super();
    this.recorder = new LinkRecorder(store, clock, this.recorderOpts());
    this.chat = new LiveChatReader(store, clock, { ytDlpPath: opts.ytDlpPath, workDir: join(opts.workDir, 'chat'), latencyMs: 0 });
    this.recorder.on('exit', (code: number, stopping: boolean) => { if (!stopping) void this.onRecorderExit(code); });
    this.recorder.on('state', (s: string) => { if (s === 'recording') { this.failures = 0; this.set('recording', undefined); } });
  }

  private recorderOpts() {
    const o = this.opts;
    return { ffmpegPath: o.ffmpegPath, whisperPath: o.whisperPath, whisperModelPath: o.whisperModelPath, workDir: join(o.workDir, 'video') };
  }

  configure(opts: LinkSourceOptions) {
    const linkChanged = opts.link !== this.opts.link;
    this.opts = opts;
    this.recorder.opts = this.recorderOpts();
    this.chat.opts = { ...this.chat.opts, ytDlpPath: opts.ytDlpPath, workDir: join(opts.workDir, 'chat') };
    if (linkChanged && this.pollTimer && !this.capturing) { this.unwatch(); this.watch(); }
    else if (linkChanged && this.capturing) {
      // Recording the old link's stream: end that session, then check the new link straight away.
      log.info('The YouTube link changed while recording; ending this stream and checking the new link');
      this.recheck = true;
      this.emit('ended');
    }
  }

  private set(state: LinkState, detail: string | undefined) {
    this.state = state;
    this.detail = detail;
    this.emit('changed');
  }

  /** Checks now and then every minute until the link is live. */
  watch() {
    if (this.pollTimer) return;
    if (!this.opts.link.trim()) { this.set('off', 'Paste a YouTube channel or live link on the Setup page.'); return; }
    this.pollTimer = this.clock.setInterval(() => void this.checkOnce(), this.hooks.pollMs ?? 60_000);
    void this.checkOnce();
  }

  unwatch(detail?: string) {
    this.pollTimer?.clear();
    this.pollTimer = null;
    if (!this.capturing) this.set('off', detail);
  }

  async checkOnce(): Promise<LiveCheck | null> {
    if (this.capturing || this.checking) return null;
    this.checking = true;
    if (this.state !== 'waiting') this.set('checking', 'Checking whether the channel is live…');
    try {
      const r = await (this.hooks.check ?? checkLive)(this.opts.ytDlpPath, this.opts.link);
      if (this.capturing || !this.pollTimer) return r;
      if (r.live) {
        this.current = r;
        this.title = r.title;
        this.videoId = r.videoId;
        log.info(`Link is live: ${r.videoId} "${r.title}"`);
        this.emit('live', r);
      } else this.set('waiting', r.reason);
      return r;
    } finally { this.checking = false; }
  }

  /** Start recording the stream found by the last check (called by SessionManager). */
  beginCapture() {
    if (!this.current || this.capturing) return false;
    this.capturing = true;
    this.failures = 0;
    this.recorder.reset();
    this.recorder.start((this.hooks.inputArgs ?? hlsInputArgs)(this.current.hlsUrl, this.current.audioUrl));
    if (this.hooks.chat ?? true) {
      try { this.chat.start(`https://www.youtube.com/watch?v=${this.current.videoId}`); } catch (e) {
        log.warn(`Live chat could not start: ${(e as Error).message}`);
        this.chat.emit('state', 'error', 'Live chat could not start; clips still use video and audio.');
      }
    }
    this.set('reconnecting', 'Starting the recording…');
    return true;
  }

  /** ffmpeg stopped by itself: the stream ended, or the connection dropped. */
  private async onRecorderExit(code: number) {
    if (!this.capturing) return;
    this.failures++;
    this.set('reconnecting', `The recording stopped (code ${code}); checking whether the stream is still live…`);
    for (; this.capturing && this.failures <= 5; this.failures++) {
      let r: LiveCheck;
      try { r = await (this.hooks.check ?? checkLive)(this.opts.ytDlpPath, this.opts.link); } catch (e) { r = { live: false, reason: String(e) }; }
      if (!this.capturing) return;
      if (r.live && r.videoId === this.current?.videoId) {
        this.current = r; // fresh stream address (they expire after a few hours)
        this.recorder.start((this.hooks.inputArgs ?? hlsInputArgs)(r.hlsUrl, r.audioUrl));
        return;
      }
      if (!r.live && /ended|isn't live/.test(r.reason)) break;
      if (r.live) break; // a different stream: end this session, the next check starts a new one
      await new Promise((res) => this.clock.setTimeout(() => res(undefined), this.hooks.retryMs ?? 10_000));
    }
    if (this.capturing) this.emit('ended');
  }

  /** Stop recording and chat; the recording stays until cleanup() so pending clips can finish. */
  async endCapture() {
    if (!this.capturing) return;
    this.capturing = false;
    this.current = null;
    await Promise.all([this.recorder.stop(), this.chat.stop()]);
    if (this.pollTimer) this.set('waiting', 'The stream ended. Waiting for the next one.');
    else this.set('off', undefined);
    if (this.recheck && this.pollTimer) { this.recheck = false; void this.checkOnce(); }
  }

  saveRecent(from: number) { return this.recorder.saveRecent(from); }

  cleanup() { this.recorder.cleanup(); }

  get isCapturing() { return this.capturing; }
}
