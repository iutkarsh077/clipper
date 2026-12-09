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
    const offCreated = api.on('clip:created', () => void reload());
    // A clip's Short, title or description arrives a little after the clip itself.
    const offUpdated = api.on('clip:updated', ({ clip }) => setClips((x) => x.map((c) => (c.id === clip.id ? clip : c))));
    return () => { offCreated(); offUpdated(); };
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
                  {c.short_status === 'ready' && ' · Short'}
                  {c.short_status === 'making' && ' · making Short…'}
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
  const [desc, setDesc] = useState(clip.description ?? '');
  const [view, setView] = useState<'short' | 'original'>(clip.short_status === 'ready' ? 'short' : 'original');
  const [copied, setCopied] = useState<string | null>(null);
  const [remaking, setRemaking] = useState(false);
  // Claude's title and description can arrive after the clip opens; take them unless you are editing.
  useEffect(() => setTitle(clip.title), [clip.title]);
  useEffect(() => setDesc(clip.description ?? ''), [clip.description]);
  useEffect(() => { if (clip.short_status === 'ready') setView('short'); }, [clip.short_status]);
  const showShort = view === 'short' && clip.short_status === 'ready' && !!clip.short_path;
  const copy = async (what: string, text: string) => {
    try { await navigator.clipboard.writeText(text); setCopied(what); setTimeout(() => setCopied(null), 1500); } catch { setErr('Could not copy to the clipboard.'); }
  };
  const remake = async () => {
    setRemaking(true); setErr(null);
    const r = await api.remakeShort(clip.id);
    setRemaking(false);
    if (!r.ok) setErr(r.error ?? 'Could not make the Short');
  };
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
      {clip.short_status && clip.short_status !== 'off' && (
        <div className="row" style={{ marginBottom: 8 }}>
          <button className={view === 'short' ? 'primary' : ''} onClick={() => setView('short')} disabled={clip.short_status !== 'ready'}>Short (9:16)</button>
          <button className={view === 'original' ? 'primary' : ''} onClick={() => setView('original')}>Original (16:9)</button>
          {clip.short_status === 'making' && <span className="muted">Making the Short…</span>}
          {clip.short_status === 'failed' && <span style={{ color: 'var(--bad)' }}>Could not make the Short: {clip.short_note}</span>}
        </div>
      )}
      {showShort
        ? <video key="short" src={fileUrl(clip.short_path!, version)} controls autoPlay={false} style={{ display: 'block', margin: '0 auto', height: '62vh', width: 'auto', maxWidth: '100%' }} />
        : <video key="original" ref={video} src={fileUrl(clip.path, version)} controls autoPlay={false} />}
      {showShort && clip.short_note && <p className="muted" style={{ marginTop: 6 }}>Layout: {clip.short_note}</p>}
      <label>Title</label>
      <div className="row">
        <input value={title} onChange={(e) => setTitle(e.target.value)} style={{ flex: 1, width: 'auto' }} />
        <button onClick={() => onPatch(clip.id, { title })} disabled={title === clip.title}>Rename</button>
        <button onClick={() => copy('title', title)}>{copied === 'title' ? 'Copied' : 'Copy'}</button>
      </div>
      <label>Description</label>
      <textarea value={desc} onChange={(e) => setDesc(e.target.value)} rows={4} style={{ width: '100%', boxSizing: 'border-box', resize: 'vertical' }}
        placeholder={clip.short_status === 'making' ? 'Claude is writing the description…' : 'No description yet. Add a Claude API key on the Setup page to get one.'} />
      <div className="row">
        <button onClick={() => onPatch(clip.id, { description: desc })} disabled={desc === (clip.description ?? '')}>Save description</button>
        <button onClick={() => copy('desc', desc)} disabled={!desc}>{copied === 'desc' ? 'Copied' : 'Copy description'}</button>
        {clip.short_status && clip.short_status !== 'off' && clip.short_status !== 'making' && (
          <button onClick={remake} disabled={remaking} title="Make the Short again with the current title">{remaking ? 'Making…' : 'Remake Short'}</button>
        )}
      </div>
      {!showShort && <>
      <label>Trim ({len.toFixed(1)} s)</label>
      <div className="row">
        <button onClick={() => setIn(video.current?.currentTime ?? 0)}>Set start{inS != null ? ` (${inS.toFixed(1)} s)` : ''}</button>
        <button onClick={() => setOut(video.current?.currentTime ?? len)}>Set end{outS != null ? ` (${outS.toFixed(1)} s)` : ''}</button>
        <button className="primary" disabled={busy || (inS == null && outS == null)} onClick={trim}>{busy ? 'Trimming…' : 'Trim'}</button>
      </div>
      </>}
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
