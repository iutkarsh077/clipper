import type { SignalTick } from '@shared/types';

const W = 900;
const H = 190;
const PAD_X = 8;
const PAD_T = 14;
const PAD_B = 26;

const C = { score: '#ff5a1f', chat: '#18915a', mic: '#d49b12', line: 'rgba(60,38,18,.08)', text: '#9a8e84', threshold: '#8a7d72' };

/** Three lines over the last 300 s: trigger score (0–1), chat/min, mic dB over baseline. */
export function SignalChart({ ticks, threshold }: { ticks: SignalTick[]; threshold: number }) {
  if (ticks.length < 2) return <div className="empty">Signals appear here once you go live.</div>;
  const t1 = ticks[ticks.length - 1].ts;
  const t0 = t1 - 300_000;
  const x = (ts: number) => PAD_X + ((ts - t0) / 300_000) * (W - PAD_X * 2);
  const maxChat = Math.max(10, ...ticks.map((t) => t.chatPerMin));
  const y01 = (v: number) => H - PAD_B - Math.max(0, Math.min(1, v)) * (H - PAD_T - PAD_B);
  const shown = ticks.filter((t) => t.ts >= t0);
  const line = (f: (t: SignalTick) => number) => shown.map((t, i) => `${i ? 'L' : 'M'}${x(t.ts).toFixed(1)},${y01(f(t)).toFixed(1)}`).join('');
  const score = line((t) => t.triggerScore);
  const area = shown.length ? `${score}L${x(shown[shown.length - 1].ts).toFixed(1)},${H - PAD_B}L${x(shown[0].ts).toFixed(1)},${H - PAD_B}Z` : '';
  return (
    <>
      <div className="legend" style={{ marginBottom: 8 }}>
        <span><i style={{ background: C.score }} />Trigger score</span>
        <span><i style={{ background: C.chat }} />Chat per minute (max {Math.round(maxChat)})</span>
        <span><i style={{ background: C.mic }} />Mic dB over normal (0–20)</span>
        <span><i className="dash" />Trigger at {threshold}</span>
      </div>
      <div className="chart">
        <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', height: 'auto', display: 'block' }} role="img" aria-label="Live signals">
          <defs>
            <linearGradient id="scoreFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor={C.score} stopOpacity={0.22} />
              <stop offset="1" stopColor={C.score} stopOpacity={0} />
            </linearGradient>
          </defs>
          {[0, 0.25, 0.5, 0.75, 1].map((v) => <line key={v} x1={PAD_X} x2={W - PAD_X} y1={y01(v)} y2={y01(v)} stroke={C.line} strokeWidth={1} />)}
          <line x1={PAD_X} x2={W - PAD_X} y1={y01(threshold)} y2={y01(threshold)} stroke={C.threshold} strokeDasharray="4 5" strokeWidth={1.2} />
          <path d={line((t) => t.chatPerMin / maxChat)} fill="none" stroke={C.chat} strokeWidth={1.6} strokeLinejoin="round" opacity={0.85} />
          <path d={line((t) => t.micOverBaseline / 20)} fill="none" stroke={C.mic} strokeWidth={1.6} strokeLinejoin="round" opacity={0.85} />
          <path d={area} fill="url(#scoreFill)" />
          <path d={score} fill="none" stroke={C.score} strokeWidth={2.4} strokeLinejoin="round" strokeLinecap="round" />
          <text x={PAD_X} y={H - 6} fill={C.text} fontSize={11}>5 min ago</text>
          <text x={W - PAD_X} y={H - 6} fill={C.text} fontSize={11} textAnchor="end">now</text>
        </svg>
      </div>
    </>
  );
}
