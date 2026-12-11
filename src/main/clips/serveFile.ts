import { createReadStream, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';

const TYPES: Record<string, string> = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.webm': 'video/webm',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
};

/** True when `full` is inside `root` (case-insensitive on Windows, where paths are). */
export function isInside(full: string, root: string, win = process.platform === 'win32'): boolean {
  const r = resolve(root) + sep;
  return win ? full.toLowerCase().startsWith(r.toLowerCase()) : full.startsWith(r);
}

/**
 * Parses a single-range "Range: bytes=a-b" header against a file of `size`
 * bytes. Returns null for no range, 'bad' for one that can't be served.
 */
export function parseRange(header: string | null, size: number): { start: number; end: number } | null | 'bad' {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return 'bad';
  let start: number, end: number;
  if (m[1] === '') { // last N bytes
    const n = Number(m[2]);
    if (n === 0) return 'bad';
    start = Math.max(0, size - n); end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return 'bad';
  return { start, end };
}

/**
 * Serves a clip file to the window's <video> and <img> over the clip://
 * scheme, only from inside `root` (the clips folder). Video players ask for
 * byte ranges ("Range: bytes=…") to start, seek and read the end of the file,
 * so this answers them with 206 Partial Content; Electron's own file fetch
 * ignores the Range header, which left clips unplayable or unseekable.
 */
export function serveClipFile(req: Request, root: string): Response {
  const p = new URL(req.url).searchParams.get('p') ?? '';
  const full = resolve(p);
  if (!p || !isInside(full, root)) return new Response('Not found', { status: 404 });
  let size: number;
  try {
    const st = statSync(full);
    if (!st.isFile()) return new Response('Not found', { status: 404 });
    size = st.size;
  } catch { return new Response('Not found', { status: 404 }); }

  const headers: Record<string, string> = {
    'Content-Type': TYPES[extname(full).toLowerCase()] ?? 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  };
  const range = parseRange(req.headers.get('range'), size);
  if (range === 'bad') return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } });
  const start = range?.start ?? 0;
  const end = range?.end ?? size - 1;
  headers['Content-Length'] = String(size === 0 ? 0 : end - start + 1);
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  const status = range ? 206 : 200;
  if (req.method === 'HEAD' || size === 0) return new Response(null, { status, headers });
  const body = Readable.toWeb(createReadStream(full, { start, end })) as unknown as ReadableStream<Uint8Array>;
  return new Response(body, { status, headers });
}
