import { useEffect, useState } from 'react';
import type { AppSettings, ClipRow, ModelInfo, Moment, SignalTick, StatusSnapshot } from '@shared/types';
import { api, fileUrl, fmtTime, fmtUsd } from '../lib';
import { SignalChart } from '../components/SignalChart';

const MOMENT_STATE: Record<Moment['state'], { label: string; tone: '' | 'ok' | 'warn' | 'bad' }> = {
  waiting: { label: 'Waiting', tone: '' },
  asking: { label: 'Asking Claude', tone: 'warn' },
  cut: { label: 'Clipped', tone: 'ok' },
  'not-cut': { label: 'Not clipped', tone: '' },
  skipped: { label: 'Skipped', tone: 'warn' },
  failed: { label: 'Failed', tone: 'bad' },
};

function Pill({ state, label, detail }: { state: 'ok' | 'warn' | 'bad' | 'off'; label: string; detail?: string }) {
  const tone = state === 'off' ? '' : state;
  return <span className={`pill ${tone}`} title={detail}><span className={`dot ${tone}`} />{label}</span>;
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

  const seconds = Math.min(60, Math.max(20, settings.manualClipSeconds));

  return (
    <>
      <div className="card hero">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'nowrap', gap: 20 }}>
          <div className="row" style={{ gap: 8 }}>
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
          <div className="row" style={{ flexWrap: 'nowrap' }}>
            {status.source === 'link' && (
              <button className="big" onClick={toggleCapture} disabled={switching}>
                {switching ? (status.captureOn ? 'Stopping…' : 'Starting…') : status.captureOn ? 'Stop recording' : 'Start recording'}
              </button>
            )}
            <button className="primary big" onClick={clipNow} disabled={clipping || (status.source === 'link' ? status.link?.state !== 'recording' : status.obs !== 'connected')}>
              {clipping ? 'Cutting…' : `Clip last ${seconds} s`}
            </button>
          </div>
        </div>

        <div className="stats">
          <div className="stat-tile accent" title={`${status.sessionClips.auto} automatic, ${status.sessionClips.manual} manual`}>
            <div className="stat">{status.sessionClips.auto + status.sessionClips.manual}</div>
            <div className="muted">clips ({status.sessionClips.auto} auto, {status.sessionClips.manual} manual)</div>
          </div>
          <div className="stat-tile"><div className="stat">{fmtUsd(status.sessionCostUsd)}</div><div className="muted">Claude cost</div></div>
          <div className="stat-tile"><div className="stat">{status.queuedCandidates}</div><div className="muted">moments waiting</div></div>
          <div className="stat-tile"><div className="stat">{last ? last.chatPerMin : 0}</div><div className="muted">chat / min</div></div>
          <div className="stat-tile"><div className="stat">{last ? `${last.micOverBaseline > 0 ? '+' : ''}${last.micOverBaseline}` : 0} dB</div><div className="muted">mic vs normal</div></div>
        </div>

        <div className="hero-foot">
          <p>
            <span className="kbd">{settings.hotkey.replace("CommandOrControl", "Ctrl")}</span> clips the last {seconds} s from anywhere. <span className="kbd">Ctrl+Shift+M</span> marks a moment for tuning.
            {status.source === 'obs' && status.obs !== 'connected' && <> <a href="#" onClick={onOpenSetup}>Connect OBS in Setup.</a></>}
            {status.source === 'link' && status.link?.state !== 'recording' && <> {status.link?.detail ?? ''} <a href="#" onClick={onOpenSetup}>Link settings</a></>}
          </p>
          {status.source === 'link' && status.link?.state === 'recording' && status.youtubeDetail && <p>Chat: {status.youtubeDetail}</p>}
          {status.judgeDetail && status.judge !== 'ready' && <div className="note warn">{status.judgeDetail}</div>}
          {status.database === 'memory' && <div className="note warn">{status.databaseDetail ?? 'MongoDB is not connected, so the clip list resets when Clipper closes.'} <a href="#" onClick={onOpenSetup}>Database settings</a></div>}
        </div>
      </div>

      <div className="card">
        <div className="card-head">
          <h2>Live signals</h2>
          <span className="muted" style={{ fontSize: 13 }}>Last 5 minutes</span>
        </div>
        <SignalChart ticks={ticks} threshold={settings.triggerThreshold} />
      </div>

      <div className="grid2" style={{ gridTemplateColumns: 'minmax(0, 1.6fr) minmax(0, 1fr)', alignItems: 'start' }}>
        <div className="card">
          <h2>Moments the trigger picked</h2>
          <p className="lead">When the orange line crosses the dashed one, Clipper waits about 20 s for the rest of the moment, then asks Claude. A moment is clipped when Claude's score reaches {settings.scoreThreshold}.</p>
          {!moments.length && <div className="empty">None yet.</div>}
          {moments.length > 0 && (
            <table className="moments" style={{ marginTop: 8 }}>
              <thead><tr><th>Time</th><th>Why</th><th>Result</th><th>Score</th><th>Claude says</th></tr></thead>
              <tbody>
                {moments.slice(0, 12).map((m) => (
                  <tr key={m.id}>
                    <td>{fmtTime(m.at)}</td>
                    <td className="muted">{m.trigger}</td>
                    <td><span className={`badge ${MOMENT_STATE[m.state].tone}`}>{MOMENT_STATE[m.state].label}{m.clipSeconds ? ` · ${m.clipSeconds} s` : ''}</span></td>
                    <td>{m.score != null && <span className={`score ${m.score >= settings.scoreThreshold ? 'hi' : ''}`}>{m.score}</span>}</td>
                    <td>{m.title ? <b>{m.title}. </b> : null}<span className="muted">{m.note}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="card">
          <h2>Before you go live</h2>
          <label>Model that judges highlights</label>
          <select value={settings.model} onChange={(e) => setModel(e.target.value as AppSettings['model'])} disabled={status.streaming}>
            {models.map((m) => <option key={m.id} value={m.id}>{m.label}: about {fmtUsd(m.estPerHour)} per streamed hour</option>)}
          </select>
          <label className="check-row">
            <input type="checkbox" checked={settings.autoClip} onChange={toggleAuto} />
            <span>Auto-clip with Claude <span className="muted">(frames, your speech and chat are sent to the Claude API)</span></span>
          </label>
          <div className="note plain">Spend cap per stream: <b>{settings.spendCapUsd > 0 ? fmtUsd(settings.spendCapUsd) : 'none'}</b>. Change it in <a href="#" onClick={onOpenSetup}>Setup</a>.</div>
        </div>
      </div>

      <div className="card">
        <h2>Latest clips</h2>
        {!clips.length && <div className="empty">No clips yet.</div>}
        <div className="clips" style={{ marginTop: clips.length ? 14 : 0 }}>
          {clips.map((c) => (
            <div key={c.id} className="clip">
              {c.thumb_path ? <img src={fileUrl(c.thumb_path)} alt="" /> : <div className="noimg" />}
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
