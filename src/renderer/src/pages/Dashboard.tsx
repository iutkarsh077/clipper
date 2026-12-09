import { useEffect, useState } from 'react';
import type { AppSettings, ClipRow, ModelInfo, Moment, SignalTick, StatusSnapshot } from '@shared/types';
import { api, fileUrl, fmtTime, fmtUsd } from '../lib';
import { SignalChart } from '../components/SignalChart';

const MOMENT_STATE: Record<Moment['state'], { label: string; color: string }> = {
  waiting: { label: 'Waiting', color: 'var(--muted)' },
  asking: { label: 'Asking Claude', color: 'var(--warn)' },
  cut: { label: 'Clipped', color: 'var(--ok)' },
  'not-cut': { label: 'Not clipped', color: 'var(--muted)' },
  skipped: { label: 'Skipped', color: 'var(--warn)' },
  failed: { label: 'Failed', color: 'var(--bad)' },
};

function Pill({ state, label, detail }: { state: 'ok' | 'warn' | 'bad' | 'off'; label: string; detail?: string }) {
  return <span className="pill" title={detail}><span className={`dot ${state === 'off' ? '' : state}`} />{label}</span>;
}

export function Dashboard({ status, onOpenSetup }: { status: StatusSnapshot | null; onOpenSetup: () => void }) {
  const [ticks, setTicks] = useState<SignalTick[]>([]);
  const [clips, setClips] = useState<ClipRow[]>([]);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [clipping, setClipping] = useState(false);
  const [moments, setMoments] = useState<Moment[]>([]);
  const [switching, setSwitching] = useState(false);

  useEffect(() => {
    void api.getSettings().then(setSettings);
    void api.models().then(setModels);
    void api.listClips().then((c) => setClips(c.slice(0, 8)));
    const off1 = api.on('signal', (t) => setTicks((x) => [...x.slice(-299), t]));
    // Redraw what the graph showed before you left the page; ticks that arrived meanwhile stay after it.
    void api.recentSignals().then((old) => setTicks((x) => {
      const last = old.length ? old[old.length - 1].ts : -Infinity;
      return [...old, ...x.filter((t) => t.ts > last)].slice(-300);
    }));
    const off2 = api.on('clip:created', ({ clip }) => setClips((x) => [clip, ...x].slice(0, 8)));
    void api.listMoments().then(setMoments);
    const off3 = api.on('moments', (m) => setMoments([...m]));
    return () => { off1(); off2(); off3(); };
  }, []);

  if (!status || !settings) return <p className="muted">Loading…</p>;

  const obsState = status.obs === 'connected' ? 'ok' : status.obs === 'connecting' ? 'warn' : 'bad';
  const yt = status.youtube === 'live' ? 'ok' : status.youtube === 'not-connected' ? 'off' : status.youtube === 'error' ? 'bad' : 'warn';
  const mic = status.mic === 'running' ? 'ok' : status.mic === 'error' ? 'bad' : 'off';
  const judge = status.judge === 'ready' ? 'ok' : status.judge === 'paused' ? 'warn' : 'off';
  const last = ticks[ticks.length - 1];

  const clipNow = async () => {
    setClipping(true);
    await api.clipNow();
    setClipping(false);
  };

  const toggleCapture = async () => {
    setSwitching(true);
    try { await api.setCapture(!status.captureOn); } finally { setSwitching(false); }
  };

  const setModel = async (model: AppSettings['model']) => setSettings(await api.saveSettings({ model }));
  const toggleAuto = async () => setSettings(await api.saveSettings({ autoClip: !settings.autoClip }));

  return (
    <>
      <div className="card">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <div className="row">
            {status.source === 'link' ? (
              <Pill state={status.link?.state === 'recording' ? 'ok' : status.link?.state === 'error' ? 'bad' : status.link?.state === 'reconnecting' ? 'warn' : 'off'}
                label={status.link?.state === 'recording' ? `Recording: ${status.link.title ?? 'live'}` : `Link: ${status.link?.state ?? 'off'}`} detail={status.link?.detail} />
            ) : (
              <>
                <Pill state={obsState} label={`OBS ${status.obs}`} detail={status.obsError} />
                <Pill state={status.streaming ? 'ok' : 'off'} label={status.streaming ? 'Live' : 'Not streaming'} />
                <Pill state={status.replayBuffer ? 'ok' : 'warn'} label={status.replayBuffer ? 'Replay Buffer on' : 'Replay Buffer off'} />
              </>
            )}
            <Pill state={yt} label={`${status.source === 'link' ? 'Chat' : 'YouTube'}: ${status.youtube.replace(/-/g, ' ')}`} detail={status.youtubeDetail} />
            {status.source === 'obs' && <Pill state={mic} label={`Mic: ${status.mic}`} detail={status.micDetail} />}
            <Pill state={judge} label={`Auto-clip: ${status.judge}`} detail={status.judgeDetail} />
          </div>
          <div className="row">
          {status.source === 'link' && (
            <button onClick={toggleCapture} disabled={switching}>
              {switching ? (status.captureOn ? 'Stopping…' : 'Starting…') : status.captureOn ? 'Stop recording' : 'Start recording'}
            </button>
          )}
          <button className="primary" onClick={clipNow} disabled={clipping || (status.source === 'link' ? status.link?.state !== 'recording' : status.obs !== 'connected')}>
            {clipping ? 'Cutting…' : `Clip last ${Math.min(60, Math.max(20, settings.manualClipSeconds))} s`}
          </button>
          </div>
        </div>
        <p className="muted" style={{ marginBottom: 0 }}>
          Hotkey <span className="kbd">{settings.hotkey.replace("CommandOrControl", "Ctrl")}</span> clips the last {Math.min(60, Math.max(20, settings.manualClipSeconds))} s from anywhere. <span className="kbd">Ctrl+Shift+M</span> marks a moment for tuning.
          {status.source === 'obs' && status.obs !== 'connected' && <> <a href="#" onClick={onOpenSetup}>Connect OBS in Setup.</a></>}
          {status.source === 'link' && status.link?.state !== 'recording' && <> {status.link?.detail ?? ''} <a href="#" onClick={onOpenSetup}>Link settings</a></>}
        </p>
        {status.source === 'link' && status.link?.state === 'recording' && status.youtubeDetail && <p className="muted" style={{ marginBottom: 0 }}>Chat: {status.youtubeDetail}</p>}
        {status.judgeDetail && status.judge !== 'ready' && <p style={{ color: 'var(--warn)', marginBottom: 0 }}>{status.judgeDetail}</p>}
        {status.database === 'memory' && <p style={{ color: 'var(--warn)', marginBottom: 0 }}>{status.databaseDetail ?? 'MongoDB is not connected, so the clip list resets when Clipper closes.'} <a href="#" onClick={onOpenSetup}>Database settings</a></p>}
      </div>

      <div className="grid2">
        <div className="card">
          <h2>Before you go live</h2>
          <label>Model that judges highlights</label>
          <select value={settings.model} onChange={(e) => setModel(e.target.value as AppSettings['model'])} disabled={status.streaming}>
            {models.map((m) => <option key={m.id} value={m.id}>{m.label}: about {fmtUsd(m.estPerHour)} per streamed hour</option>)}
          </select>
          <label>
            <input type="checkbox" checked={settings.autoClip} onChange={toggleAuto} style={{ width: 'auto', marginRight: 8 }} />
            Auto-clip with Claude (frames, your speech and chat are sent to the Claude API)
          </label>
          <p className="muted">Spend cap per stream: {settings.spendCapUsd > 0 ? fmtUsd(settings.spendCapUsd) : 'none'} (change it in Setup).</p>
        </div>
        <div className="card">
          <h2>This stream</h2>
          <div className="row" style={{ gap: 28 }}>
            <div><div className="stat">{fmtUsd(status.sessionCostUsd)}</div><div className="muted">Claude cost</div></div>
            <div title={`${status.sessionClips.auto} automatic, ${status.sessionClips.manual} manual`}>
              <div className="stat">{status.sessionClips.auto + status.sessionClips.manual}</div>
              <div className="muted">clips ({status.sessionClips.auto} auto, {status.sessionClips.manual} manual)</div>
            </div>
            <div><div className="stat">{status.queuedCandidates}</div><div className="muted">moments waiting</div></div>
            <div><div className="stat">{last ? last.chatPerMin : 0}</div><div className="muted">chat / min</div></div>
            <div><div className="stat">{last ? `${last.micOverBaseline > 0 ? '+' : ''}${last.micOverBaseline}` : 0} dB</div><div className="muted">mic vs normal</div></div>
          </div>
        </div>
      </div>

      <div className="card">
        <h2>Live signals (last 5 minutes)</h2>
        <SignalChart ticks={ticks} threshold={settings.triggerThreshold} />
      </div>

      <div className="card">
        <h2>Moments the trigger picked</h2>
        <p className="muted" style={{ marginTop: 0 }}>When the blue line passes the red one, Clipper waits about 20 s for the rest of the moment, then asks Claude. A moment is clipped when Claude's score reaches {settings.scoreThreshold}.</p>
        {!moments.length && <p className="muted">None yet.</p>}
        {moments.length > 0 && (
          <table className="moments">
            <thead><tr><th>Time</th><th>Why</th><th>Result</th><th>Score</th><th>Claude says</th></tr></thead>
            <tbody>
              {moments.slice(0, 12).map((m) => (
                <tr key={m.id}>
                  <td>{fmtTime(m.at)}</td>
                  <td>{m.trigger}</td>
                  <td style={{ color: MOMENT_STATE[m.state].color, whiteSpace: 'nowrap' }}>{MOMENT_STATE[m.state].label}{m.clipSeconds ? ` (${m.clipSeconds} s)` : ''}</td>
                  <td>{m.score ?? ''}</td>
                  <td>{m.title ? <b>{m.title}. </b> : null}{m.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <h2>Latest clips</h2>
        {!clips.length && <p className="muted">No clips yet.</p>}
        <div className="clips">
          {clips.map((c) => (
            <div key={c.id} className="clip">
              {c.thumb_path ? <img src={fileUrl(c.thumb_path)} alt="" /> : <div style={{ aspectRatio: '16/9', background: '#000' }} />}
              <div className="meta">
                <div className="title">{c.title}</div>
                <div className="muted">{fmtTime(c.start_ts)}{c.score != null ? ` · score ${c.score}` : ''}</div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </>
  );
}
