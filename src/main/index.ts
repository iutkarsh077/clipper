import { app, BrowserWindow, globalShortcut, ipcMain, net, protocol, safeStorage, shell, Notification } from 'electron';
import { autoUpdater } from 'electron-updater';
import { join, resolve, sep } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { existsSync, rmSync } from 'node:fs';
import type { AppSettings, ClipRow } from '@shared/types';
import { MODELS } from '@shared/models';
import { systemClock } from './core/clock';
import { log } from './core/log';
import { ObsClient } from './obs/ObsClient';
import { checkObsSettings } from './obs/SettingsCheck';
import { FrameSampler } from './obs/FrameSampler';
import { LevelMeter } from './obs/LevelMeter';
import { MicTranscriber, listMicDevices } from './capture/MicTranscriber';
import { YouTubeChatClient } from './chat/YouTubeChatClient';
import { GoogleTokenSource, runLoopbackOAuth } from './chat/GoogleAuth';
import { SignalStore } from './signals/SignalStore';
import { TriggerEngine } from './signals/TriggerEngine';
import { HighlightJudge } from './ai/HighlightJudge';
import { ClipCutter, trimClip } from './clips/ClipCutter';
import { SessionManager } from './session/SessionManager';
import { LinkSource, type LinkSourceOptions } from './link/LinkSource';
import { checkLive } from './link/resolve';
import { defaultDetectEnv, detectTools, toolReport } from './settings/detectTools';
import { connectMongo, memoryStore, redactMongoUrl, type Store } from './db/Store';
import { SettingsStore, defaultSettings } from './settings/Settings';
import { Secrets } from './settings/Secrets';

app.setName('Clipper');
protocol.registerSchemesAsPrivileged([{ scheme: 'clip', privileges: { stream: true, supportFetchAPI: true, standard: true, secure: true } }]);

if (!app.requestSingleInstanceLock()) app.quit();

let win: BrowserWindow | null = null;

app.whenReady().then(async () => {
  const userData = app.getPath('userData'); // %APPDATA%\Clipper
  const settings = new SettingsStore(join(userData, 'settings.json'), defaultSettings(homedir(), tmpdir()));
  const secrets = new Secrets(join(userData, 'secrets.json'), safeStorage);
  const clock = systemClock;
  // Fill in tool paths that aren't set yet from the usual places (C:\tools\…).
  const toolEnv = () => defaultDetectEnv([join(app.getPath('exe'), '..')]);
  const found = detectTools(settings.get(), toolEnv());
  if (Object.keys(found).length) { settings.update(found); log.info(`Found tools: ${Object.values(found).join(', ')}`); }
  const s0 = settings.get();
  // A connection string with a password (MongoDB Atlas) is kept encrypted with the other keys.
  const mongoUrl = () => secrets.get('mongoUrl') ?? settings.get().mongoUrl;
  // Clip files live in the clips folder on this PC; MongoDB keeps the list,
  // titles and review state. If MongoDB isn't running, keep going in memory.
  let db: Store;
  let dbProblem: string | undefined;
  try {
    db = await connectMongo(mongoUrl());
    log.info(`Connected to MongoDB at ${redactMongoUrl(mongoUrl())}`);
  } catch (e) {
    dbProblem = `Could not reach MongoDB at ${redactMongoUrl(mongoUrl())} (${(e as Error).message}). Clips are still saved to your clips folder, but this list resets when Clipper closes. Check the connection string on the Setup page.`;
    log.error(dbProblem);
    db = memoryStore();
  }

  const obs = new ObsClient({ host: s0.obsHost, port: s0.obsPort, password: secrets.get('obsPassword') ?? undefined });
  const store = new SignalStore(clock);
  const trigger = new TriggerEngine(store, clock, { threshold: s0.triggerThreshold, sweeps: true });
  const frames = new FrameSampler(obs, store, clock);
  const levels = new LevelMeter(obs, store, clock, { mic: s0.micInputName, desktop: s0.desktopInputName });
  const micOpts = () => {
    const s = settings.get();
    return { ffmpegPath: s.ffmpegPath, whisperPath: s.whisperPath, whisperModelPath: s.whisperModelPath, micDevice: s.micDevice, tempDir: join(tmpdir(), 'clipper') };
  };
  const mic = new MicTranscriber(store, clock, micOpts());
  const cutter = new ClipCutter(obs, clock, { ffmpegPath: s0.ffmpegPath, ffprobePath: s0.ffprobePath, clipsDir: s0.clipsDir, deleteReplayAfterCut: true }, (row) => db.insertClip(row));

  let chatClient: YouTubeChatClient | null = null;
  const getChat = () => {
    const s = settings.get();
    const refresh = secrets.get('googleRefreshToken');
    const secret = secrets.get('googleClientSecret');
    if (!refresh || !secret || !s.googleClientId) return null;
    if (!chatClient) {
      const tokens = new GoogleTokenSource({ clientId: s.googleClientId, clientSecret: secret }, refresh);
      chatClient = new YouTubeChatClient(store, clock, { streamLatencyMs: s.streamLatencyMs, getAccessToken: () => tokens.get() });
    }
    return chatClient;
  };

  let judge: HighlightJudge | null = null;
  const getJudge = () => {
    if (judge) return judge;
    const key = secrets.get('anthropicApiKey');
    judge = key ? HighlightJudge.fromApiKey(key, store) : null;
    return judge;
  };

  const linkOpts = (s: AppSettings): LinkSourceOptions => ({
    link: s.youtubeLink, ytDlpPath: s.ytDlpPath, ffmpegPath: s.ffmpegPath,
    whisperPath: s.whisperPath, whisperModelPath: s.whisperModelPath, workDir: join(tmpdir(), 'clipper', 'link'),
  });
  const link = new LinkSource(store, clock, linkOpts(s0));

  const sessions = new SessionManager({ obs, clock, store, trigger, frames, levels, mic, cutter, db, settings: () => settings.get(), chat: getChat, judge: getJudge, link });

  const send = (channel: string, payload: unknown) => { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); };
  const snapshot = () => sessions.snapshot({ hasApiKey: secrets.has('anthropicApiKey'), hasGoogleToken: secrets.has('googleRefreshToken'), database: db.kind, databaseDetail: dbProblem });
  sessions.on('status-changed', () => send('status', snapshot()));
  sessions.on('banner', (b) => send('banner', b));
  sessions.on('moments', (m) => send('moments', m));
  sessions.on('clip:updated', (row: ClipRow) => send('clip:updated', { clip: row }));
  sessions.on('clip', (row: ClipRow) => {
    send('clip:created', { clip: row });
    if (Notification.isSupported()) new Notification({ title: 'Clip saved', body: row.title }).show();
  });
  trigger.on('tick', (t) => send('signal', t));
  setInterval(() => send('status', snapshot()), 2000);

  // Serve clip files to the renderer's <video> and <img>, only from the clips folder.
  protocol.handle('clip', (req) => {
    const p = decodeURIComponent(new URL(req.url).searchParams.get('p') ?? '');
    const root = resolve(settings.get().clipsDir) + sep;
    const full = resolve(p);
    if (!full.startsWith(root) || !existsSync(full)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(full).toString(), { headers: req.headers });
  });

  const applySettings = (s: AppSettings) => {
    obs.configure({ host: s.obsHost, port: s.obsPort });
    cutter.configure({ ffmpegPath: s.ffmpegPath, ffprobePath: s.ffprobePath, clipsDir: s.clipsDir });
    mic.opts = micOpts();
    trigger.opts = { ...trigger.opts, threshold: s.triggerThreshold };
    registerHotkeys(s);
    link.configure(linkOpts(s));
    void sessions.applyMode();
  };

  const clipNow = async () => {
    try {
      const row = await sessions.clipNow();
      return { ok: true as const, clip: row };
    } catch (e) {
      const msg = (e as Error).message;
      send('banner', { level: 'error', text: `Manual clip failed: ${msg}` });
      return { ok: false as const, error: msg };
    }
  };

  const registerHotkeys = (s: AppSettings) => {
    globalShortcut.unregisterAll();
    if (s.hotkey && !globalShortcut.register(s.hotkey, () => void clipNow())) {
      send('banner', { level: 'warn', text: `Could not register the hotkey ${s.hotkey}; another app may be using it.` });
    }
    globalShortcut.register('CommandOrControl+Shift+M', () => {
      sessions.markMoment();
      send('banner', { level: 'info', text: 'Moment marked for tuning.' });
    });
  };

  // ---- IPC -----------------------------------------------------------------
  ipcMain.handle('settings:get', () => settings.get());
  ipcMain.handle('settings:save', (_e, patch: Partial<AppSettings>) => { const s = settings.update(patch); applySettings(s); return s; });
  ipcMain.handle('obs:password', async (_e, pw: string) => {
    if (pw) secrets.set('obsPassword', pw); else secrets.delete('obsPassword');
    obs.configure({ password: pw || undefined });
    await obs.disconnect();
    await obs.connect().catch(() => undefined);
  });
  ipcMain.handle('obs:connect', () => obs.connect().catch(() => undefined));
  ipcMain.handle('obs:check', () => checkObsSettings(obs));
  ipcMain.handle('apikey:set', async (_e, key: string) => {
    const r = await HighlightJudge.checkKey(key.trim());
    if (r.ok) { secrets.set('anthropicApiKey', key.trim()); judge = null; sessions.resumeJudge(); send('status', snapshot()); }
    return r;
  });
  ipcMain.handle('apikey:clear', () => { secrets.delete('anthropicApiKey'); judge = null; });
  ipcMain.handle('youtube:connect', async (_e, clientSecret: string) => {
    const s = settings.get();
    if (!s.googleClientId) return { ok: false, error: 'Enter your Google OAuth client ID first.' };
    try {
      const r = await runLoopbackOAuth({ clientId: s.googleClientId, clientSecret }, (url) => shell.openExternal(url));
      secrets.set('googleClientSecret', clientSecret);
      secrets.set('googleRefreshToken', r.refreshToken);
      chatClient = null;
      return { ok: true };
    } catch (e) { return { ok: false, error: (e as Error).message }; }
  });
  ipcMain.handle('youtube:disconnect', () => { chatClient?.stop(); chatClient = null; secrets.delete('googleRefreshToken'); });
  ipcMain.handle('mic:list', () => listMicDevices(settings.get().ffmpegPath).catch(() => []));
  ipcMain.handle('status:get', () => snapshot());
  ipcMain.handle('capture:set', (_e, on: boolean) => sessions.setCapture(on === true));
  ipcMain.handle('moments:list', () => sessions.moments);
  ipcMain.handle('signals:recent', () => sessions.recentTicks);
  ipcMain.handle('clip:now', async () => { const r = await clipNow(); return r.ok ? { ok: true } : r; });
  ipcMain.handle('clips:list', (_e, sessionId?: string) => db.listClips(sessionId || undefined));
  ipcMain.handle('sessions:list', () => db.listSessions());
  ipcMain.handle('clips:keepRate', (_e, sessionId?: string) => db.keepRate(sessionId || undefined));
  ipcMain.handle('clip:update', async (_e, id: string, patch: { title?: string; description?: string; status?: ClipRow['status']; feedback?: number | null }) => {
    // The renderer may change only these fields (never a file path).
    const safe: { title?: string; description?: string; status?: ClipRow['status']; feedback?: number | null } = {};
    if (typeof patch.title === 'string') safe.title = patch.title.slice(0, 200);
    if (typeof patch.description === 'string') safe.description = patch.description.slice(0, 5000);
    if (patch.status === 'new' || patch.status === 'kept' || patch.status === 'deleted') safe.status = patch.status;
    if (patch.feedback === null || patch.feedback === 1 || patch.feedback === -1) safe.feedback = patch.feedback;
    const row = (await db.updateClip(id, safe)) ?? null;
    if (row && safe.status === 'deleted') for (const f of [row.path, row.thumb_path, row.short_path]) if (f) { try { rmSync(f, { force: true }); } catch (e) { log.warn(`Could not delete ${f}: ${e}`); } }
    return row;
  });
  ipcMain.handle('clip:trim', async (_e, id: string, startS: number, endS: number) => {
    const row = await db.getClip(id);
    if (!row) return { ok: false, error: 'Clip not found' };
    try {
      const a = Number(startS), b = Number(endS);
      const t = await trimClip(settings.get().ffmpegPath, row, a, b);
      // Captions move with the new start; the Short is made again from the trimmed clip.
      const captions = row.captions?.map((c) => ({ s: Math.round((c.s - Math.max(0, a)) * 100) / 100, text: c.text })).filter((c) => c.s < b - a) ?? null;
      const clip = await db.updateClip(id, { ...t, captions });
      if (row.short_status && row.short_status !== 'off') void sessions.remakeShort(id);
      return { ok: true, clip };
    } catch (e) { return { ok: false, error: (e as Error).message }; }
  });
  ipcMain.handle('clip:remakeShort', (_e, id: string) => sessions.remakeShort(String(id)));
  ipcMain.handle('clip:reveal', async (_e, id: string) => { const row = await db.getClip(id); if (row) shell.showItemInFolder(row.path); });
  ipcMain.handle('models', () => MODELS);
  ipcMain.handle('link:check', async (_e, input: string) => {
    const r = await checkLive(settings.get().ytDlpPath, String(input));
    return r.live ? { live: true, title: r.title } : { live: false, reason: r.reason };
  });
  ipcMain.handle('db:info', () => ({ saved: secrets.has('mongoUrl'), shown: redactMongoUrl(mongoUrl()) }));
  ipcMain.handle('db:save', async (_e, url: string) => {
    const u = String(url).trim();
    if (!/^mongodb(\+srv)?:\/\//.test(u)) return { ok: false, error: 'A connection string starts with mongodb:// or mongodb+srv://' };
    let next: Store;
    try { next = await connectMongo(u, 6000); } catch (e) { return { ok: false, error: (e as Error).message }; }
    secrets.set('mongoUrl', u);
    if (sessions.sessionId) { await next.close(); return { ok: true, error: 'Saved. It will be used from the next stream (or restart Clipper).' }; }
    const old = db;
    db = next;
    sessions.setStore(next);
    dbProblem = undefined;
    void old.close().catch(() => undefined);
    log.info(`Switched to MongoDB at ${redactMongoUrl(u)}`);
    send('status', snapshot());
    return { ok: true };
  });
  ipcMain.handle('tools:check', () => toolReport(settings.get(), toolEnv()));
  ipcMain.handle('db:test', async (_e, url: string) => {
    try {
      const t = await connectMongo(String(url), 4000);
      await t.close();
      return { ok: true };
    } catch (e) { return { ok: false, error: (e as Error).message }; }
  });

  // ---- window ----------------------------------------------------------------
  win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 980, minHeight: 640, title: 'Clipper', backgroundColor: '#111318',
    webPreferences: { preload: join(__dirname, '../preload/index.js'), contextIsolation: true, sandbox: false, nodeIntegration: false },
  });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) void shell.openExternal(url); return { action: 'deny' }; });
  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  else void win.loadFile(join(__dirname, '../renderer/index.html'));

  applySettings(settings.get());
  // OBS mode is hidden from the Setup page; only connect when settings.json asks for it.
  if (settings.get().sourceMode === 'obs') void obs.connect().catch((e) => log.warn(`OBS not reachable yet: ${(e as Error).message}`));
  obs.on('state', () => send('status', snapshot()));

  if (app.isPackaged) autoUpdater.checkForUpdatesAndNotify().catch((e) => log.warn(`Update check failed: ${e}`));

  // Finish a live session before quitting: pending clips get cut and a Replay
  // Buffer we started is stopped. Give up after 20 s.
  let quitting = false;
  app.on('before-quit', (e) => {
    globalShortcut.unregisterAll();
    if (quitting || !sessions.sessionId) return;
    e.preventDefault();
    quitting = true;
    const done = () => app.exit(0);
    setTimeout(done, 20_000);
    sessions.stopSession().catch((err) => log.warn(`Stopping session on quit: ${err}`)).finally(done);
  });
});

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.on('window-all-closed', () => app.quit());
