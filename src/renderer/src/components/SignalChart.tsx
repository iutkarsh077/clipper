import type { SignalTick } from '@shared/types';

const W = 900;
const H = 170;
const PAD = 28;

/** Three lines over the last 300 s: trigger score (0–1), chat/min, mic dB over baseline. */
export function SignalChart({ ticks, threshold }: { ticks: SignalTick[]; threshold: number }) {
  if (ticks.length < 2) return <p className="muted">Signals appear here once you go live.</p>;
  const t1 = ticks[ticks.length - 1].ts;
  const t0 = t1 - 300_000;
  const x = (ts: number) => PAD + ((ts - t0) / 300_000) * (W - PAD * 2);
  const maxChat = Math.max(10, ...ticks.map((t) => t.chatPerMin));
  const y01 = (v: number) => H - PAD - Math.max(0, Math.min(1, v)) * (H - PAD * 2);
  const line = (f: (t: SignalTick) => number) => ticks.filter((t) => t.ts >= t0).map((t, i) => `${i ? 'L' : 'M'}${x(t.ts).toFixed(1)},${y01(f(t)).toFixed(1)}`).join('');
  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', height: 'auto' }} role="img" aria-label="Live signals">
      <line x1={PAD} x2={W - PAD} y1={y01(threshold)} y2={y01(threshold)} stroke="#ef6464" strokeDasharray="4 4" strokeWidth={1} />
      <text x={W - PAD} y={y01(threshold) - 4} fill="#ef6464" fontSize={11} textAnchor="end">trigger at {threshold}</text>
      <path d={line((t) => t.chatPerMin / maxChat)} fill="none" stroke="#46c37b" strokeWidth={1.5} />
      <path d={line((t) => t.micOverBaseline / 20)} fill="none" stroke="#e5b84a" strokeWidth={1.5} />
      <path d={line((t) => t.triggerScore)} fill="none" stroke="#7c9cff" strokeWidth={2} />
      <text x={PAD} y={14} fill="#7c9cff" fontSize={11}>trigger score</text>
      <text x={PAD + 90} y={14} fill="#46c37b" fontSize={11}>chat/min (max {Math.round(maxChat)})</text>
      <text x={PAD + 230} y={14} fill="#e5b84a" fontSize={11}>mic dB over normal (0–20)</text>
      <text x={PAD} y={H - 8} fill="#9aa3b2" fontSize={11}>-5 min</text>
      <text x={W - PAD} y={H - 8} fill="#9aa3b2" fontSize={11} textAnchor="end">now</text>
    </svg>
  );
}
