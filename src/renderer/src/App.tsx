import { useEffect, useState } from 'react';
import type { StatusSnapshot } from '@shared/types';
import { api } from './lib';
import { Dashboard } from './pages/Dashboard';
import { ClipsPage } from './pages/Clips';
import { SetupPage } from './pages/Setup';

type Page = 'dashboard' | 'clips' | 'setup';
interface Banner { id: number; level: 'info' | 'warn' | 'error'; text: string; }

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

  // First run: send people to setup until OBS has connected once.
  useEffect(() => {
    if (status && status.obs !== 'connected' && !status.hasApiKey && page === 'dashboard') setPage('setup');
    // only on first status
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status === null]);

  return (
    <div className="app">
      <nav className="nav">
        <h1>Clipper</h1>
        <button className={page === 'dashboard' ? 'active' : ''} onClick={() => setPage('dashboard')}>Live</button>
        <button className={page === 'clips' ? 'active' : ''} onClick={() => setPage('clips')}>Clips</button>
        <button className={page === 'setup' ? 'active' : ''} onClick={() => setPage('setup')}>Setup</button>
      </nav>
      <main className="main">
        {banners.map((b) => (
          <div key={b.id} className={`banner ${b.level}`}>
            <span>{b.text}</span>
            <button onClick={() => setBanners((x) => x.filter((y) => y.id !== b.id))}>Dismiss</button>
          </div>
        ))}
        {page === 'dashboard' && <Dashboard status={status} onOpenSetup={() => setPage('setup')} />}
        {page === 'clips' && <ClipsPage />}
        {page === 'setup' && <SetupPage status={status} />}
      </main>
    </div>
  );
}
