import { useEffect, useState, type ReactElement } from 'react';
import type { StatusSnapshot } from '@shared/types';
import { api } from './lib';
import { Dashboard } from './pages/Dashboard';
import { ClipsPage } from './pages/Clips';
import { SetupPage } from './pages/Setup';
import { ClipsIcon, LiveIcon, Mark, SetupIcon } from './components/Icons';

type Page = 'dashboard' | 'clips' | 'setup';
interface Banner { id: number; level: 'info' | 'warn' | 'error'; text: string; }

const PAGES: { id: Page; label: string; icon: () => ReactElement; title: string; sub: string }[] = [
  { id: 'dashboard', label: 'Live', icon: LiveIcon, title: 'Live', sub: 'Watch the stream, see what Clipper picks, and clip by hand.' },
  { id: 'clips', label: 'Clips', icon: ClipsIcon, title: 'Clips', sub: 'Review, trim and keep the best moments.' },
  { id: 'setup', label: 'Setup', icon: SetupIcon, title: 'Setup', sub: 'A channel link and a Claude API key are all Clipper needs.' },
];

/** One line in the sidebar on what Clipper is doing right now. */
function liveLine(s: StatusSnapshot | null): { tone: 'ok' | 'warn' | 'bad' | ''; label: string; sub: string } {
  if (!s) return { tone: '', label: 'Starting…', sub: '' };
  if (s.source === 'link') {
    const st = s.link?.state ?? 'off';
    if (st === 'recording') return { tone: 'ok', label: 'Recording', sub: s.link?.title ?? 'Live now' };
    if (st === 'error') return { tone: 'bad', label: 'Link error', sub: s.link?.detail ?? '' };
    if (st === 'reconnecting') return { tone: 'warn', label: 'Reconnecting', sub: s.link?.detail ?? '' };
    if (st === 'waiting' || st === 'checking') return { tone: '', label: 'Waiting for live', sub: s.captureOn ? 'Checking the link every minute' : 'Stopped' };
    return { tone: '', label: 'Not recording', sub: s.captureOn ? '' : 'Stopped' };
  }
  if (s.streaming) return { tone: 'ok', label: 'Live', sub: s.replayBuffer ? 'Replay Buffer on' : 'Replay Buffer off' };
  return { tone: s.obs === 'connected' ? '' : 'warn', label: s.obs === 'connected' ? 'Not streaming' : `OBS ${s.obs}`, sub: '' };
}

export function App() {
  const [page, setPage] = useState<Page>('dashboard');
  const [status, setStatus] = useState<StatusSnapshot | null>(null);
  const [banners, setBanners] = useState<Banner[]>([]);

  useEffect(() => {
    void api.getStatus().then(setStatus);
    const off1 = api.on('status', setStatus);
    let n = 0;
    const off2 = api.on('banner', (b) => {
      const id = ++n;
      setBanners((x) => [...x.filter((y) => y.text !== b.text), { id, ...b }].slice(-3));
      if (b.level === 'info') setTimeout(() => setBanners((x) => x.filter((y) => y.id !== id)), 4000);
    });
    return () => { off1(); off2(); };
  }, []);

  // First run: send people to Setup until a Claude key is saved.
  useEffect(() => {
    if (status && !status.hasApiKey && page === 'dashboard') setPage('setup');
    // only on first status
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status === null]);

  const cur = PAGES.find((p) => p.id === page)!;
  const live = liveLine(status);

  return (
    <div className="app">
      <nav className="nav">
        <div className="brand"><div className="mark"><Mark /></div><h1>Clipper</h1></div>
        {PAGES.map((p) => (
          <button key={p.id} className={page === p.id ? 'active' : ''} onClick={() => setPage(p.id)}><p.icon />{p.label}</button>
        ))}
        <div className="nav-foot">
          <div className="row"><span className={`dot ${live.tone}`} />{live.label}</div>
          {live.sub && <div className="sub" title={live.sub}>{live.sub}</div>}
        </div>
      </nav>
      <main className="main" key={page}>
        <div className="page">
          <header className="page-head">
            <div>
              <h1>{cur.title}</h1>
              <p>{cur.sub}</p>
            </div>
          </header>
          {banners.map((b) => (
            <div key={b.id} className={`banner ${b.level}`}>
              <span>{b.text}</span>
              <button className="ghost" onClick={() => setBanners((x) => x.filter((y) => y.id !== b.id))}>Dismiss</button>
            </div>
          ))}
          {page === 'dashboard' && <Dashboard status={status} onOpenSetup={() => setPage('setup')} />}
          {page === 'clips' && <ClipsPage />}
          {page === 'setup' && <SetupPage status={status} />}
        </div>
      </main>
    </div>
  );
}
