/** Small line icons drawn for Clipper (24 px grid, 1.8 px stroke, current colour). */
const base = { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };

export const LiveIcon = () => (
  <svg {...base}><path d="M3 12h3.5l2.5-6 4 12 2.5-6H21" /></svg>
);

export const ClipsIcon = () => (
  <svg {...base}><rect x="3" y="5" width="18" height="14" rx="3" /><path d="M10 9.5v5l4.5-2.5z" fill="currentColor" stroke="none" /></svg>
);

export const SetupIcon = () => (
  <svg {...base}><path d="M4 7h9M17 7h3M4 17h3M11 17h9" /><circle cx="15" cy="7" r="2" /><circle cx="9" cy="17" r="2" /></svg>
);

/** The app mark: a play triangle cut by a diagonal, white on the accent tile. */
export const Mark = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden>
    <path d="M7 4.8v14.4c0 .9 1 1.5 1.8 1l11.3-7.2c.7-.5.7-1.5 0-2L8.8 3.8C8 3.3 7 3.9 7 4.8z" fill="#fff" />
    <path d="M3 17.5L21 7.5" stroke="rgba(255,90,31,.9)" strokeWidth="2.4" strokeLinecap="round" />
  </svg>
);
