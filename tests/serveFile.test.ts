import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveClipFile, parseRange, isInside } from '../src/main/clips/serveFile';

// The Clips page plays videos over clip://. Players start with "Range: bytes=0-"
// and seek with later ranges, so the answer has to be 206 with the right bytes.
describe('serving clip files to the video player', () => {
  const root = mkdtempSync(join(tmpdir(), 'clipper-serve-'));
  const clips = join(root, 'Clipper');
  mkdirSync(join(clips, 's1'), { recursive: true });
  const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));
  const file = join(clips, 's1', 'a.mp4');
  writeFileSync(file, bytes);
  writeFileSync(join(root, 'secret.txt'), 'no');
  const url = (p: string) => `clip://file/?p=${encodeURIComponent(p)}`;
  const get = (p: string, headers: Record<string, string> = {}, method = 'GET') => serveClipFile(new Request(url(p), { method, headers }), clips);

  it('answers the first range request with 206, the length and the right bytes', async () => {
    const r = get(file, { range: 'bytes=0-' });
    expect(r.status).toBe(206);
    expect(r.headers.get('content-type')).toBe('video/mp4');
    expect(r.headers.get('accept-ranges')).toBe('bytes');
    expect(r.headers.get('content-length')).toBe('1000');
    expect(r.headers.get('content-range')).toBe('bytes 0-999/1000');
    expect(Buffer.from(await r.arrayBuffer()).equals(bytes)).toBe(true);
  });

  it('serves a seek into the middle and the last bytes', async () => {
    const mid = get(file, { range: 'bytes=500-599' });
    expect(mid.status).toBe(206);
    expect(mid.headers.get('content-range')).toBe('bytes 500-599/1000');
    expect(Buffer.from(await mid.arrayBuffer()).equals(bytes.subarray(500, 600))).toBe(true);
    const tail = get(file, { range: 'bytes=-100' });
    expect(tail.headers.get('content-range')).toBe('bytes 900-999/1000');
    expect((await tail.arrayBuffer()).byteLength).toBe(100);
  });

  it('serves the whole file without a range, and HEAD with no body', async () => {
    const r = get(file);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-length')).toBe('1000');
    expect((await r.arrayBuffer()).byteLength).toBe(1000);
    const h = get(file, {}, 'HEAD');
    expect(h.status).toBe(200);
    expect(h.body).toBeNull();
  });

  it('refuses a range past the end', () => {
    const r = get(file, { range: 'bytes=5000-' });
    expect(r.status).toBe(416);
    expect(r.headers.get('content-range')).toBe('bytes */1000');
  });

  it('serves only files inside the clips folder', () => {
    expect(get(join(root, 'secret.txt')).status).toBe(404);
    expect(get(join(clips, '..', 'secret.txt')).status).toBe(404);
    expect(get(join(clips, 's1', 'missing.mp4')).status).toBe(404);
    expect(get(join(clips, 's1')).status).toBe(404);
    expect(get('').status).toBe(404);
  });

  it('handles paths with spaces, # and % in them', async () => {
    const odd = join(clips, 's1', 'clutch #1 100% win.mp4');
    writeFileSync(odd, 'abc');
    const r = get(odd, { range: 'bytes=0-' });
    expect(r.status).toBe(206);
    expect(await r.text()).toBe('abc');
  });

  it('parses ranges and compares Windows paths without case', () => {
    expect(parseRange(null, 10)).toBeNull();
    expect(parseRange('bytes=2-', 10)).toEqual({ start: 2, end: 9 });
    expect(parseRange('bytes=2-50', 10)).toEqual({ start: 2, end: 9 });
    expect(parseRange('bytes=-3', 10)).toEqual({ start: 7, end: 9 });
    expect(parseRange('bytes=8-2', 10)).toBe('bad');
    expect(parseRange('bytes=0-1,4-5', 10)).toBe('bad');
    expect(isInside('/a/Clipper/x.mp4', '/a/Clipper', false)).toBe(true);
    expect(isInside('/a/clipper/x.mp4', '/a/Clipper', false)).toBe(false);
    expect(isInside('/a/clipper/x.mp4', '/a/Clipper', true)).toBe(true);
    expect(isInside('/a/Clipper2/x.mp4', '/a/Clipper', true)).toBe(false);
  });
});
