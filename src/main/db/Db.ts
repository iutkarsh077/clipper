import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ClipRow, SessionRow } from '@shared/types';

// Schema from design §6, plus an index or two.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions  (id TEXT PRIMARY KEY, started_at INTEGER, ended_at INTEGER,
                        model TEXT, youtube_broadcast_id TEXT, cost_usd REAL DEFAULT 0);
CREATE TABLE IF NOT EXISTS candidates(id TEXT PRIMARY KEY, session_id TEXT, window_start INTEGER, window_end INTEGER,
                        reason TEXT, decision_json TEXT, input_tokens INTEGER, output_tokens INTEGER,
                        cost_usd REAL, created_at INTEGER);
CREATE TABLE IF NOT EXISTS clips     (id TEXT PRIMARY KEY, session_id TEXT, candidate_id TEXT, start_ts INTEGER, end_ts INTEGER,
                        path TEXT, thumb_path TEXT, title TEXT, category TEXT, score INTEGER,
                        status TEXT CHECK (status IN ('new','kept','deleted')), feedback INTEGER);
CREATE INDEX IF NOT EXISTS clips_session ON clips(session_id);
CREATE INDEX IF NOT EXISTS candidates_session ON candidates(session_id);
`;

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

export class Db {
  readonly sql: Database.Database;

  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.sql = new Database(file);
    this.sql.pragma('journal_mode = WAL');
    this.sql.exec(SCHEMA);
  }

  close() { this.sql.close(); }

  // sessions
  insertSession(s: Pick<SessionRow, 'id' | 'started_at' | 'model'>) {
    this.sql.prepare('INSERT INTO sessions (id, started_at, model, cost_usd) VALUES (?, ?, ?, 0)').run(s.id, s.started_at, s.model);
  }
  endSession(id: string, endedAt: number) {
    this.sql.prepare('UPDATE sessions SET ended_at = ? WHERE id = ?').run(endedAt, id);
  }
  setBroadcastId(id: string, broadcastId: string) {
    this.sql.prepare('UPDATE sessions SET youtube_broadcast_id = ? WHERE id = ?').run(broadcastId, id);
  }
  addSessionCost(id: string, usd: number) {
    this.sql.prepare('UPDATE sessions SET cost_usd = cost_usd + ? WHERE id = ?').run(usd, id);
  }
  getSession(id: string): SessionRow | undefined {
    return this.sql.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined;
  }
  listSessions(limit = 100): SessionRow[] {
    return this.sql.prepare('SELECT * FROM sessions ORDER BY started_at DESC LIMIT ?').all(limit) as SessionRow[];
  }

  // candidates
  insertCandidate(c: CandidateRecord) {
    this.sql.prepare(`INSERT INTO candidates (id, session_id, window_start, window_end, reason, decision_json, input_tokens, output_tokens, cost_usd, created_at)
      VALUES (@id, @session_id, @window_start, @window_end, @reason, @decision_json, @input_tokens, @output_tokens, @cost_usd, @created_at)`).run(c);
  }
  updateCandidateDecision(id: string, decisionJson: string, inputTokens: number, outputTokens: number, costUsd: number) {
    this.sql.prepare('UPDATE candidates SET decision_json = ?, input_tokens = ?, output_tokens = ?, cost_usd = ? WHERE id = ?')
      .run(decisionJson, inputTokens, outputTokens, costUsd, id);
  }
  listCandidates(sessionId: string): CandidateRecord[] {
    return this.sql.prepare('SELECT * FROM candidates WHERE session_id = ? ORDER BY created_at').all(sessionId) as CandidateRecord[];
  }

  // clips
  insertClip(c: ClipRow) {
    this.sql.prepare(`INSERT INTO clips (id, session_id, candidate_id, start_ts, end_ts, path, thumb_path, title, category, score, status, feedback)
      VALUES (@id, @session_id, @candidate_id, @start_ts, @end_ts, @path, @thumb_path, @title, @category, @score, @status, @feedback)`).run(c);
  }
  getClip(id: string): ClipRow | undefined {
    return this.sql.prepare('SELECT * FROM clips WHERE id = ?').get(id) as ClipRow | undefined;
  }
  listClips(sessionId?: string): ClipRow[] {
    if (sessionId) return this.sql.prepare("SELECT * FROM clips WHERE session_id = ? AND status != 'deleted' ORDER BY start_ts DESC").all(sessionId) as ClipRow[];
    return this.sql.prepare("SELECT * FROM clips WHERE status != 'deleted' ORDER BY start_ts DESC LIMIT 500").all() as ClipRow[];
  }
  updateClip(id: string, patch: Partial<Pick<ClipRow, 'title' | 'status' | 'feedback' | 'path' | 'thumb_path' | 'start_ts' | 'end_ts'>>): ClipRow | undefined {
    // Only known columns: the patch can come from the renderer over IPC.
    const allowed = ['title', 'status', 'feedback', 'path', 'thumb_path', 'start_ts', 'end_ts'] as const;
    const keys = (Object.keys(patch) as (keyof typeof patch)[]).filter((k) => (allowed as readonly string[]).includes(k));
    patch = Object.fromEntries(keys.map((k) => [k, patch[k]]));
    if (keys.length) {
      const set = keys.map((k) => `${k} = @${k}`).join(', ');
      this.sql.prepare(`UPDATE clips SET ${set} WHERE id = @id`).run({ ...patch, id });
    }
    return this.getClip(id);
  }
  /** Share of judged auto clips marked kept: the M3 "done when" metric. */
  keepRate(sessionId?: string): { auto: number; kept: number; rate: number } {
    const where = sessionId ? 'AND session_id = ?' : '';
    const args = sessionId ? [sessionId] : [];
    const row = this.sql.prepare(`SELECT COUNT(*) AS auto, SUM(CASE WHEN status = 'kept' THEN 1 ELSE 0 END) AS kept
      FROM clips WHERE candidate_id IS NOT NULL AND status != 'new' ${where}`).get(...args) as { auto: number; kept: number | null };
    const kept = row.kept ?? 0;
    return { auto: row.auto, kept, rate: row.auto ? kept / row.auto : 0 };
  }
}
