import { EventEmitter } from 'node:events';
import type { Clock } from '../core/clock';
import { log } from '../core/log';
import type { ChatKind, SignalStore } from '../signals/SignalStore';

const API = 'https://youtube.googleapis.com/youtube/v3';

export interface YtMessage {
  id?: string;
  snippet?: { type?: string; publishedAt?: string; displayMessage?: string; liveChatId?: string };
  authorDetails?: { displayName?: string };
}

export function kindOf(type: string | undefined): ChatKind | null {
  switch (type) {
    case 'textMessageEvent': return 'text';
    case 'superChatEvent': return 'superChat';
    case 'superStickerEvent': return 'superSticker';
    case 'newSponsorEvent':
    case 'memberMilestoneChatEvent':
    case 'membershipGiftingEvent': return 'newSponsor';
    default: return null;
  }
}

/** Latency-corrected chat timestamp (design §2 step 6). */
export function chatTs(publishedAt: string, streamLatencyMs: number): number {
  return Date.parse(publishedAt) - streamLatencyMs;
}

/**
 * Incremental parser for a server-streamed body. Google's HTTP/JSON
 * transcoding sends a JSON array of response objects a piece at a time
 * (`[{...}\n,{...}]`); SSE framing (`data: {...}`) also works. Returns each
 * complete top-level object as soon as its closing brace arrives.
 */
export class JsonObjectStream {
  private buf = '';
  private depth = 0;
  private inStr = false;
  private esc = false;
  private start = -1;
  private pos = 0;

  push(chunk: string): unknown[] {
    this.buf += chunk;
    const out: unknown[] = [];
    for (; this.pos < this.buf.length; this.pos++) {
      const c = this.buf[this.pos];
      if (this.inStr) {
        if (this.esc) this.esc = false;
        else if (c === '\\') this.esc = true;
        else if (c === '"') this.inStr = false;
        continue;
      }
      if (c === '"' && this.depth > 0) this.inStr = true;
      else if (c === '{') { if (this.depth++ === 0) this.start = this.pos; }
      else if (c === '}' && this.depth > 0) {
        if (--this.depth === 0) {
          out.push(JSON.parse(this.buf.slice(this.start, this.pos + 1)));
          this.buf = this.buf.slice(this.pos + 1);
          this.pos = -1;
          this.start = -1;
        }
      }
    }
    if (this.depth === 0) { this.buf = ''; this.pos = 0; }
    return out;
  }
}

export interface YouTubeChatOptions {
  streamLatencyMs: number;
  /** Returns a fresh OAuth access token. */
  getAccessToken: () => Promise<string>;
  fetchFn?: typeof fetch;
  retryMs?: number;
}

type YtState = 'waiting-for-broadcast' | 'live' | 'error' | 'not-connected';

/**
 * Finds the active broadcast's liveChatId and streams its chat into
 * SignalStore. Uses liveChatMessages.streamList (each stream lasts ~10 s and
 * is resumed with nextPageToken); falls back to liveChatMessages.list polling
 * at pollingIntervalMillis if streaming fails.
 *
 * Emits 'state' (YtState, detail?) and 'broadcast' (broadcastId).
 */
export class YouTubeChatClient extends EventEmitter {
  private running = false;
  private abort: AbortController | null = null;
  private seen = new Set<string>();
  liveChatId: string | null = null;
  broadcastId: string | null = null;
  mode: 'stream' | 'poll' = 'stream';

  constructor(private store: SignalStore, private clock: Clock, public opts: YouTubeChatOptions) { super(); }

  private get fetch() { return this.opts.fetchFn ?? fetch; }

  start() {
    if (this.running) return;
    this.running = true;
    this.seen.clear();
    this.mode = 'stream';
    void this.loop();
  }

  stop() {
    this.running = false;
    this.abort?.abort();
    this.liveChatId = null;
    this.broadcastId = null;
  }

  private async sleep(ms: number) {
    await new Promise<void>((r) => { const t = this.clock.setTimeout(r, ms); this.abort?.signal.addEventListener('abort', () => { t.clear(); r(); }); });
  }

  private async api(path: string, signal?: AbortSignal): Promise<Response> {
    const token = await this.opts.getAccessToken();
    return this.fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal });
  }

  /** liveBroadcasts.list for the signed-in channel's active broadcast. */
  async findActiveBroadcast(): Promise<{ broadcastId: string; liveChatId: string } | null> {
    const r = await this.api('/liveBroadcasts?part=snippet&broadcastStatus=active&broadcastType=all&maxResults=5');
    if (!r.ok) throw new Error(`liveBroadcasts.list ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const j = (await r.json()) as { items?: { id: string; snippet?: { liveChatId?: string } }[] };
    const b = (j.items ?? []).find((i) => i.snippet?.liveChatId);
    return b ? { broadcastId: b.id, liveChatId: b.snippet!.liveChatId! } : null;
  }

  private async loop() {
    this.abort = new AbortController();
    const retry = this.opts.retryMs ?? 10_000;
    // 1. Wait for the broadcast to go live (YouTube needs 10–30 s after OBS starts).
    this.emit('state', 'waiting-for-broadcast' as YtState);
    while (this.running && !this.liveChatId) {
      try {
        const b = await this.findActiveBroadcast();
        if (b) {
          this.liveChatId = b.liveChatId;
          this.broadcastId = b.broadcastId;
          this.emit('broadcast', b.broadcastId);
          this.emit('state', 'live' as YtState);
          log.info(`YouTube broadcast ${b.broadcastId} live; reading chat`);
          break;
        }
      } catch (e) {
        this.emit('state', 'error' as YtState, String((e as Error).message ?? e));
      }
      await this.sleep(retry);
    }
    // 2. Read chat until stopped.
    let pageToken: string | undefined;
    let streamFailures = 0;
    while (this.running && this.liveChatId) {
      try {
        if (this.mode === 'stream') {
          const began = this.clock.now();
          pageToken = await this.streamOnce(pageToken);
          streamFailures = 0;
          // A stream that ends at once (no chat yet, or a proxy cutting it) must not spin.
          if (this.clock.now() - began < 1000) await this.sleep(1000);
        } else {
          const r = await this.pollOnce(pageToken);
          pageToken = r.pageToken;
          if (r.offline) { this.emit('state', 'waiting-for-broadcast' as YtState, 'Broadcast ended'); break; }
          await this.sleep(Math.max(r.intervalMs, 2000));
        }
      } catch (e) {
        if (!this.running) break;
        const msg = String((e as Error).message ?? e);
        if (this.mode === 'stream' && ++streamFailures >= 2) {
          log.warn(`Chat streamList failed (${msg}); falling back to liveChatMessages.list polling`);
          this.mode = 'poll';
        } else {
          log.warn(`Chat read failed: ${msg}`);
          this.emit('state', 'error' as YtState, msg);
          await this.sleep(5000);
          if (this.running) this.emit('state', 'live' as YtState);
        }
      }
    }
  }

  private handle(items: YtMessage[] | undefined) {
    for (const m of items ?? []) {
      const kind = kindOf(m.snippet?.type);
      if (!kind || !m.snippet?.publishedAt) continue;
      const id = m.id ?? `${m.snippet.publishedAt}:${m.authorDetails?.displayName}:${m.snippet.displayMessage}`;
      if (this.seen.has(id)) continue;
      this.seen.add(id);
      if (this.seen.size > 20_000) this.seen = new Set([...this.seen].slice(-10_000));
      this.store.pushChat({
        ts: chatTs(m.snippet.publishedAt, this.opts.streamLatencyMs),
        author: m.authorDetails?.displayName ?? '?',
        text: m.snippet.displayMessage ?? '',
        kind,
      });
    }
  }

  /** One streamList connection; returns the last nextPageToken. */
  async streamOnce(pageToken?: string): Promise<string | undefined> {
    const q = new URLSearchParams({ liveChatId: this.liveChatId!, part: 'id,snippet,authorDetails', maxResults: '500' });
    if (pageToken) q.set('pageToken', pageToken);
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    this.abort?.signal.addEventListener('abort', onAbort);
    const deadline = setTimeout(() => ctrl.abort(), 35_000);
    try {
      const r = await this.api(`/liveChat/messages/stream?${q}`, ctrl.signal);
      if (!r.ok || !r.body) throw new Error(`streamList ${r.status}: ${(await r.text()).slice(0, 200)}`);
      const parser = new JsonObjectStream();
      const dec = new TextDecoder();
      let token = pageToken;
      for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
        for (const obj of parser.push(dec.decode(chunk, { stream: true }))) {
          const res = obj as { items?: YtMessage[]; nextPageToken?: string; offlineAt?: string };
          this.handle(res.items);
          if (res.nextPageToken) token = res.nextPageToken;
        }
      }
      return token;
    } finally {
      clearTimeout(deadline);
      this.abort?.signal.removeEventListener('abort', onAbort);
    }
  }

  /** One liveChatMessages.list poll. */
  async pollOnce(pageToken?: string): Promise<{ pageToken?: string; intervalMs: number; offline: boolean }> {
    const q = new URLSearchParams({ liveChatId: this.liveChatId!, part: 'id,snippet,authorDetails', maxResults: '2000' });
    if (pageToken) q.set('pageToken', pageToken);
    const r = await this.api(`/liveChat/messages?${q}`);
    if (!r.ok) throw new Error(`liveChatMessages.list ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const j = (await r.json()) as { items?: YtMessage[]; nextPageToken?: string; pollingIntervalMillis?: number; offlineAt?: string };
    this.handle(j.items);
    return { pageToken: j.nextPageToken, intervalMs: j.pollingIntervalMillis ?? 5000, offline: !!j.offlineAt };
  }
}
