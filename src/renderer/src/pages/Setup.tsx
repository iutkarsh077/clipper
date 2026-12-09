import { useEffect, useState } from 'react';
import type { AppSettings, StatusSnapshot } from '@shared/types';
import { api } from '../lib';

function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return <div><label>{label}</label>{children}{hint && <div className="muted" style={{ fontSize: 12, marginTop: 3 }}>{hint}</div>}</div>;
}

type Tools = Awaited<ReturnType<typeof api.checkTools>>;

function Found({ ok }: { ok: boolean | undefined }) {
  if (ok === undefined) return null;
  return <span style={{ color: ok ? 'var(--ok)' : 'var(--warn)', marginLeft: 6 }}>{ok ? 'found' : 'not found'}</span>;
}

export function SetupPage({ status }: { status: StatusSnapshot | null }) {
  const [s, setS] = useState<AppSettings | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [keyMsg, setKeyMsg] = useState<string | null>(null);
  const [linkMsg, setLinkMsg] = useState<string | null>(null);
  const [dbUrl, setDbUrl] = useState('');
  const [dbInfo, setDbInfo] = useState<{ saved: boolean; shown: string } | null>(null);
  const [dbMsg, setDbMsg] = useState<string | null>(null);
  const [tools, setTools] = useState<Tools | null>(null);
  const [saved, setSaved] = useState(false);

  const refreshTools = () => void api.checkTools().then(setTools);
  useEffect(() => { void api.getSettings().then(setS); void api.databaseInfo().then(setDbInfo); refreshTools(); }, []);

  if (!s) return <p className="muted">Loading…</p>;
  const set = <K extends keyof AppSettings>(k: K, v: AppSettings[K]) => { setS({ ...s, [k]: v }); setSaved(false); };
  const save = async () => { setS(await api.saveSettings(s)); setSaved(true); refreshTools(); };
  const num = (k: keyof AppSettings) => (e: React.ChangeEvent<HTMLInputElement>) => set(k, Number(e.target.value) as never);
  const txt = (k: keyof AppSettings) => (e: React.ChangeEvent<HTMLInputElement>) => set(k, e.target.value as never);
  const missing = tools ? (['ffmpegPath', 'ffprobePath', 'ytDlpPath'] as const).filter((k) => !tools[k]) : [];

  return (
    <>
      <div className="card">
        <h2>1. YouTube channel</h2>
        <p className="muted">Clipper checks this link every minute. When the channel is live, it records the stream and chat on this PC and cuts clips into your clips folder.</p>
        <Field label="Channel or live link">
          <div className="row">
            <input value={s.youtubeLink} onChange={txt('youtubeLink')} style={{ flex: 1, width: 'auto' }} placeholder="https://www.youtube.com/@yourchannel" />
            <button onClick={async () => { setLinkMsg('Checking…'); const r = await api.checkLink(s.youtubeLink); setLinkMsg(r.live ? `Live now: ${r.title}` : r.reason ?? 'Not live.'); }}>Check</button>
          </div>
        </Field>
        {linkMsg && <p className="muted">{linkMsg}</p>}
      </div>

      <div className="card">
        <h2>2. Claude API key</h2>
        <p className="muted">From console.anthropic.com &gt; API Keys. Saved encrypted on this PC. Screenshots, speech and chat from the stream are sent to Claude to pick highlights.</p>
        <div className="row">
          <input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={status?.hasApiKey ? 'A key is saved. Paste a new one to replace it.' : 'sk-ant-…'} style={{ flex: 1, width: 'auto' }} />
          <button className="primary" disabled={!apiKey} onClick={async () => { const r = await api.setApiKey(apiKey); setKeyMsg(r.ok ? 'Key works and is saved.' : r.error ?? 'Failed'); if (r.ok) setApiKey(''); }}>Check and save</button>
          {status?.hasApiKey && <button className="danger" onClick={() => api.clearApiKey().then(() => setKeyMsg('Key removed.'))}>Remove</button>}
        </div>
        {keyMsg && <p>{keyMsg}</p>}
        <Field label="Spend limit per stream, USD (0 = no limit)" hint="Auto-clipping pauses at the limit; the hotkey keeps working.">
          <input type="number" step="0.05" value={s.spendCapUsd} onChange={num('spendCapUsd')} style={{ maxWidth: 160 }} />
        </Field>
      </div>

      <div className="card">
        <h2>3. Database</h2>
        <p className="muted">MongoDB keeps the clip list and your reviews; the clip videos stay in your clips folder. For MongoDB Atlas, paste the connection string from Connect &gt; Drivers. It's saved encrypted.</p>
        <Field label="MongoDB connection string" hint={dbInfo ? `In use: ${dbInfo.shown}` : undefined}>
          <div className="row">
            <input type="password" value={dbUrl} onChange={(e) => setDbUrl(e.target.value)} style={{ flex: 1, width: 'auto' }} placeholder={dbInfo?.saved ? 'Saved. Paste a new one to replace it.' : 'mongodb+srv://user:password@cluster0.xxxxx.mongodb.net/clipper'} />
            <button className="primary" disabled={!dbUrl} onClick={async () => {
              setDbMsg('Connecting…');
              const r = await api.saveDatabase(dbUrl);
              setDbMsg(r.ok ? r.error ?? 'Connected and saved.' : `Could not connect: ${r.error}`);
              if (r.ok) { setDbUrl(''); void api.databaseInfo().then(setDbInfo); }
            }}>Connect and save</button>
          </div>
        </Field>
        {dbMsg && <p className="muted">{dbMsg}</p>}
        {status?.database === 'memory' && !dbMsg && <p style={{ color: 'var(--warn)' }}>Not connected to MongoDB, so the clip list resets when Clipper closes.</p>}
      </div>

      <div className="card">
        <h2>4. Clips</h2>
        <div className="grid2">
          <Field label="Clips folder"><input value={s.clipsDir} onChange={txt('clipsDir')} /></Field>
          <Field label="Hotkey to clip the last minute" hint="e.g. CommandOrControl+Shift+C or F9"><input value={s.hotkey} onChange={txt('hotkey')} /></Field>
        </div>
        <label style={{ marginTop: 10 }}><input type="checkbox" checked={s.makeShorts} onChange={(e) => set('makeShorts', e.target.checked)} style={{ width: 'auto', marginRight: 8 }} />Also make a 9:16 YouTube Short of every clip, with captions, a title and a description</label>
      </div>

      {missing.length > 0 && (
        <p style={{ color: 'var(--warn)' }}>
          Clipper can't find {missing.map((k) => ({ ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', ytDlpPath: 'yt-dlp' })[k]).join(', ')}. Set the path under Advanced.
        </p>
      )}

      <details className="card">
        <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Advanced</summary>
        <p className="muted">Tool paths are filled in automatically when the tools are on PATH or in C:\tools. Change them only if Clipper says one isn't found.</p>
        <div className="grid2">
          <Field label="yt-dlp.exe"><input value={s.ytDlpPath} onChange={txt('ytDlpPath')} /><Found ok={tools?.ytDlpPath} /></Field>
          <Field label="ffmpeg.exe"><input value={s.ffmpegPath} onChange={txt('ffmpegPath')} /><Found ok={tools?.ffmpegPath} /></Field>
          <Field label="ffprobe.exe"><input value={s.ffprobePath} onChange={txt('ffprobePath')} /><Found ok={tools?.ffprobePath} /></Field>
          <Field label="whisper-cli.exe (optional, for speech)"><input value={s.whisperPath} onChange={txt('whisperPath')} /><Found ok={tools?.whisperPath} /></Field>
          <Field label="Whisper model (ggml-base.en.bin)"><input value={s.whisperModelPath} onChange={txt('whisperModelPath')} /><Found ok={tools?.whisperModelPath} /></Field>
          <Field label="Manual clip length, seconds" hint="20 to 60. Automatic clips are 20 to 60 s too."><input type="number" min={20} max={60} value={s.manualClipSeconds} onChange={num('manualClipSeconds')} /></Field>
          <Field label="Claude score needed to cut (0–100)"><input type="number" value={s.scoreThreshold} onChange={num('scoreThreshold')} /></Field>
          <Field label="Trigger threshold (0–1)" hint="Lower asks Claude more often."><input type="number" step="0.05" value={s.triggerThreshold} onChange={num('triggerThreshold')} /></Field>
        </div>
        <label style={{ marginTop: 10 }}><input type="checkbox" checked={s.recordSignals} onChange={(e) => set('recordSignals', e.target.checked)} style={{ width: 'auto', marginRight: 8 }} />Save each stream's signals for tuning (signals.jsonl)</label>
      </details>

      <div className="row" style={{ position: 'sticky', bottom: 0, background: 'var(--bg)', padding: '10px 0' }}>
        <button className="primary" onClick={save}>Save settings</button>
        {saved && <span className="muted">Saved.</span>}
      </div>
    </>
  );
}
