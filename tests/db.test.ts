import { Db } from '../src/main/db/Db';
import type { ClipRow } from '../src/shared/types';

const clip = (id: string, over: Partial<ClipRow> = {}): ClipRow => ({
  id, session_id: 's1', candidate_id: 'c1', start_ts: 1000, end_ts: 21_000, path: `/c/${id}.mp4`, thumb_path: null,
  title: 'T', category: 'funny', score: 80, status: 'new', feedback: null, ...over,
});

describe('Db (design §6 tables)', () => {
  it('stores sessions and adds up their cost', () => {
    const db = new Db(':memory:');
    db.insertSession({ id: 's1', started_at: 1, model: 'claude-haiku-5-5' });
    db.addSessionCost('s1', 0.002);
    db.addSessionCost('s1', 0.003);
    db.setBroadcastId('s1', 'bc1');
    db.endSession('s1', 99);
    expect(db.getSession('s1')).toMatchObject({ ended_at: 99, youtube_broadcast_id: 'bc1' });
    expect(db.getSession('s1')!.cost_usd).toBeCloseTo(0.005);
    expect(db.listSessions().map((s) => s.id)).toEqual(['s1']);
  });

  it('records candidates and Claude\'s decision', () => {
    const db = new Db(':memory:');
    db.insertSession({ id: 's1', started_at: 1, model: 'm' });
    db.insertCandidate({ id: 'c1', session_id: 's1', window_start: 0, window_end: 60_000, reason: 'chat x4', decision_json: null, input_tokens: null, output_tokens: null, cost_usd: null, created_at: 45_000 });
    db.updateCandidateDecision('c1', '{"is_highlight":true}', 9000, 100, 0.001);
    expect(db.listCandidates('s1')[0]).toMatchObject({ decision_json: '{"is_highlight":true}', input_tokens: 9000, output_tokens: 100, cost_usd: 0.001 });
  });

  it('hides deleted clips and computes the keep rate of auto clips you reviewed', () => {
    const db = new Db(':memory:');
    db.insertSession({ id: 's1', started_at: 1, model: 'm' });
    db.insertClip(clip('a', { status: 'kept' }));
    db.insertClip(clip('b', { status: 'kept' }));
    db.insertClip(clip('c'));
    db.insertClip(clip('d'));
    db.updateClip('d', { status: 'deleted' });
    db.insertClip(clip('m', { candidate_id: null, status: 'kept' })); // manual clips don't count
    expect(db.listClips('s1').map((c) => c.id).sort()).toEqual(['a', 'b', 'c', 'm']);
    expect(db.keepRate('s1')).toEqual({ auto: 3, kept: 2, rate: 2 / 3 });
  });

  it('only updates known clip columns', () => {
    const db = new Db(':memory:');
    db.insertSession({ id: 's1', started_at: 1, model: 'm' });
    db.insertClip(clip('a'));
    const evil = { title: 'New', 'id = id; DROP TABLE clips; --': 'x' };
    const r = db.updateClip('a', evil as never);
    expect(r!.title).toBe('New');
    expect(db.listClips()).toHaveLength(1);
  });
});
