type Level = 'debug' | 'info' | 'warn' | 'error';
let sink: (level: Level, msg: string) => void = (level, msg) => {
  if (process.env.VITEST && level === 'debug') return;
  const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${msg}`;
  if (level === 'error' || level === 'warn') console.error(line); else console.log(line);
};
export function setLogSink(fn: typeof sink) { sink = fn; }
export const log = {
  debug: (m: string) => sink('debug', m),
  info: (m: string) => sink('info', m),
  warn: (m: string) => sink('warn', m),
  error: (m: string) => sink('error', m),
};
