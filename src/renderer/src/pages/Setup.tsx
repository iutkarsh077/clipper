import { useEffect, useState } from 'react';
import type { AppSettings, SettingsCheckItem, StatusSnapshot } from '@shared/types';
import { api } from '../lib';

function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return <div><label>{label}</label>{children}{hint && <div className="muted" style={{ fontSize: 12, marginTop: 3 }}>{hint}</div>}</div>;
}

export function SetupPage({ status }: { status: StatusSnapshot | null }) {
  const [s, setS] = useState<AppSettings | null>(null);
  const [checks, setChecks] = useState<SettingsCheckItem[] | null>(null);
  const [obsPw, setObsPw] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [keyMsg, setKeyMsg] = useState<string | null>(null);
  const [gSecret, setGSecret] = useState('');
  const [ytMsg, setYtMsg] = useState<string | null>(null);
  const [mics, setMics] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const [dbMsg, setDbMsg] = useState<string | null>(null);
  const [linkMsg, setLinkMsg] = useState<string | null>(null);

  useEffect(() => { void api.getSettings().then(setS); void api.listMicDevices().then(setMics); }, []);
  useEffect(() => { if (status?.obs === 'connected') void api.checkObsSettings().then(setChecks); }, [status?.obs]);

  if (!s) return <p className="muted">Loading…</p>;
  const set = <K extends keyof AppSettings>(k: K, v: AppSettings[K]) => { setS({ ...s, [k]: v }); setSaved(false); };
  const save = async () => { setS(await api.saveSettings(s)); setSaved(true); };
  const num = (k: keyof AppSettings) => (e: React.ChangeEvent<HTMLInputElement>) => set(k, Number(e.target.value) as never);
  const txt = (k: keyof AppSettings) => (e: React.ChangeEvent<HTMLInputElement>) => set(k, e.target.value as never);

  return (
    <>
      <div className="card">
        <h2>Where the stream comes from</h2>
        <div className="row">
          <label style={{ margin: 0 }}><input type="radio" checked={s.sourceMode === 'obs'} onChange={() => set('sourceMode', 'obs')} style={{ width: 'auto', marginRight: 6 }} />OBS on this PC</label>
          <label style={{ margin: 0 }}><input type="radio" checked={s.sourceMode === 'link'} onChange={() => set('sourceMode', 'link')} style={{ width: 'auto', marginRight: 6 }} />A YouTube link</label>
        </div>
        {s.sourceMode === 'link' ? (
          <>
            <p className="muted">Clipper checks the link every minute. When the channel goes live it records the stream and reads its chat on this PC with yt-dlp (free), and cuts clips into your clips folder. OBS isn't needed. Use it on your own channel, or with the creator's permission.</p>
            <Field label="YouTube channel or live link" hint="For example https://www.youtube.com/@yourchannel">
              <div className="row">
                <input value={s.youtubeLink} onChange={txt('youtubeLink')} style={{ flex: 1, width: 'auto' }} placeholder="https://www.youtube.com/@yourchannel" />
                <button onClick={async () => { setLinkMsg('Checking…'); const r = await api.checkLink(s.youtubeLink); setLinkMsg(r.live ? `Live now: ${r.title}` : r.reason ?? 'Not live.'); }}>Check</button>
              </div>
            </Field>
            {linkMsg && <p className="muted">{linkMsg}</p>}
            <Field label="yt-dlp.exe path" hint="From github.com/yt-dlp/yt-dlp releases. Keep it updated, since YouTube changes often."><input value={s.ytDlpPath} onChange={txt('ytDlpPath')} /></Field>
            <p className="muted">ffmpeg (section 4) is also needed. Whisper is optional: with it, Claude also gets what's being said.</p>
          </>
        ) : <p className="muted">Clipper follows OBS: a session starts when you go live and clips come from OBS's Replay Buffer.</p>}
      </div>

      <div className="card">
        <h2>1. OBS</h2>
        <p className="muted">In OBS: Tools &gt; WebSocket Server Settings. Turn on the server, keep port 4455, turn on authentication and copy the password here.</p>
        <div className="grid2">
          <Field label="Host"><input value={s.obsHost} onChange={txt('obsHost')} /></Field>
          <Field label="Port"><input type="number" value={s.obsPort} onChange={num('obsPort')} /></Field>
        </div>
        <Field label="WebSocket password">
          <div className="row">
            <input type="password" value={obsPw} onChange={(e) => setObsPw(e.target.value)} style={{ flex: 1, width: 'auto' }} placeholder="Saved encrypted on this PC" />
            <button className="primary" onClick={async () => { await save(); await api.setObsPassword(obsPw); setObsPw(''); }}>Save and connect</button>
          </div>
        </Field>
        <p>OBS: <b>{status?.obs}</b>{status?.obsError ? <span className="muted"> · {status.obsError}</span> : null}</p>
        {checks && (
          <div>
            <h2 style={{ marginTop: 16 }}>OBS settings check</h2>
            {checks.map((c) => (
              <div key={c.key} className="check">
                <span>{c.status === 'ok' ? '✅' : c.status === 'fix' ? '⚠️' : '❔'}</span>
                <div><b>{c.label}</b> <span className="muted">· {c.detail}</span>{c.fix && c.status !== 'ok' && <div>{c.fix}</div>}</div>
              </div>
            ))}
            <button style={{ marginTop: 10 }} onClick={() => api.checkObsSettings().then(setChecks)}>Check again</button>
          </div>
        )}
      </div>

      <div className="card">
        <h2>2. Claude API key</h2>
        <p className="muted">Your own key from the Claude Console (console.anthropic.com &gt; API Keys). It is checked once, then saved encrypted with Windows' secure storage. During a stream, screenshots, your transcribed speech and chat messages are sent to the Claude API to pick highlights.</p>
        <div className="row">
          <input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={status?.hasApiKey ? 'A key is saved. Paste a new one to replace it.' : 'sk-ant-…'} style={{ flex: 1, width: 'auto' }} />
          <button className="primary" disabled={!apiKey} onClick={async () => { const r = await api.setApiKey(apiKey); setKeyMsg(r.ok ? 'Key works and is saved.' : r.error ?? 'Failed'); if (r.ok) setApiKey(''); }}>Check and save</button>
          {status?.hasApiKey && <button className="danger" onClick={() => api.clearApiKey().then(() => setKeyMsg('Key removed.'))}>Remove</button>}
        </div>
        {keyMsg && <p>{keyMsg}</p>}
        <div className="grid2">
          <Field label="Spend cap per stream, USD (0 = none)" hint="Auto-clipping pauses at the cap; the hotkey keeps working."><input type="number" step="0.05" value={s.spendCapUsd} onChange={num('spendCapUsd')} /></Field>
          <Field label="Claude score needed to cut (0–100)"><input type="number" value={s.scoreThreshold} onChange={num('scoreThreshold')} /></Field>
        </div>
      </div>

      <div className="card">
        <h2>3. YouTube chat</h2>
        <p className="muted">Uses an OAuth client from your own Google Cloud project (YouTube Data API v3 enabled, client type "Desktop app"). While the app is unverified, only test users you list in the OAuth consent screen can sign in. Read-only access (youtube.readonly).</p>
        <div className="grid2">
          <Field label="OAuth client ID"><input value={s.googleClientId} onChange={txt('googleClientId')} /></Field>
          <Field label="OAuth client secret"><input type="password" value={gSecret} onChange={(e) => setGSecret(e.target.value)} placeholder={status?.hasGoogleToken ? 'Connected' : ''} /></Field>
        </div>
        <div className="row" style={{ marginTop: 10 }}>
          <button className="primary" disabled={!s.googleClientId || !gSecret} onClick={async () => { await save(); setYtMsg('Finish signing in in your browser…'); const r = await api.connectYouTube(gSecret); setYtMsg(r.ok ? 'YouTube connected.' : r.error ?? 'Failed'); if (r.ok) setGSecret(''); }}>Connect YouTube</button>
          {status?.hasGoogleToken && <button className="danger" onClick={() => api.disconnectYouTube().then(() => setYtMsg('Disconnected.'))}>Disconnect</button>}
        </div>
        {ytMsg && <p>{ytMsg}</p>}
        <Field label="YouTube latency to correct chat timing, ms" hint="10000 for Normal latency; about 5000 for Low and 3000 for Ultra-low.">
          <input type="number" step="500" value={s.streamLatencyMs} onChange={num('streamLatencyMs')} />
        </Field>
      </div>

      <div className="card">
        <h2>4. Microphone and speech</h2>
        <div className="grid2">
          <Field label="Microphone (for speech-to-text)">
            <select value={s.micDevice} onChange={(e) => set('micDevice', e.target.value)}>
              <option value="">Off</option>
              {[...new Set([...mics, s.micDevice].filter(Boolean))].map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
          </Field>
          <Field label="OBS mic input name (for loudness)"><input value={s.micInputName} onChange={txt('micInputName')} /></Field>
          <Field label="whisper-cli.exe path" hint="From a whisper.cpp Windows release."><input value={s.whisperPath} onChange={txt('whisperPath')} /></Field>
          <Field label="Whisper model file" hint="ggml-base.en.bin"><input value={s.whisperModelPath} onChange={txt('whisperModelPath')} /></Field>
          <Field label="ffmpeg.exe path"><input value={s.ffmpegPath} onChange={txt('ffmpegPath')} /></Field>
          <Field label="ffprobe.exe path"><input value={s.ffprobePath} onChange={txt('ffprobePath')} /></Field>
          <Field label="OBS desktop audio input name"><input value={s.desktopInputName} onChange={txt('desktopInputName')} /></Field>
        </div>
      </div>

      <div className="card">
        <h2>5. Clips and tuning</h2>
        <div className="grid2">
          <Field label="Clips folder"><input value={s.clipsDir} onChange={txt('clipsDir')} /></Field>
          <Field label="Manual clip hotkey" hint="Electron format, e.g. CommandOrControl+Shift+C or F9"><input value={s.hotkey} onChange={txt('hotkey')} /></Field>
          <Field label="Manual clip length, seconds"><input type="number" value={s.manualClipSeconds} onChange={num('manualClipSeconds')} /></Field>
          <Field label="Trigger threshold (0–1)" hint="Lower asks Claude more often."><input type="number" step="0.05" value={s.triggerThreshold} onChange={num('triggerThreshold')} /></Field>
        </div>
        <label><input type="checkbox" checked={s.recordSignals} onChange={(e) => set('recordSignals', e.target.checked)} style={{ width: 'auto', marginRight: 8 }} />Save each stream's signals (signals.jsonl) for offline tuning</label>
      </div>

      <div className="card">
        <h2>6. Database</h2>
        <p className="muted">Clipper keeps the clip list, titles and your reviews in MongoDB. The video files themselves always stay in your clips folder on this PC. Install MongoDB Community Server and leave the default below.</p>
        <Field label="MongoDB connection string" hint="Restart Clipper after changing this.">
          <div className="row">
            <input value={s.mongoUrl} onChange={txt('mongoUrl')} style={{ flex: 1, width: 'auto' }} />
            <button onClick={async () => { setDbMsg('Testing…'); const r = await api.testDatabase(s.mongoUrl); setDbMsg(r.ok ? 'Connected.' : `Could not connect: ${r.error}`); }}>Test</button>
          </div>
        </Field>
        {dbMsg && <p className="muted">{dbMsg}</p>}
        {status?.database === 'memory' && <p style={{ color: 'var(--warn)' }}>{status.databaseDetail ?? 'MongoDB is not connected, so the clip list resets when Clipper closes.'}</p>}
      </div>

      <div className="row" style={{ position: 'sticky', bottom: 0, background: 'var(--bg)', padding: '10px 0' }}>
        <button className="primary" onClick={save}>Save settings</button>
        {saved && <span className="muted">Saved.</span>}
      </div>
    </>
  );
}
