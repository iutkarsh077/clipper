import { mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryStore, fileStore, FileDb, Store } from '../src/main/db/Store';
import { SettingsStore, defaultSettings } from '../src/main/settings/Settings';
import type { ClipRow } from '../src/shared/types';

const clip = (id: string, over: Partial<ClipRow> = {}): ClipRow => ({
  id, session_id: 's1', candidate_id: 'c1', start_ts: 1000, end_ts: 21_000, path: `/c/${id}.mp4`, thumb_path: null,
  title: 'T', category: 'funny', score: 80, status: 'new', feedback: null, ...over,
});

describe('Store (design §6 data: sessions, candidates, clips)', () => {
  it('stores sessions and adds up their cost', async () => {
    const db = memoryStore();
    await db.insertSession({ id: 's1', started_at: 1, model: 'claude-haiku-5-5' });
    await db.insertSession({ id: 's2', started_at: 5, model: 'claude-haiku-5-5' });
    await db.addSessionCost('s1', 0.002);
    await db.addSessionCost('s1', 0.003);
    await db.setBroadcastId('s1', 'bc1');
    await db.endSession('s1', 99);
    expect(await db.getSession('s1')).toMatchObject({ id: 's1', ended_at: 99, youtube_broadcast_id: 'bc1' });
    expect((await db.getSession('s1'))!.cost_usd).toBeCloseTo(0.005);
    expect((await db.getSession('s2'))).toMatchObject({ ended_at: null, cost_usd: 0 });
    expect((await db.listSessions()).map((s) => s.id)).toEqual(['s2', 's1']); // newest first
  });

  it("records candidates and Claude's decision", async () => {
    const db = memoryStore();
    await db.insertCandidate({ id: 'c2', session_id: 's1', window_start: 0, window_end: 60_000, reason: 'sweep', decision_json: null, input_tokens: null, output_tokens: null, cost_usd: null, created_at: 90_000 });
    await db.insertCandidate({ id: 'c1', session_id: 's1', window_start: 0, window_end: 60_000, reason: 'chat x4', decision_json: null, input_tokens: null, output_tokens: null, cost_usd: null, created_at: 45_000 });
    await db.updateCandidateDecision('c1', '{"is_highlight":true}', 9000, 100, 0.001);
    const list = await db.listCandidates('s1');
    expect(list.map((c) => c.id)).toEqual(['c1', 'c2']);
    expect(list[0]).toMatchObject({ decision_json: '{"is_highlight":true}', input_tokens: 9000, output_tokens: 100, cost_usd: 0.001 });
  });

  it('hides deleted clips and computes the keep rate of auto clips you reviewed', async () => {
    const db = memoryStore();
    await db.insertClip(clip('a', { status: 'kept', start_ts: 3000 }));
    await db.insertClip(clip('b', { status: 'kept', start_ts: 1000 }));
    await db.insertClip(clip('c', { start_ts: 2000 }));
    await db.insertClip(clip('d'));
    await db.insertClip(clip('x', { session_id: 's2', status: 'deleted' }));
    await db.updateClip('d', { status: 'deleted' });
    await db.insertClip(clip('m', { candidate_id: null, status: 'kept', start_ts: 500 })); // manual clips don't count
    expect((await db.listClips('s1')).map((c) => c.id)).toEqual(['a', 'c', 'b', 'm']);
    expect(await db.keepRate('s1')).toEqual({ auto: 3, kept: 2, rate: 2 / 3 });
    expect(await db.keepRate()).toEqual({ auto: 4, kept: 2, rate: 2 / 4 });
    expect(await db.keepRate('none')).toEqual({ auto: 0, kept: 0, rate: 0 });
  });

  it('only updates known clip fields', async () => {
    const db = memoryStore();
    await db.insertClip(clip('a'));
    const evil = { title: 'New', session_id: 'other', $where: 'x', path: '/c/a2.mp4' };
    const r = await db.updateClip('a', evil as never);
    expect(r).toMatchObject({ title: 'New', session_id: 's1', path: '/c/a2.mp4' });
    expect(Object.keys(r!)).not.toContain('$where');
  });

});

describe('the clip list saved in one file on this PC', () => {
  const dir = () => mkdtempSync(join(tmpdir(), 'clipper-db-'));

  it('keeps sessions, candidates, clips and reviews after a restart', async () => {
    const file = join(dir(), 'Clipper', 'clipper-data.json');
    const { store: db, problem } = fileStore(file);
    expect(problem).toBeUndefined();
    expect(db.kind).toBe('file');
    await db.insertSession({ id: 's1', started_at: 1, model: 'claude-haiku-5-5' });
    await db.addSessionCost('s1', 0.002);
    await db.addSessionCost('s1', 0.003);
    await db.endSession('s1', 99);
    await db.insertCandidate({ id: 'c1', session_id: 's1', window_start: 0, window_end: 60_000, reason: 'chat x4', decision_json: null, input_tokens: null, output_tokens: null, cost_usd: null, created_at: 45_000 });
    await db.updateCandidateDecision('c1', '{"is_highlight":true}', 9000, 100, 0.001);
    await db.insertClip(clip('a', { start_ts: 3000 }));
    await db.insertClip(clip('b', { start_ts: 1000 }));
    await db.updateClip('a', { status: 'kept', title: 'Clutch 1v3', description: 'Last circle. #shorts', short_status: 'ready', short_style: { layout: 'stack', crop_x: 0.5, facecam: { x: 0.7, y: 0.7, w: 0.3, h: 0.3 } } });
    await db.updateClip('b', { status: 'deleted' });
    await db.close();

    // "Restart": a new store reads the same file.
    const { store: again, problem: p2 } = fileStore(file);
    expect(p2).toBeUndefined();
    expect(await again.getSession('s1')).toMatchObject({ ended_at: 99, model: 'claude-haiku-5-5' });
    expect((await again.getSession('s1'))!.cost_usd).toBeCloseTo(0.005);
    expect((await again.listCandidates('s1'))[0]).toMatchObject({ decision_json: '{"is_highlight":true}', input_tokens: 9000 });
    const clips = await again.listClips('s1');
    expect(clips.map((c) => c.id)).toEqual(['a']); // the deleted one stays hidden
    expect(clips[0]).toMatchObject({ title: 'Clutch 1v3', description: 'Last circle. #shorts', status: 'kept', short_status: 'ready', short_style: { layout: 'stack' } });
    expect(await again.keepRate('s1')).toEqual({ auto: 2, kept: 1, rate: 0.5 });
    // and keeps working
    await again.insertClip(clip('c'));
    await again.close();
    expect((await fileStore(file).store.listClips()).map((c) => c.id).sort()).toEqual(['a', 'c']);
  });

  it('saves through a temp file and leaves no temp file behind', async () => {
    const d = dir();
    const file = join(d, 'clipper-data.json');
    const { store: db } = fileStore(file);
    // Many changes at once: each resolves only after a save that includes it.
    await Promise.all(Array.from({ length: 40 }, (_, i) => db.insertClip(clip(`k${i}`, { start_ts: i }))));
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    expect(saved.version).toBe(1);
    expect(saved.clips).toHaveLength(40);
    expect(saved.clips[0]).toHaveProperty('_id');
    expect(readdirSync(d)).toEqual(['clipper-data.json']);
  });

  it('close() waits for the last save, so nothing is lost on quit', async () => {
    const file = join(dir(), 'clipper-data.json');
    const { store: db } = fileStore(file);
    void db.insertClip(clip('late'));
    void db.updateClip('late', { title: 'Saved on quit' });
    await db.close();
    expect((await fileStore(file).store.getClip('late'))?.title).toBe('Saved on quit');
  });

  it('ignores a half-written temp file left by a crash', async () => {
    const file = join(dir(), 'clipper-data.json');
    const { store: db } = fileStore(file);
    await db.insertClip(clip('a'));
    writeFileSync(`${file}.tmp`, '{"version":1,"clips":[{"_id":"tr');
    const { store: again, problem } = fileStore(file);
    expect(problem).toBeUndefined();
    expect((await again.listClips()).map((c) => c.id)).toEqual(['a']);
    await again.insertClip(clip('b'));
    expect(existsSync(`${file}.tmp`)).toBe(false);
  });

  it('keeps an unreadable file aside and starts an empty list', async () => {
    const d = dir();
    const file = join(d, 'clipper-data.json');
    writeFileSync(file, 'not json');
    const { store: db, problem } = fileStore(file);
    expect(problem).toMatch(/couldn't be read/);
    expect(await db.listClips()).toEqual([]);
    const kept = readdirSync(d).find((f) => f.startsWith('clipper-data.unreadable-'));
    expect(kept).toBeDefined();
    expect(readFileSync(join(d, kept!), 'utf8')).toBe('not json');
    await db.insertClip(clip('a'));
    expect(JSON.parse(readFileSync(file, 'utf8')).clips).toHaveLength(1);
  });

  it('reports a failed save so the app can warn, and saves again later', async () => {
    const d = dir();
    const blocker = join(d, 'not-a-folder');
    writeFileSync(blocker, 'x');
    const f = new FileDb(join(blocker, 'clipper-data.json'), 0);
    const db = new Store(f.sessions, f.candidates, f.clips, 'file', () => f.flush());
    await expect(db.insertClip(clip('a'))).rejects.toThrow();
    expect(await db.getClip('a')).toMatchObject({ id: 'a' }); // still in the list while Clipper runs
    await db.close();
  });

  it('drops the old MongoDB setting from settings.json', () => {
    const file = join(dir(), 'settings.json');
    writeFileSync(file, JSON.stringify({ setupVersion: 2, mongoUrl: 'mongodb://127.0.0.1:27017/clipper', youtubeLink: 'https://www.youtube.com/@me' }));
    const s = new SettingsStore(file, defaultSettings('/home/me', '/tmp'));
    expect(s.get()).not.toHaveProperty('mongoUrl');
    expect(s.get().youtubeLink).toBe('https://www.youtube.com/@me');
  });
});
