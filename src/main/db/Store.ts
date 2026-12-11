import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ClipRow, SessionRow } from '@shared/types';

// Data model from design §6 (sessions, candidates, clips), kept in one JSON
// file in Clipper's app-data folder on the user's PC (clipper-data.json). Clip videos and
// thumbnails stay as files in the clips folder; this file holds only their
// paths, titles and review state.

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

export type ClipPatch = Partial<Pick<ClipRow, 'title' | 'status' | 'feedback' | 'path' | 'thumb_path' | 'start_ts' | 'end_ts' | 'description' | 'short_path' | 'short_status' | 'short_note' | 'short_style'>>;

/** The few collection operations this app uses (Mongo-style filters, kept in memory). */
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

const CLIP_FIELDS = ['title', 'status', 'feedback', 'path', 'thumb_path', 'start_ts', 'end_ts', 'description', 'short_path', 'short_status', 'short_note', 'short_style'] as const;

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
    /** 'file' when saved to clipper-data.json, 'memory' when nothing is saved after the app closes (tests). */
    readonly kind: 'file' | 'memory',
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

// --- in-memory collections (tests), and the same saved to a file (the app)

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
  protected docs = new Map<string, T>();
  /** Every document, for saving. */
  all(): T[] { return [...this.docs.values()]; }
  /** Fills an empty collection from saved documents. */
  load(docs: T[]) { for (const d of docs) if (d && typeof d._id === 'string') this.docs.set(d._id, d); }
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

/** A collection that asks its file to be saved after every change. */
class FileCollection<T extends { _id: string }> extends MemoryCollection<T> {
  constructor(private db: FileDb) { super(); }
  override insertOne(doc: T) {
    return this.db.track((async () => { await super.insertOne(doc); await this.db.saveSoon(); })());
  }
  override updateOne(filter: { _id: string }, update: { $set?: Partial<T>; $inc?: Partial<Record<keyof T, number>> }) {
    return this.db.track((async () => {
      if (!this.docs.has(filter._id)) return;
      await super.updateOne(filter, update);
      await this.db.saveSoon();
    })());
  }
}

interface SavedFile { version: 1; sessions: SessionDoc[]; candidates: CandidateDoc[]; clips: ClipDoc[] }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Keeps sessions, candidates and clips in one JSON file. Each change is saved
 * by writing a temp file next to it and renaming it over the old one, so a
 * crash or power cut mid-save leaves the previous version whole. Changes that
 * arrive while a save is running are saved together right after it.
 */
export class FileDb {
  readonly sessions: FileCollection<SessionDoc>;
  readonly candidates: FileCollection<CandidateDoc>;
  readonly clips: FileCollection<ClipDoc>;
  /** Set when the file couldn't be read at start; shown to the user. */
  readonly problem?: string;
  private next: Promise<void> | null = null;
  private last: Promise<void> = Promise.resolve();
  private inFlight = new Set<Promise<unknown>>();

  constructor(readonly file: string, private renameRetries = 5) {
    this.sessions = new FileCollection(this);
    this.candidates = new FileCollection(this);
    this.clips = new FileCollection(this);
    if (!existsSync(file)) return;
    try {
      const data = JSON.parse(readFileSync(file, 'utf8')) as Partial<SavedFile>;
      if (!data || typeof data !== 'object') throw new Error('not a Clipper data file');
      this.sessions.load(Array.isArray(data.sessions) ? data.sessions : []);
      this.candidates.load(Array.isArray(data.candidates) ? data.candidates : []);
      this.clips.load(Array.isArray(data.clips) ? data.clips : []);
    } catch (e) {
      // Keep the unreadable file for the user instead of writing over it.
      const kept = file.replace(/\.json$/, '') + `.unreadable-${Date.now()}.json`;
      try { mkdirSync(dirname(file), { recursive: true }); renameSync(file, kept); } catch { /* left in place */ }
      this.problem = `The saved clip list couldn't be read (${(e as Error).message}), so it starts empty. Your clip videos are still in your clips folder, and the old list file was kept as ${kept}.`;
    }
  }

  /** Saves soon; resolves once a save that includes every change so far has finished. */
  saveSoon(): Promise<void> {
    if (!this.next) {
      const run = this.last.then(() => { this.next = null; return this.writeNow(); });
      this.next = run;
      this.last = run.catch(() => undefined);
    }
    return this.next;
  }

  /** Remembers a change until it is saved, so flush() can wait for it. */
  track<R>(p: Promise<R>): Promise<R> {
    this.inFlight.add(p);
    const forget = () => { this.inFlight.delete(p); };
    p.then(forget, forget);
    return p;
  }

  /** Waits until every change made so far is saved (call before the app quits). */
  async flush(): Promise<void> {
    while (this.inFlight.size) await Promise.allSettled([...this.inFlight]);
    await this.last;
  }

  private async writeNow() {
    const data: SavedFile = { version: 1, sessions: this.sessions.all(), candidates: this.candidates.all(), clips: this.clips.all() };
    const tmp = `${this.file}.tmp`;
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(tmp, JSON.stringify(data));
    // Windows can briefly lock a file that antivirus or a backup tool is reading.
    for (let i = 0; ; i++) {
      try { await rename(tmp, this.file); return; } catch (e) {
        if (i >= this.renameRetries) throw e;
        await sleep(50 * (i + 1));
      }
    }
  }
}

/** The app's store: everything in one file on this PC. */
export function fileStore(file: string): { store: Store; problem?: string } {
  const f = new FileDb(file);
  return { store: new Store(f.sessions, f.candidates, f.clips, 'file', () => f.flush()), problem: f.problem };
}
