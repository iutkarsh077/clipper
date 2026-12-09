import { useEffect, useRef, useState } from 'react';
import type { ClipRow, SessionRow } from '@shared/types';
import { api, fileUrl, fmtDate, fmtTime, fmtUsd } from '../lib';

/** Clip review (M4): play, trim, rename, keep/delete, thumbs up/down. */
export function ClipsPage() {
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [sessionId, setSessionId] = useState<string>('');
  const [clips, setClips] = useState<ClipRow[]>([]);
  const [selId, setSelId] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [keep, setKeep] = useState<{ auto: number; kept: number; rate: number } | null>(null);

  const reload = async (sid = sessionId) => {
    setClips(await api.listClips(sid || undefined));
    setKeep(await api.keepRate(sid || undefined));
  };

  useEffect(() => {
    void api.listSessions().then(setSessions);
    void reload('');
    return api.on('clip:created', () => void reload());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const sel = clips.find((c) => c.id === selId) ?? clips[0] ?? null;

  const patch = async (id: string, p: Parameters<typeof api.updateClip>[1]) => {
    const row = await api.updateClip(id, p);
    if (p.status === 'deleted') { setClips((x) => x.filter((c) => c.id !== id)); setSelId(null); setKeep(await api.keepRate(sessionId || undefined)); return; }
    if (row) setClips((x) => x.map((c) => (c.id === id ? row : c)));
    if (p.status) setKeep(await api.keepRate(sessionId || undefined));
  };

  return (
    <div className="grid2" style={{ gridTemplateColumns: '1fr 1.2fr', alignItems: 'start' }}>
      <div>
        <div className="row" style={{ marginBottom: 12 }}>
          <select value={sessionId} onChange={(e) => { setSessionId(e.target.value); void reload(e.target.value); }}>
            <option value="">All streams</option>
            {sessions.map((s) => <option key={s.id} value={s.id}>{fmtDate(s.started_at)}{s.model !== 'manual' ? ` · ${fmtUsd(s.cost_usd)}` : ' · manual clips'}</option>)}
          </select>
          {keep && keep.auto > 0 && <span className="muted" title="Auto clips you kept, out of the ones you kept or deleted">Kept {keep.kept} of {keep.auto} auto clips ({Math.round(keep.rate * 100)}%)</span>}
        </div>
        {!clips.length && <p className="muted">No clips here yet.</p>}
        <div className="clips">
          {clips.map((c) => (
            <div key={c.id} className={`clip ${sel?.id === c.id ? 'sel' : ''}`} onClick={() => setSelId(c.id)}>
              {c.thumb_path ? <img src={fileUrl(c.thumb_path, version)} alt="" /> : <div style={{ aspectRatio: '16/9', background: '#000' }} />}
              <div className="meta">
                <div className="title">{c.title}</div>
                <div className="muted">
                  {fmtTime(c.start_ts)} · {Math.round((c.end_ts - c.start_ts) / 1000)} s
                  {c.score != null && ` · ${c.score}`}
                  {c.status === 'kept' && ' · kept'}
                  {c.feedback === 1 && ' · 👍'}{c.feedback === -1 && ' · 👎'}
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
      {sel && <ClipDetail key={sel.id + version} clip={sel} version={version} onPatch={patch} onTrimmed={(row) => { setClips((x) => x.map((c) => (c.id === row.id ? row : c))); setVersion((v) => v + 1); }} />}
    </div>
  );
}

function ClipDetail({ clip, version, onPatch, onTrimmed }: {
  clip: ClipRow; version: number;
  onPatch: (id: string, p: Parameters<typeof api.updateClip>[1]) => Promise<void>;
  onTrimmed: (row: ClipRow) => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const [title, setTitle] = useState(clip.title);
  const [inS, setIn] = useState<number | null>(null);
  const [outS, setOut] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const len = (clip.end_ts - clip.start_ts) / 1000;

  const trim = async () => {
    setBusy(true); setErr(null);
    const r = await api.trimClip(clip.id, inS ?? 0, outS ?? len);
    setBusy(false);
    if (!r.ok || !r.clip) { setErr(r.error ?? 'Trim failed'); return; }
    onTrimmed(r.clip);
  };

  return (
    <div className="card">
      <video ref={video} src={fileUrl(clip.path, version)} controls autoPlay={false} />
      <label>Title</label>
      <div className="row">
        <input value={title} onChange={(e) => setTitle(e.target.value)} style={{ flex: 1, width: 'auto' }} />
        <button onClick={() => onPatch(clip.id, { title })} disabled={title === clip.title}>Rename</button>
      </div>
      <label>Trim ({len.toFixed(1)} s)</label>
      <div className="row">
        <button onClick={() => setIn(video.current?.currentTime ?? 0)}>Set start{inS != null ? ` (${inS.toFixed(1)} s)` : ''}</button>
        <button onClick={() => setOut(video.current?.currentTime ?? len)}>Set end{outS != null ? ` (${outS.toFixed(1)} s)` : ''}</button>
        <button className="primary" disabled={busy || (inS == null && outS == null)} onClick={trim}>{busy ? 'Trimming…' : 'Trim'}</button>
      </div>
      {err && <p style={{ color: 'var(--bad)' }}>{err}</p>}
      <div className="row" style={{ marginTop: 14 }}>
        <button onClick={() => onPatch(clip.id, { status: 'kept' })} disabled={clip.status === 'kept'}>Keep</button>
        <button onClick={() => onPatch(clip.id, { feedback: clip.feedback === 1 ? null : 1 })}>{clip.feedback === 1 ? '👍 (undo)' : '👍'}</button>
        <button onClick={() => onPatch(clip.id, { feedback: clip.feedback === -1 ? null : -1 })}>{clip.feedback === -1 ? '👎 (undo)' : '👎'}</button>
        <button onClick={() => api.revealClip(clip.id)}>Show in folder</button>
        <button className="danger" onClick={() => { if (confirm('Delete this clip file?')) void onPatch(clip.id, { status: 'deleted' }); }}>Delete</button>
      </div>
      <p className="muted">{clip.category ?? ''}{clip.score != null ? ` · Claude score ${clip.score}` : ' · manual clip'}</p>
    </div>
  );
}
