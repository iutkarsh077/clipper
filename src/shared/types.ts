// Types shared by the main process and the renderer (via preload IPC).

export type ModelId = 'claude-haiku-5-5' | 'claude-sonnet-5-5' | 'claude-opus-5-5';

export interface ModelInfo {
  id: ModelId;
  label: string;
  /** USD per million input tokens (uncached). */
  inputPerM: number;
  /** USD per million output tokens. */
  outputPerM: number;
  /** USD per million cached input tokens read. */
  cacheReadPerM: number;
  /** Rough cost per streamed hour from the design doc (80 requests of ~8k in / 150 out). */
  estPerHour: number;
}

export interface AppSettings {
  obsHost: string;
  obsPort: number;
  micDevice: string;              // dshow device name, e.g. "Microphone (USB Audio)"
  micInputName: string;           // OBS input name for the mic meter
  desktopInputName: string;       // OBS input name for desktop audio meter
  whisperPath: string;            // path to whisper-cli.exe
  whisperModelPath: string;       // path to ggml-base.en.bin
  ffmpegPath: string;             // "ffmpeg" if on PATH
  ffprobePath: string;
  clipsDir: string;               // %USERPROFILE%\Videos\Clipper
  model: ModelId;
  scoreThreshold: number;         // 0..100, Claude score needed to cut (default 70)
  triggerThreshold: number;       // 0..1, TriggerEngine score (default 0.6)
  streamLatencyMs: number;        // YouTube latency correction for chat (default 10000)
  spendCapUsd: number;            // 0 = no cap
  hotkey: string;                 // Electron accelerator for "clip last 60 s"
  manualClipSeconds: number;      // default 60
  autoClip: boolean;              // run HighlightJudge + auto-cut
  googleClientId: string;         // OAuth desktop client from the user's own Google Cloud project
  recordSignals: boolean;         // write signals to a JSONL file for the replay harness
  mongoUrl: string;               // MongoDB connection string (default mongodb://127.0.0.1:27017/clipper)
  sourceMode: 'obs' | 'link';     // follow OBS, or record a YouTube link on this PC
  youtubeLink: string;            // link mode: channel (https://www.youtube.com/@name) or live video link
  ytDlpPath: string;              // "yt-dlp" if on PATH
  setupVersion: number;           // 2 = link-mode Setup page (OBS hidden)
  makeShorts: boolean;            // also export each clip as a 9:16 YouTube Short with captions
}

export type ObsConnState = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface SettingsCheckItem {
  key: string;
  label: string;
  status: 'ok' | 'fix' | 'unknown';
  detail: string;
  fix?: string;
}

export interface Candidate {
  id: string;
  sessionId: string;
  reason: string;
  windowStart: number;
  windowEnd: number;
  createdAt: number;
  kind: 'trigger' | 'sweep';
}

/** How a 16:9 clip is turned into a 9:16 Short. Boxes and positions are 0..1 of the frame. */
export interface ShortStyle {
  /** crop: cut a 9:16 slice around crop_x. fit: whole frame on a blurred background. stack: facecam on top, gameplay below. */
  layout: 'crop' | 'fit' | 'stack';
  /** Horizontal centre of the action, 0 = left edge, 1 = right edge. */
  crop_x: number;
  /** The streamer's webcam, for the stack layout (all 0 when there is none). */
  facecam: { x: number; y: number; w: number; h: number };
}

/** Text of a Short: what goes in YouTube's title and description boxes. */
export interface ShortText {
  title: string;
  /** One or two sentences and 3 to 5 hashtags. */
  description: string;
}

/** One caption line, in seconds from the start of the clip. */
export interface CaptionLine { s: number; text: string; }

export interface Decision extends ShortStyle {
  description: string;
  is_highlight: boolean;
  score: number;
  start_s: number;
  end_s: number;
  category: 'funny' | 'play' | 'fail' | 'reaction' | 'chat' | 'other';
  title: string;
  reason: string;
}

export interface ClipRow {
  id: string;
  session_id: string;
  candidate_id: string | null;
  start_ts: number;
  end_ts: number;
  path: string;
  thumb_path: string | null;
  title: string;
  category: string | null;
  score: number | null;
  status: 'new' | 'kept' | 'deleted';
  feedback: number | null;
  /** YouTube description with hashtags, written by Claude (null without an API key). */
  description?: string | null;
  /** The 9:16 Short next to the 16:9 clip. */
  short_path?: string | null;
  short_status?: 'making' | 'ready' | 'failed' | 'off' | null;
  /** Why making the Short failed, or which layout it used. */
  short_note?: string | null;
  short_style?: ShortStyle | null;
  /** Speech in the clip (from Whisper), kept so a trimmed or renamed clip gets its captions back. */
  captions?: CaptionLine[] | null;
}

export interface SessionRow {
  id: string;
  started_at: number;
  ended_at: number | null;
  model: string;
  youtube_broadcast_id: string | null;
  cost_usd: number;
}

/** One point of the live signal chart, sent to the UI once per second. */
export interface SignalTick {
  ts: number;
  chatPerMin: number;
  micDb: number;          // peak dB over the last second (-100 when silent)
  micOverBaseline: number;
  triggerScore: number;   // 0..1
}

export interface StatusSnapshot {
  obs: ObsConnState;
  obsError?: string;
  streaming: boolean;
  replayBuffer: boolean;
  sessionId: string | null;
  youtube: 'not-connected' | 'waiting-for-broadcast' | 'live' | 'error';
  youtubeDetail?: string;
  mic: 'off' | 'running' | 'error';
  micDetail?: string;
  judge: 'off' | 'ready' | 'paused';
  judgeDetail?: string;
  sessionCostUsd: number;
  queuedCandidates: number;
  hasApiKey: boolean;
  hasGoogleToken: boolean;
  source: 'obs' | 'link';
  link?: { state: 'off' | 'checking' | 'waiting' | 'recording' | 'reconnecting' | 'error'; detail?: string; title?: string };
  database: 'mongo' | 'memory';  // 'memory' = MongoDB not reachable, list resets on close
  /** Link mode: false after Stop was pressed, until Start. */
  captureOn: boolean;
  /** Clips cut during the current stream (reset when a new stream starts). */
  sessionClips: { auto: number; manual: number };
  databaseDetail?: string;
}

/** One moment the trigger picked, and what became of it (shown on the Live page). */
export interface Moment {
  id: string;
  /** When the trigger fired, clock ms. */
  at: number;
  /** What made the trigger fire, e.g. "chat x3.1, mic +9 dB", or "regular check". */
  trigger: string;
  state: 'waiting' | 'asking' | 'cut' | 'not-cut' | 'skipped' | 'failed';
  /** Claude's score, 0 to 100. */
  score?: number;
  title?: string;
  /** Claude's reason, or why the moment was skipped or failed. */
  note?: string;
  clipSeconds?: number;
}

export interface ClipCreatedEvent {
  clip: ClipRow;
}

export interface ClipperApi {
  getSettings(): Promise<AppSettings>;
  saveSettings(s: Partial<AppSettings>): Promise<AppSettings>;
  setObsPassword(pw: string): Promise<void>;
  setApiKey(key: string): Promise<{ ok: boolean; error?: string }>;
  clearApiKey(): Promise<void>;
  connectYouTube(clientSecret: string): Promise<{ ok: boolean; error?: string }>;
  disconnectYouTube(): Promise<void>;
  connectObs(): Promise<void>;
  checkObsSettings(): Promise<SettingsCheckItem[]>;
  listMicDevices(): Promise<string[]>;
  getStatus(): Promise<StatusSnapshot>;
  clipNow(): Promise<{ ok: boolean; error?: string }>;
  listClips(sessionId?: string): Promise<ClipRow[]>;
  listSessions(): Promise<SessionRow[]>;
  /** Of the auto clips you reviewed (kept or deleted), how many you kept. */
  keepRate(sessionId?: string): Promise<{ auto: number; kept: number; rate: number }>;
  updateClip(id: string, patch: { title?: string; description?: string; status?: ClipRow['status']; feedback?: number | null }): Promise<ClipRow | null>;
  /** Makes the 9:16 Short again, e.g. after a rename (uses the current title). */
  remakeShort(id: string): Promise<{ ok: boolean; error?: string }>;
  trimClip(id: string, startS: number, endS: number): Promise<{ ok: boolean; error?: string; clip?: ClipRow }>;
  revealClip(id: string): Promise<void>;
  models(): Promise<ModelInfo[]>;
  testDatabase(url: string): Promise<{ ok: boolean; error?: string }>;
  checkLink(link: string): Promise<{ live: boolean; title?: string; reason?: string }>;
  /** Tests a MongoDB connection string, then saves it encrypted and switches to it. */
  saveDatabase(url: string): Promise<{ ok: boolean; error?: string }>;
  databaseInfo(): Promise<{ saved: boolean; shown: string }>;
  checkTools(): Promise<{ ffmpegPath: boolean; ffprobePath: boolean; ytDlpPath: boolean; whisperPath: boolean; whisperModelPath: boolean }>;
  /** Link mode: Stop ends the recording and stops checking the link; Start checks it again. */
  setCapture(on: boolean): Promise<void>;
  listMoments(): Promise<Moment[]>;
  /** The graph's last 5 minutes, kept while the Live page is closed. */
  recentSignals(): Promise<SignalTick[]>;
  on(channel: 'status', cb: (s: StatusSnapshot) => void): () => void;
  on(channel: 'moments', cb: (m: Moment[]) => void): () => void;
  on(channel: 'signal', cb: (t: SignalTick) => void): () => void;
  on(channel: 'clip:created', cb: (e: ClipCreatedEvent) => void): () => void;
  on(channel: 'clip:updated', cb: (e: ClipCreatedEvent) => void): () => void;
  on(channel: 'banner', cb: (msg: { level: 'info' | 'warn' | 'error'; text: string }) => void): () => void;
}
