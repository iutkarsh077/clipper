import { EventEmitter } from 'node:events';
import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import type { AppSettings, Candidate, CaptionLine, ClipRow, Moment, ShortStyle, ShortText, SignalTick, StatusSnapshot } from '@shared/types';
import { CLIP_MAX_S, CLIP_MIN_S } from '../clips/ClipCutter';
import { makeShort, shortPathFor } from '../clips/ShortMaker';
import { DEFAULT_STYLE } from '../ai/HighlightJudge';
import type { Clock } from '../core/clock';
import { newId } from '../core/ids';
import { log } from '../core/log';
import type { ObsClient } from '../obs/ObsClient';
import type { FrameSampler } from '../obs/FrameSampler';
import type { LevelMeter } from '../obs/LevelMeter';
import type { MicTranscriber } from '../capture/MicTranscriber';
import type { YouTubeChatClient } from '../chat/YouTubeChatClient';
import type { SignalStore } from '../signals/SignalStore';
import type { TriggerEngine } from '../signals/TriggerEngine';
import type { HighlightJudge, JudgeError } from '../ai/HighlightJudge';
import type { ClipCutter } from '../clips/ClipCutter';
import type { ClipPatch, Store } from '../db/Store';
import type { LinkSource } from '../link/LinkSource';

export interface SessionDeps {
  obs: ObsClient;
  clock: Clock;
  store: SignalStore;
  trigger: TriggerEngine;
  frames: FrameSampler;
  levels: LevelMeter;
  mic: MicTranscriber;
  cutter: ClipCutter;
  db: Store;
  settings: () => AppSettings;
  /** Returns a chat client when YouTube is connected, else null. */
  chat: () => YouTubeChatClient | null;
  /** Returns a judge when an API key is saved, else null. */
  judge: () => HighlightJudge | null;
  /** Link mode: records a YouTube link on this PC instead of using OBS. */
  link?: LinkSource | null;
}

/**
 * Starts and stops everything when OBS starts and stops streaming (design §2
 * steps 1, 2, 11), routes candidates to the judge and highlights to the cutter.
 *
 * Emits 'status' (StatusSnapshot), 'banner' ({level,text}), 'clip' (ClipRow),
 * 'clip:updated' (ClipRow, e.g. when its Short is ready).
 */
export class SessionManager extends EventEmitter {
  sessionId: string | null = null;
  private streaming = false;
  private replayActive = false;
  private weStartedReplay = false;
  private sessionCost = 0;
  private judgePaused: { reason: string; until: number | null } | null = null;
  private judging: Promise<void> = Promise.resolve();
  private judgeQueue = 0;
  private recorder: WriteStream | null = null;
  private unsubRecorder: (() => void) | null = null;
  private status: Partial<StatusSnapshot> = { youtube: 'not-connected', mic: 'off' };
  /** Which source the current session uses. */
  private sessionMode: 'obs' | 'link' = 'obs';
  /**
   * Link mode: how far behind real time the trigger scores. Chat is fetched
   * every few seconds, so give it time to arrive.
   */
  linkLagMs = 8_000;
  /** The last moments the trigger picked, newest first (the Live page shows them). */
  moments: Moment[] = [];
  /** Link mode: false after Stop, until Start. */
  private captureOn = true;
  /** The graph's last 5 minutes (one tick a second), so the Live page can redraw it when reopened. */
  recentTicks: SignalTick[] = [];
  /** Clips cut during the current stream. */
  private clipCount = { auto: 0, manual: 0 };
  /** Shorts are made one at a time, after the clip is cut. */
  private shorting: Promise<void> = Promise.resolve();
  /** How long to give Whisper to transcribe the end of a clip before its captions are read. */
  shortWaitMs = 6_000;

  constructor(private d: SessionDeps) {
    super();
    d.obs.on('StreamStateChanged', (e: { outputActive: boolean; outputState: string }) => {
      if (this.mode() !== 'obs') return;
      if (e.outputActive && !this.streaming) void this.startSession();
      else if (!e.outputActive && this.streaming && e.outputState !== 'OBS_WEBSOCKET_OUTPUT_RECONNECTING') void this.stopSession();
    });
    d.obs.on('ReplayBufferStateChanged', (e: { outputActive: boolean }) => { this.replayActive = e.outputActive; this.pushStatus(); });
    d.obs.on('state', (s: string) => {
      if (s === 'connected') void this.onObsConnected();
      this.pushStatus();
    });
    d.trigger.on('queued', (c: Candidate) => this.moment(c.id, { at: c.createdAt, trigger: c.kind === 'sweep' ? 'regular check' : c.reason, state: 'waiting', note: 'Waiting for the seconds after it before asking Claude.' }));
    d.trigger.on('candidate', (c: Candidate) => this.enqueueJudge(c));
    d.cutter.on('clip', (row: ClipRow) => {
      if (this.sessionId && row.session_id === this.sessionId) {
        if (row.candidate_id) this.clipCount.auto++; else this.clipCount.manual++;
        this.pushStatus();
      }
      this.emit('clip', row);
    });
    d.trigger.on('tick', (t: SignalTick) => {
      this.recentTicks.push(t);
      if (this.recentTicks.length > 300) this.recentTicks.splice(0, this.recentTicks.length - 300);
    });
    d.mic.on('state', (s: 'running' | 'error' | 'off', detail?: string) => { this.status.mic = s; this.status.micDetail = detail; this.pushStatus(); });
    const link = d.link;
    if (link) {
      link.on('live', () => {
        if (this.mode() === 'link' && !this.streaming && this.captureOn) {
          this.startSession().catch((e) => this.banner('error', `Could not start the session: ${(e as Error).message}`));
        }
      });
      link.on('ended', () => { if (this.streaming && this.sessionMode === 'link') void this.stopSession(); });
      link.on('changed', () => this.pushStatus());
      link.chat.on('state', (st: 'live' | 'error' | 'off', detail?: string) => {
        if (this.sessionMode !== 'link') return;
        this.status.youtube = st === 'live' ? 'live' : st === 'error' ? 'error' : 'waiting-for-broadcast';
        this.status.youtubeDetail = detail;
        this.pushStatus();
      });
    }
  }

  private mode(): 'obs' | 'link' { return this.d.settings().sourceMode === 'link' && this.d.link ? 'link' : 'obs'; }

  /**
   * Call after settings change: starts watching the YouTube link in link
   * mode, or stops that and goes back to following OBS.
   */
  async applyMode() {
    const link = this.d.link;
    if (!link) return;
    if (this.mode() === 'link') {
      if (this.streaming && this.sessionMode === 'obs') await this.stopSession();
      if (this.captureOn) link.watch();
    } else {
      link.unwatch();
      if (this.streaming && this.sessionMode === 'link') await this.stopSession();
      if (this.d.obs.getState() === 'connected') await this.onObsConnected();
    }
    this.pushStatus();
  }

  /**
   * Link mode's Start/Stop button. Stop ends the recording (clips already
   * asked for still finish) and stops checking the link; Start checks the
   * link again and records as soon as it is live.
   */
  async setCapture(on: boolean) {
    const link = this.d.link;
    this.captureOn = on;
    if (!link || this.mode() !== 'link') { this.pushStatus(); return; }
    if (on) {
      link.watch();
    } else {
      link.unwatch();
      if (this.streaming && this.sessionMode === 'link') await this.stopSession();
      link.unwatch('Stopped. Press Start to record again.');
    }
    this.pushStatus();
  }

  /** Adds or updates one moment on the Live page. */
  private moment(id: string, patch: Partial<Moment>) {
    const i = this.moments.findIndex((m) => m.id === id);
    if (i >= 0) this.moments[i] = { ...this.moments[i], ...patch };
    else this.moments.unshift({ id, at: this.d.clock.now(), trigger: '', state: 'waiting', ...patch });
    if (this.moments.length > 30) this.moments.length = 30;
    this.emit('moments', this.moments);
  }

  /** Called on every (re)connect: pick up a stream that is already live. */
  private async onObsConnected() {
    if (this.mode() !== 'obs') return;
    try {
      const rb = await this.d.obs.call('GetReplayBufferStatus');
      this.replayActive = rb.outputActive;
    } catch { this.replayActive = false; }
    try {
      const st = await this.d.obs.call('GetStreamStatus');
      if (st.outputActive && !this.streaming) await this.startSession();
    } catch (e) { log.warn(`GetStreamStatus failed: ${e}`); }
    this.pushStatus();
  }

  /** The session that is still wrapping up, if any; a new one waits for it. */
  private stopping: Promise<void> | null = null;

  async startSession() {
    if (this.stopping) await this.stopping;
    if (this.streaming) return;
    if (this.mode() === 'link') return this.startLinkSession();
    this.streaming = true;
    this.sessionMode = 'obs';
    const s = this.d.settings();
    const now = this.d.clock.now();
    // 1. Replay Buffer must be running.
    try {
      const rb = await this.d.obs.call('GetReplayBufferStatus');
      if (!rb.outputActive) {
        await this.d.obs.call('StartReplayBuffer');
        this.weStartedReplay = true;
        this.replayActive = true;
      } else this.replayActive = true;
    } catch (e) {
      this.banner('error', `Could not start OBS's Replay Buffer (${(e as Error).message}). Turn it on in Settings > Output > Replay Buffer.`);
    }
    // 2-3. Session row.
    this.sessionId = newId();
    this.sessionCost = 0;
    this.clipCount = { auto: 0, manual: 0 };
    this.recentTicks = [];
    this.judgePaused = null;
    await this.save(this.d.db.insertSession({ id: this.sessionId, started_at: now, model: s.model }));
    log.info(`Session ${this.sessionId} started (model ${s.model})`);
    // 4. Components.
    this.d.store.clear();
    if (s.recordSignals) this.startRecorder(s);
    this.d.levels.inputs = { mic: s.micInputName, desktop: s.desktopInputName };
    this.d.levels.start();
    await this.d.frames.start();
    this.d.mic.start();
    const chat = this.d.chat();
    if (chat) {
      chat.removeAllListeners('state');
      chat.removeAllListeners('broadcast');
      chat.on('state', (st: StatusSnapshot['youtube'], detail?: string) => { this.status.youtube = st; this.status.youtubeDetail = detail; this.pushStatus(); });
      chat.on('broadcast', (id: string) => { if (this.sessionId) void this.save(this.d.db.setBroadcastId(this.sessionId, id)); });
      chat.opts.streamLatencyMs = s.streamLatencyMs;
      chat.start();
    } else this.status.youtube = 'not-connected';
    // Chat about a moment arrives about latency + 2 s later; score that far behind so chat and mic line up.
    this.d.trigger.opts = { threshold: s.triggerThreshold, sweeps: s.autoClip && !!this.d.judge(), lagMs: chat ? s.streamLatencyMs + 2000 : 0 };
    this.d.trigger.start(this.sessionId);
    this.pushStatus();
  }

  /** Link mode: the channel went live, so record it here and run the same pipeline. */
  private async startLinkSession() {
    const link = this.d.link!;
    this.streaming = true;
    this.sessionMode = 'link';
    const s = this.d.settings();
    const now = this.d.clock.now();
    this.sessionId = newId();
    this.sessionCost = 0;
    this.clipCount = { auto: 0, manual: 0 };
    this.recentTicks = [];
    this.judgePaused = null;
    await this.save(this.d.db.insertSession({ id: this.sessionId, started_at: now, model: s.model }));
    if (link.videoId) void this.save(this.d.db.setBroadcastId(this.sessionId, link.videoId));
    log.info(`Session ${this.sessionId} started from link (${link.videoId}, model ${s.model})`);
    this.d.store.clear();
    if (s.recordSignals) this.startRecorder(s);
    this.d.cutter.setSaver((from) => link.saveRecent(from));
    this.status.youtube = 'waiting-for-broadcast';
    // Scoring first, so a problem starting the recording or chat can't leave it off.
    // Chat reaches us several seconds late (more on busy streams), so the scoring follows how late it really is.
    this.d.trigger.opts = { threshold: s.triggerThreshold, sweeps: s.autoClip && !!this.d.judge(), lagMs: this.linkLagMs, lagTarget: () => Math.max(this.linkLagMs, link.chat.lagHint() ?? 0) };
    this.d.trigger.start(this.sessionId);
    try { link.beginCapture(); } catch (e) { this.banner('error', `Could not start recording the stream: ${(e as Error).message}`); }
    this.pushStatus();
  }

  async stopSession() {
    if (!this.streaming) return this.stopping ?? undefined;
    const done: Promise<void> = (this.sessionMode === 'link' ? this.stopLinkSession() : this.stopObsSession())
      .finally(() => { if (this.stopping === done) this.stopping = null; });
    this.stopping = done;
    return done;
  }

  private async stopObsSession() {
    this.streaming = false;
    const leftovers = this.d.trigger.stop();
    for (const c of leftovers) this.enqueueJudge(c);
    this.d.frames.stop();
    this.d.levels.stop();
    this.d.chat()?.stop();
    await this.d.mic.stop();
    await this.judging;
    while (this.d.cutter.pending()) await new Promise((r) => setTimeout(r, 200));
    await this.shorting;
    if (this.weStartedReplay) {
      await this.d.obs.call('StopReplayBuffer').catch(() => undefined);
      this.weStartedReplay = false;
    }
    if (this.sessionId) await this.save(this.d.db.endSession(this.sessionId, this.d.clock.now()));
    log.info(`Session ${this.sessionId} ended; cost $${this.sessionCost.toFixed(4)}`);
    this.stopRecorder();
    this.sessionId = null;
    this.status.youtube = this.d.chat() ? 'waiting-for-broadcast' : 'not-connected';
    this.pushStatus();
  }

  private async stopLinkSession() {
    const link = this.d.link!;
    this.streaming = false;
    const leftovers = this.d.trigger.stop();
    for (const c of leftovers) this.enqueueJudge(c);
    await link.endCapture();
    await this.judging;
    while (this.d.cutter.pending()) await new Promise((r) => setTimeout(r, 200));
    await this.shorting;
    this.d.cutter.setSaver(null);
    link.cleanup();
    if (this.sessionId) await this.save(this.d.db.endSession(this.sessionId, this.d.clock.now()));
    log.info(`Session ${this.sessionId} ended; cost $${this.sessionCost.toFixed(4)}`);
    this.stopRecorder();
    this.sessionId = null;
    this.sessionMode = 'obs';
    this.status.youtube = 'not-connected';
    this.pushStatus();
  }

  // --- manual clip (hotkey) -------------------------------------------------

  /** "Clip last 60 s" (M1). Works with or without a live session. */
  async clipNow(): Promise<ClipRow> {
    const s = this.d.settings();
    const now = this.d.clock.now();
    if (this.mode() === 'link' && !this.d.link?.isCapturing) throw new Error("Nothing is being recorded: the YouTube link isn't live right now.");
    const sessionId = this.sessionId ?? await this.manualSessionId(now);
    const secs = Math.min(CLIP_MAX_S, Math.max(CLIP_MIN_S, s.manualClipSeconds || CLIP_MAX_S));
    const row = await this.d.cutter.cut({
      sessionId, candidateId: null,
      clipStart: now - secs * 1000, clipEnd: now,
      title: 'Manual clip', category: 'manual', score: null,
    });
    this.record({ type: 'manual-clip', ts: now });
    this.queueShort(row, null, null);
    return row;
  }

  /** Mark a moment for the replay harness (no clip). */
  markMoment() {
    const ts = this.d.clock.now();
    this.record({ type: 'mark', ts });
    return ts;
  }

  private manualIds = new Set<string>();
  private async manualSessionId(now: number): Promise<string> {
    const d = new Date(now);
    const id = `manual-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    if (!this.manualIds.has(id)) {
      this.manualIds.add(id); // set first so two quick hotkey presses don't both insert
      await this.save((async () => { if (!(await this.d.db.getSession(id))) await this.d.db.insertSession({ id, started_at: now, model: 'manual' }); })());
    }
    return id;
  }

  // --- judging --------------------------------------------------------------

  private enqueueJudge(c: Candidate) {
    this.judgeQueue++;
    this.pushStatus();
    this.judging = this.judging.then(() => this.judgeOne(c)).catch((e) => log.error(`Judge failed: ${e}`)).finally(() => { this.judgeQueue--; this.pushStatus(); });
  }

  private async judgeOne(c: Candidate) {
    const s = this.d.settings();
    this.record({ type: 'candidate', ts: c.createdAt, data: c });
    await this.save(this.d.db.insertCandidate({ id: c.id, session_id: c.sessionId, window_start: c.windowStart, window_end: c.windowEnd, reason: c.reason, decision_json: null, input_tokens: null, output_tokens: null, cost_usd: null, created_at: c.createdAt }));
    if (!this.moments.some((m) => m.id === c.id)) this.moment(c.id, { at: c.createdAt, trigger: c.kind === 'sweep' ? 'regular check' : c.reason });
    const judge = this.d.judge();
    if (!s.autoClip) { this.moment(c.id, { state: 'skipped', note: 'Auto-clip is off in Setup, so Claude was not asked.' }); return; }
    if (!judge) { this.moment(c.id, { state: 'skipped', note: 'No Claude API key saved in Setup, so Claude was not asked.' }); return; }
    if (this.judgePaused) {
      if (this.judgePaused.until && this.d.clock.now() >= this.judgePaused.until) this.judgePaused = null;
      else { this.moment(c.id, { state: 'skipped', note: `Claude is paused: ${this.judgePaused.reason}` }); return; }
    }
    if (s.spendCapUsd > 0 && this.sessionCost >= s.spendCapUsd) {
      this.pauseJudge(`Spend cap of $${s.spendCapUsd.toFixed(2)} reached for this stream. Manual clips still work.`, null);
      this.moment(c.id, { state: 'skipped', note: `The $${s.spendCapUsd.toFixed(2)} spend limit for this stream was reached.` });
      return;
    }
    this.moment(c.id, { state: 'asking', note: 'Asking Claude…' });
    let res;
    try {
      res = await judge.judge(c, s.model);
    } catch (e) {
      const err = e as JudgeError;
      this.moment(c.id, { state: 'failed', note: err.message });
      // Rate limits and outages clear on their own; a bad key or empty balance needs you.
      // Any other error (e.g. a request Claude rejects) skips just this window.
      if (err.kind === 'rate') this.pauseJudge(err.message, this.d.clock.now() + 60_000);
      else if (err.kind === 'temporary') this.pauseJudge(err.message, this.d.clock.now() + 30_000);
      else if (err.kind === 'auth' || err.kind === 'credit') this.pauseJudge(err.message, null);
      else this.banner('warn', `Skipped one moment: ${err.message}`);
      return;
    }
    this.d.trigger.markJudged(c.windowEnd);
    this.sessionCost += res.costUsd;
    await this.save(this.d.db.updateCandidateDecision(c.id, JSON.stringify(res.decision), res.usage.input_tokens + (res.usage.cache_read_input_tokens ?? 0) + (res.usage.cache_creation_input_tokens ?? 0), res.usage.output_tokens, res.costUsd));
    await this.save(this.d.db.addSessionCost(c.sessionId, res.costUsd));
    this.record({ type: 'decision', ts: this.d.clock.now(), data: { candidateId: c.id, ...res.decision, costUsd: res.costUsd } });
    this.pushStatus();
    const dec = res.decision;
    log.info(`Claude scored ${dec.score} (needs ${s.scoreThreshold}): ${dec.reason}`);
    // Your "Claude score needed" setting decides; Claude's own yes/no doesn't block a cut.
    if (dec.score >= s.scoreThreshold) {
      this.moment(c.id, { state: 'asking', score: dec.score, title: dec.title, note: `Cutting: ${dec.reason}` });
      try {
        const row = await this.d.cutter.cut({
          sessionId: c.sessionId, candidateId: c.id,
          clipStart: c.windowStart + dec.start_s * 1000, clipEnd: c.windowStart + dec.end_s * 1000,
          title: dec.title || 'Highlight', category: dec.category, score: dec.score,
        });
        this.moment(c.id, { state: 'cut', note: dec.reason, clipSeconds: Math.round((row.end_ts - row.start_ts) / 1000) });
        // The same answer already holds the Short's text and layout, so the Short costs nothing more.
        this.queueShort(row, { title: dec.title || 'Highlight', description: dec.description }, { layout: dec.layout, crop_x: dec.crop_x, facecam: dec.facecam });
      } catch (e) {
        this.moment(c.id, { state: 'failed', note: `Could not cut it: ${(e as Error).message}` });
        this.banner('warn', `A highlight was found but could not be cut: ${(e as Error).message}`);
      }
    } else {
      this.moment(c.id, { state: 'not-cut', score: dec.score, title: dec.title, note: `${dec.reason} (score ${dec.score}, you need ${s.scoreThreshold})` });
    }
  }

  // --- 9:16 Shorts -------------------------------------------------------------

  private queueShort(row: ClipRow, text: ShortText | null, style: ShortStyle | null) {
    this.shorting = this.shorting.then(() => this.shortOne(row, text, style)).catch((e) => log.error(`Short failed: ${e}`));
  }

  /**
   * Makes the 9:16 Short for a freshly cut clip. Auto clips bring Claude's
   * title, description and layout from the judge; manual clips ask Claude
   * for them here (one small request), or get the whole-frame layout when
   * Claude can't be asked.
   */
  private async shortOne(row: ClipRow, text: ShortText | null, style: ShortStyle | null) {
    const s = this.d.settings();
    if (!s.makeShorts) {
      if (text) await this.patchClip(row, { title: text.title, description: text.description || null, short_status: 'off' });
      return;
    }
    let cur = await this.patchClip(row, { short_status: 'making', short_note: null });
    // Speech at the end of the clip is still being transcribed; give Whisper a moment.
    const wait = Math.min(this.shortWaitMs, Math.max(0, row.end_ts + this.shortWaitMs - this.d.clock.now()));
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    if (!text) ({ text, style } = await this.describeManual(row));
    const captions: CaptionLine[] = this.d.store.transcriptBetween(row.start_ts - 3000, row.end_ts)
      .map((l) => ({ s: Math.round((l.ts - row.start_ts) / 10) / 100, text: l.text }));
    const st = style ?? DEFAULT_STYLE;
    const title = text?.title || cur.title;
    cur = await this.patchClip(cur, { title, description: text?.description || null, short_style: st, captions });
    try {
      const fresh = (await this.d.db.getClip(row.id).catch(() => undefined)) ?? cur;
      if (fresh.status === 'deleted') return;
      const r = await makeShort({ ffmpegPath: s.ffmpegPath, ffprobePath: s.ffprobePath }, fresh.path, shortPathFor(fresh.path), st, title, captions);
      log.info(`Short ready: ${r.path} (${r.note})`);
      await this.patchClip(cur, { short_path: r.path, short_status: 'ready', short_note: r.note });
    } catch (e) {
      await this.patchClip(cur, { short_status: 'failed', short_note: (e as Error).message });
      this.banner('warn', `Could not make the Short for "${title}": ${(e as Error).message}`);
    }
  }

  /** Claude's title, description and layout for a manual clip, when it can be asked. */
  private async describeManual(row: ClipRow): Promise<{ text: ShortText | null; style: ShortStyle | null }> {
    const s = this.d.settings();
    const judge = this.d.judge();
    const none = { text: null, style: null };
    if (!judge) return none;
    if (this.judgePaused && !(this.judgePaused.until && this.d.clock.now() >= this.judgePaused.until)) return none;
    if (s.spendCapUsd > 0 && row.session_id === this.sessionId && this.sessionCost >= s.spendCapUsd) return none;
    try {
      const r = await judge.describe(row.start_ts, row.end_ts, s.model);
      if (!r) return none;
      if (row.session_id === this.sessionId) { this.sessionCost += r.costUsd; this.pushStatus(); }
      await this.save(this.d.db.addSessionCost(row.session_id, r.costUsd));
      log.info(`Claude described a manual clip for $${r.costUsd.toFixed(5)}: ${r.text.title}`);
      return { text: r.text.title ? r.text : null, style: r.style };
    } catch (e) {
      log.warn(`Could not ask Claude to describe the manual clip: ${(e as Error).message}`);
      return none;
    }
  }

  /**
   * Makes a clip's Short again from its saved layout and captions, with its
   * current title (after a rename or a trim). Writes a new file so a Short
   * that is open in the player doesn't block it.
   */
  remakeShort(id: string): Promise<{ ok: boolean; error?: string }> {
    const job = this.shorting.then(async () => {
      const row = await this.d.db.getClip(id);
      if (!row || row.status === 'deleted') return { ok: false, error: 'Clip not found' };
      const s = this.d.settings();
      const cur = await this.patchClip(row, { short_status: 'making', short_note: null });
      try {
        const r = await makeShort({ ffmpegPath: s.ffmpegPath, ffprobePath: s.ffprobePath }, row.path, shortPathFor(row.path, this.d.clock.now()), row.short_style ?? DEFAULT_STYLE, row.title, row.captions ?? []);
        if (row.short_path && row.short_path !== r.path) { try { rmSync(row.short_path, { force: true }); } catch { /* still open; harmless */ } }
        await this.patchClip(cur, { short_path: r.path, short_status: 'ready', short_note: r.note });
        return { ok: true };
      } catch (e) {
        await this.patchClip(cur, { short_status: 'failed', short_note: (e as Error).message });
        return { ok: false, error: (e as Error).message };
      }
    });
    this.shorting = job.then(() => undefined, () => undefined);
    return job;
  }

  /** Saves a change to a clip and tells the Clips page. */
  private async patchClip(row: ClipRow, patch: ClipPatch): Promise<ClipRow> {
    let next: ClipRow = { ...row, ...patch };
    try { next = (await this.d.db.updateClip(row.id, patch)) ?? next; } catch (e) { await this.save(Promise.reject(e)); }
    this.emit('clip:updated', next);
    return next;
  }

  /** Database writes never stop clipping: a failure is logged and shown once. */
  private dbWarned = false;
  private async save(p: Promise<unknown>) {
    try { await p; } catch (e) {
      log.error(`Database write failed: ${e}`);
      if (!this.dbWarned) { this.dbWarned = true; this.banner('warn', `Could not save to the database (${(e as Error).message}). Clips are still saved as files in your clips folder.`); }
    }
  }

  private pauseJudge(reason: string, until: number | null) {
    this.judgePaused = { reason, until };
    this.banner('warn', reason);
    this.pushStatus();
  }

  /** Switch to another database (e.g. after a new MongoDB connection string is saved). */
  setStore(store: Store) { this.d.db = store; }

  resumeJudge() { this.judgePaused = null; this.pushStatus(); }

  // --- signal recording (for the replay harness) ------------------------------

  private startRecorder(s: AppSettings) {
    const dir = join(s.clipsDir, this.sessionId!);
    mkdirSync(dir, { recursive: true });
    this.recorder = createWriteStream(join(dir, 'signals.jsonl'), { flags: 'a' });
    this.record({ type: 'session', ts: this.d.clock.now(), data: { sessionId: this.sessionId, streamLatencyMs: s.streamLatencyMs } });
    this.unsubRecorder = this.d.store.subscribe((e) => {
      if (e.type === 'frame') this.record({ type: 'frame', ts: e.data.ts }); // timestamps only; JPEGs are too big to keep
      else this.record({ type: e.type, ts: e.data.ts, data: e.data });
    });
  }

  private stopRecorder() {
    this.unsubRecorder?.();
    this.unsubRecorder = null;
    this.recorder?.end();
    this.recorder = null;
  }

  private record(obj: { type: string; ts: number; data?: unknown }) {
    this.recorder?.write(JSON.stringify(obj) + '\n');
  }

  // --- status ----------------------------------------------------------------

  private banner(level: 'info' | 'warn' | 'error', text: string) {
    log[level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info'](text);
    this.emit('banner', { level, text });
  }

  snapshot(extra: { hasApiKey: boolean; hasGoogleToken: boolean; database?: 'mongo' | 'memory'; databaseDetail?: string }): StatusSnapshot {
    const s = this.d.settings();
    const judgeOn = s.autoClip && extra.hasApiKey;
    return {
      obs: this.d.obs.getState(),
      obsError: this.d.obs.lastError,
      streaming: this.streaming,
      replayBuffer: this.replayActive,
      sessionId: this.sessionId,
      youtube: this.status.youtube ?? 'not-connected',
      youtubeDetail: this.status.youtubeDetail,
      mic: this.status.mic ?? 'off',
      micDetail: this.status.micDetail,
      judge: !judgeOn ? 'off' : this.judgePaused ? 'paused' : 'ready',
      judgeDetail: !extra.hasApiKey ? 'Add a Claude API key on the Setup page to auto-clip.' : this.judgePaused?.reason,
      sessionCostUsd: Math.round(this.sessionCost * 10000) / 10000,
      queuedCandidates: this.d.trigger.queue.size + this.judgeQueue,
      hasApiKey: extra.hasApiKey,
      hasGoogleToken: extra.hasGoogleToken,
      source: this.mode(),
      link: this.d.link && this.mode() === 'link'
        ? { state: this.d.link.state, detail: this.d.link.detail, title: this.d.link.isCapturing ? this.d.link.title : undefined }
        : undefined,
      database: extra.database ?? 'memory',
      databaseDetail: extra.databaseDetail,
      captureOn: this.captureOn,
      sessionClips: { ...this.clipCount },
    };
  }

  private pushStatus() { this.emit('status-changed'); }
}
