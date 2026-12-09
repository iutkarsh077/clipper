import type { ClipRow, SessionRow } from '@shared/types';

// Data model from design §6 (sessions, candidates, clips), kept in MongoDB.
// Clip videos and thumbnails stay as files on the user's PC; the database
// holds only their paths and review state.

export interface CandidateRecord {
  id: string;
  session_id: string;
  window_start: number;
  window_end: number;
  reason: string;
  decision_json: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number | null;
  created_at: number;
}

export type ClipPatch = Partial<Pick<ClipRow, 'title' | 'status' | 'feedback' | 'path' | 'thumb_path' | 'start_ts' | 'end_ts' | 'description' | 'short_path' | 'short_status' | 'short_note' | 'short_style' | 'captions'>>;

/** The subset of a MongoDB collection this app uses (lets tests run without a server). */
export interface CollectionLike<T extends { _id: string }> {
  insertOne(doc: T): Promise<unknown>;
  updateOne(filter: { _id: string }, update: { $set?: Partial<T>; $inc?: Partial<Record<keyof T, number>> }): Promise<unknown>;
  findOne(filter: { _id: string }): Promise<T | null>;
  find(filter: Filter, opts?: { sort?: Record<string, 1 | -1>; limit?: number }): { toArray(): Promise<T[]> };
  countDocuments(filter: Filter): Promise<number>;
  createIndex?(spec: Record<string, 1 | -1>): Promise<unknown>;
}
export type Filter = Record<string, unknown>;

type SessionDoc = Omit<SessionRow, 'id'> & { _id: string };
type CandidateDoc = Omit<CandidateRecord, 'id'> & { _id: string };
type ClipDoc = Omit<ClipRow, 'id'> & { _id: string };

const CLIP_FIELDS = ['title', 'status', 'feedback', 'path', 'thumb_path', 'start_ts', 'end_ts', 'description', 'short_path', 'short_status', 'short_note', 'short_style', 'captions'] as const;

function toRow<T extends { _id: string }>(d: T | null): (Omit<T, '_id'> & { id: string }) | undefined {
  if (!d) return undefined;
  const { _id, ...rest } = d;
  return { id: _id, ...rest };
}
function toDoc<T extends { id: string }>(r: T): Omit<T, 'id'> & { _id: string } {
  const { id, ...rest } = r;
  return { _id: id, ...rest };
}

export class Store {
  constructor(
    private sessions: CollectionLike<SessionDoc>,
    private candidates: CollectionLike<CandidateDoc>,
    private clips: CollectionLike<ClipDoc>,
    /** 'mongo' when backed by a MongoDB server, 'memory' when nothing is saved after the app closes. */
    readonly kind: 'mongo' | 'memory',
    private onClose: () => Promise<void> = async () => undefined,
  ) {}

  async init() {
    await this.clips.createIndex?.({ session_id: 1, start_ts: -1 });
    await this.candidates.createIndex?.({ session_id: 1, created_at: 1 });
    await this.sessions.createIndex?.({ started_at: -1 });
  }
  close() { return this.onClose(); }

  // sessions
  async insertSession(s: Pick<SessionRow, 'id' | 'started_at' | 'model'>) {
    await this.sessions.insertOne({ _id: s.id, started_at: s.started_at, ended_at: null, model: s.model, youtube_broadcast_id: null, cost_usd: 0 });
  }
  async endSession(id: string, endedAt: number) { await this.sessions.updateOne({ _id: id }, { $set: { ended_at: endedAt } }); }
  async setBroadcastId(id: string, broadcastId: string) { await this.sessions.updateOne({ _id: id }, { $set: { youtube_broadcast_id: broadcastId } }); }
  async addSessionCost(id: string, usd: number) { await this.sessions.updateOne({ _id: id }, { $inc: { cost_usd: usd } }); }
  async getSession(id: string): Promise<SessionRow | undefined> { return toRow(await this.sessions.findOne({ _id: id })); }
  async listSessions(limit = 100): Promise<SessionRow[]> {
    return (await this.sessions.find({}, { sort: { started_at: -1 }, limit }).toArray()).map((d) => toRow(d)!);
  }

  // candidates
  async insertCandidate(c: CandidateRecord) { await this.candidates.insertOne(toDoc(c)); }
  async updateCandidateDecision(id: string, decisionJson: string, inputTokens: number, outputTokens: number, costUsd: number) {
    await this.candidates.updateOne({ _id: id }, { $set: { decision_json: decisionJson, input_tokens: inputTokens, output_tokens: outputTokens, cost_usd: costUsd } });
  }
  async listCandidates(sessionId: string): Promise<CandidateRecord[]> {
    return (await this.candidates.find({ session_id: sessionId }, { sort: { created_at: 1 } }).toArray()).map((d) => toRow(d)!);
  }

  // clips
  async insertClip(c: ClipRow) { await this.clips.insertOne(toDoc(c)); }
  async getClip(id: string): Promise<ClipRow | undefined> { return toRow(await this.clips.findOne({ _id: id })); }
  async listClips(sessionId?: string): Promise<ClipRow[]> {
    const filter: Filter = { status: { $ne: 'deleted' } };
    if (sessionId) filter.session_id = sessionId;
    return (await this.clips.find(filter, { sort: { start_ts: -1 }, limit: sessionId ? 0 : 500 }).toArray()).map((d) => toRow(d)!);
  }
  async updateClip(id: string, patch: ClipPatch): Promise<ClipRow | undefined> {
    // Only known fields: the patch can come from the renderer over IPC.
    const set: Record<string, unknown> = {};
    for (const k of CLIP_FIELDS) if (Object.prototype.hasOwnProperty.call(patch, k)) set[k] = patch[k];
    if (Object.keys(set).length) await this.clips.updateOne({ _id: id }, { $set: set as Partial<ClipDoc> });
    return this.getClip(id);
  }
  /** Share of judged auto clips marked kept: the M3 "done when" metric. */
  async keepRate(sessionId?: string): Promise<{ auto: number; kept: number; rate: number }> {
    const base: Filter = { candidate_id: { $ne: null }, status: { $ne: 'new' } };
    if (sessionId) base.session_id = sessionId;
    const auto = await this.clips.countDocuments(base);
    const kept = await this.clips.countDocuments({ ...base, status: 'kept' });
    return { auto, kept, rate: auto ? kept / auto : 0 };
  }
}

// --- in-memory backend (tests, and the fallback when MongoDB can't be reached)

function matches(doc: Record<string, unknown>, filter: Filter): boolean {
  for (const [k, cond] of Object.entries(filter)) {
    const v = doc[k] ?? null;
    if (cond && typeof cond === 'object' && '$ne' in (cond as object)) {
      if (v === ((cond as { $ne: unknown }).$ne ?? null)) return false;
    } else if (v !== cond) return false;
  }
  return true;
}

export class MemoryCollection<T extends { _id: string }> implements CollectionLike<T> {
  private docs = new Map<string, T>();
  async insertOne(doc: T) {
    if (this.docs.has(doc._id)) throw new Error(`duplicate key ${doc._id}`);
    this.docs.set(doc._id, structuredClone(doc));
  }
  async updateOne(filter: { _id: string }, update: { $set?: Partial<T>; $inc?: Partial<Record<keyof T, number>> }) {
    const d = this.docs.get(filter._id) as Record<string, unknown> | undefined;
    if (!d) return;
    Object.assign(d, structuredClone(update.$set ?? {}));
    for (const [k, n] of Object.entries(update.$inc ?? {})) d[k] = ((d[k] as number) ?? 0) + (n as number);
  }
  async findOne(filter: { _id: string }) { const d = this.docs.get(filter._id); return d ? structuredClone(d) : null; }
  find(filter: Filter, opts: { sort?: Record<string, 1 | -1>; limit?: number } = {}) {
    let out = [...this.docs.values()].filter((d) => matches(d as Record<string, unknown>, filter));
    const sort = Object.entries(opts.sort ?? {});
    if (sort.length) out.sort((a, b) => {
      for (const [k, dir] of sort) {
        const x = (a as unknown as Record<string, number>)[k], y = (b as unknown as Record<string, number>)[k];
        if (x !== y) return (x < y ? -1 : 1) * dir;
      }
      return 0;
    });
    if (opts.limit) out = out.slice(0, opts.limit);
    return { toArray: async () => out.map((d) => structuredClone(d)) };
  }
  async countDocuments(filter: Filter) { return [...this.docs.values()].filter((d) => matches(d as Record<string, unknown>, filter)).length; }
}

export function memoryStore(): Store {
  return new Store(new MemoryCollection(), new MemoryCollection(), new MemoryCollection(), 'memory');
}

/** Hides a password in a connection string before it is shown or logged. */
export function redactMongoUrl(url: string): string {
  return url.replace(/\/\/([^:/@]+):([^@]*)@/, '//$1:***@');
}

/**
 * Connects to MongoDB (default mongodb://127.0.0.1:27017/clipper). The
 * database name comes from the URL path, or "clipper" when it has none.
 */
export async function connectMongo(url: string, timeoutMs = 4000): Promise<Store> {
  const { MongoClient } = await import('mongodb');
  const client = new MongoClient(url, { serverSelectionTimeoutMS: timeoutMs, connectTimeoutMS: timeoutMs, appName: 'Clipper' });
  await client.connect();
  const db = client.db(); // uses the URL's database, or "test" if none
  const dbName = db.databaseName === 'test' && !/\/test(\?|$)/.test(url) ? 'clipper' : db.databaseName;
  const d = client.db(dbName);
  const store = new Store(
    d.collection('sessions') as unknown as CollectionLike<SessionDoc>,
    d.collection('candidates') as unknown as CollectionLike<CandidateDoc>,
    d.collection('clips') as unknown as CollectionLike<ClipDoc>,
    'mongo',
    () => client.close(),
  );
  await store.init();
  return store;
}
