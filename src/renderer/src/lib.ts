export const api = window.clipper;

/** URL the main process serves for a file inside the clips folder. */
export const fileUrl = (path: string, bust?: number) => `clip://file/?p=${encodeURIComponent(path)}${bust ? `&v=${bust}` : ''}`;

export const fmtTime = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
export const fmtDate = (ts: number) => new Date(ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
export const fmtUsd = (n: number) => `$${n < 0.1 ? n.toFixed(4) : n.toFixed(2)}`;
