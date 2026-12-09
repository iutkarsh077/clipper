import { memoryStore, redactMongoUrl, connectMongo, Store, MemoryCollection } from '../src/main/db/Store';
import type { ClipRow } from '../src/shared/types';

const clip = (id: string, over: Partial<ClipRow> = {}): ClipRow => ({
  id, session_id: 's1', candidate_id: 'c1', start_ts: 1000, end_ts: 21_000, path: `/c/${id}.mp4`, thumb_path: null,
  title: 'T', category: 'funny', score: 80, status: 'new', feedback: null, ...over,
});

describe('Store (design §6 data in MongoDB collections)', () => {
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

  it('sends MongoDB driver calls in the shapes the driver expects', async () => {
    const calls: { op: string; args: unknown[] }[] = [];
    const rec = <T extends { _id: string }>() => {
      const inner = new MemoryCollection<T>();
      return new Proxy(inner, {
        get(t, prop: string) {
          const v = (t as unknown as Record<string, unknown>)[prop];
          if (typeof v !== 'function') return v;
          return (...args: unknown[]) => { calls.push({ op: prop, args }); return (v as (...a: unknown[]) => unknown).apply(t, args); };
        },
      });
    };
    const db = new Store(rec(), rec(), rec(), 'mongo');
    await db.insertClip(clip('a'));
    await db.updateClip('a', { status: 'kept' });
    await db.listClips();
    await db.addSessionCost('s1', 0.5);
    expect(calls.find((c) => c.op === 'insertOne')!.args[0]).toMatchObject({ _id: 'a', session_id: 's1' });
    expect(calls.find((c) => c.op === 'insertOne')!.args[0]).not.toHaveProperty('id');
    expect(calls.find((c) => c.op === 'updateOne')!.args).toEqual([{ _id: 'a' }, { $set: { status: 'kept' } }]);
    expect(calls.find((c) => c.op === 'find')!.args).toEqual([{ status: { $ne: 'deleted' } }, { sort: { start_ts: -1 }, limit: 500 }]);
    expect(calls.filter((c) => c.op === 'updateOne')[1].args).toEqual([{ _id: 's1' }, { $inc: { cost_usd: 0.5 } }]);
  });

  it('hides the password in a connection string', () => {
    expect(redactMongoUrl('mongodb+srv://me:s3cret@cluster0.example.net/clipper')).toBe('mongodb+srv://me:***@cluster0.example.net/clipper');
    expect(redactMongoUrl('mongodb://127.0.0.1:27017/clipper')).toBe('mongodb://127.0.0.1:27017/clipper');
  });

  it('gives up quickly when no MongoDB server is running', async () => {
    const t0 = Date.now();
    await expect(connectMongo('mongodb://127.0.0.1:1/clipper', 500)).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});
