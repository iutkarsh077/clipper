import type { Clock } from '../src/main/core/clock';
import { SignalStore } from '../src/main/signals/SignalStore';
import { JsonObjectStream, YouTubeChatClient, chatTs, kindOf, type YtMessage } from '../src/main/chat/YouTubeChatClient';
import { waitFor } from './helpers/harness';

/** Real time, but every wait is 100x shorter, so retry and poll loops run quickly. */
const BASE = Date.UTC(2026, 11, 7, 12, 1, 0);
const started = Date.now();
const fastClock: Clock = {
  now: () => BASE + (Date.now() - started),
  setInterval(fn, ms) { const h = setInterval(fn, ms / 100); return { clear: () => clearInterval(h) }; },
  setTimeout(fn, ms) { const h = setTimeout(fn, ms / 100); return { clear: () => clearTimeout(h) }; },
};

const msg = (id: string, text: string, publishedAt: string, type = 'textMessageEvent'): YtMessage =>
  ({ id, snippet: { type, publishedAt, displayMessage: text }, authorDetails: { displayName: `user-${id}` } });

function streamResponse(parts: string[]): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      const p = parts.shift();
      if (p === undefined) { ctrl.close(); return; }
      await new Promise((r) => setTimeout(r, 2));
      ctrl.enqueue(enc.encode(p));
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
}
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });

describe('chat helpers', () => {
  it('maps YouTube message types to signal kinds', () => {
    expect(kindOf('textMessageEvent')).toBe('text');
    expect(kindOf('superChatEvent')).toBe('superChat');
    expect(kindOf('superStickerEvent')).toBe('superSticker');
    expect(kindOf('newSponsorEvent')).toBe('newSponsor');
    expect(kindOf('membershipGiftingEvent')).toBe('newSponsor');
    expect(kindOf('messageDeletedEvent')).toBeNull();
    expect(kindOf(undefined)).toBeNull();
  });
  it('moves chat back by the stream latency', () => {
    expect(chatTs('2026-12-07T12:00:10.000Z', 10_000)).toBe(Date.UTC(2026, 11, 7, 12, 0, 0));
  });
});

describe('JsonObjectStream', () => {
  it('returns each top-level object as soon as it closes, across chunk splits', () => {
    const p = new JsonObjectStream();
    expect(p.push('[{"a":1,"b":{"c":"}{"}')).toEqual([]);
    expect(p.push('}\n,{"d":"say \\"hi\\" {"')).toEqual([{ a: 1, b: { c: '}{' } }]);
    expect(p.push('}]')).toEqual([{ d: 'say "hi" {' }]);
  });
  it('handles SSE framing and many objects in one chunk', () => {
    const p = new JsonObjectStream();
    expect(p.push('data: {"x":1}\n\ndata: {"x":2}\n\n')).toEqual([{ x: 1 }, { x: 2 }]);
  });
});

describe('YouTubeChatClient', () => {
  const broadcasts = { items: [{ id: 'bc1', snippet: { liveChatId: 'chat1' } }] };

  it('waits for the broadcast, then streams chat with latency-corrected times and no duplicates', async () => {
    const calls: string[] = [];
    let broadcastTries = 0;
    let streams = 0;
    const fetchFn = (async (url: string, init?: RequestInit) => {
      calls.push(url);
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer tok');
      if (url.includes('/liveBroadcasts')) return json(++broadcastTries < 3 ? { items: [] } : broadcasts);
      if (url.includes('/liveChat/messages/stream')) {
        streams++;
        if (streams === 1) {
          const page = JSON.stringify({ items: [msg('m1', 'hello', '2026-12-07T12:00:10Z'), msg('m2', 'LOL', '2026-12-07T12:00:11Z')], nextPageToken: 'p1' });
          return streamResponse(['[', page.slice(0, 40), page.slice(40), '\n,', JSON.stringify({ items: [msg('m2', 'LOL', '2026-12-07T12:00:11Z'), msg('m3', '$5', '2026-12-07T12:00:12Z', 'superChatEvent')], nextPageToken: 'p2' }), ']']);
        }
        return streamResponse([JSON.stringify({ items: [msg('m4', 'gg', '2026-12-07T12:00:20Z')], nextPageToken: 'p3' })]);
      }
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch;

    const store = new SignalStore(fastClock);
    const client = new YouTubeChatClient(store, fastClock, { streamLatencyMs: 10_000, getAccessToken: async () => 'tok', fetchFn, retryMs: 1000 });
    const states: string[] = [];
    let bc = '';
    client.on('state', (s: string) => states.push(s));
    client.on('broadcast', (id: string) => { bc = id; });
    client.start();
    await waitFor(() => store.chat.items.length >= 4, 5000);
    client.stop();

    expect(bc).toBe('bc1');
    expect(states.slice(0, 2)).toEqual(['waiting-for-broadcast', 'live']);
    expect(broadcastTries).toBe(3);
    const items = store.chat.items;
    expect(items.map((m) => m.text)).toEqual(['hello', 'LOL', '$5', 'gg']);
    expect(items.map((m) => m.kind)).toEqual(['text', 'text', 'superChat', 'text']);
    expect(items[0].ts).toBe(Date.UTC(2026, 11, 7, 12, 0, 0));
    // The second stream resumes from the last page token.
    const second = calls.filter((u) => u.includes('/stream'))[1];
    expect(new URL(second).searchParams.get('pageToken')).toBe('p2');
    expect(new URL(second).searchParams.get('liveChatId')).toBe('chat1');
  });

  it('falls back to list polling after streamList fails twice, and stops when the broadcast ends', async () => {
    let polls = 0;
    const fetchFn = (async (url: string) => {
      if (url.includes('/liveBroadcasts')) return json(broadcasts);
      if (url.includes('/stream')) return json({ error: { code: 404, message: 'not found' } }, 404);
      if (url.includes('/liveChat/messages?')) {
        polls++;
        if (polls === 1) return json({ items: [msg('a', 'one', '2026-12-07T12:00:10Z')], nextPageToken: 't1', pollingIntervalMillis: 3000 });
        if (polls === 2) {
          expect(new URL(url).searchParams.get('pageToken')).toBe('t1');
          return json({ items: [msg('b', 'two', '2026-12-07T12:00:13Z')], nextPageToken: 't2', pollingIntervalMillis: 3000 });
        }
        return json({ items: [], offlineAt: '2026-12-07T12:05:00Z' });
      }
      throw new Error(url);
    }) as unknown as typeof fetch;
    const store = new SignalStore(fastClock);
    const client = new YouTubeChatClient(store, fastClock, { streamLatencyMs: 5000, getAccessToken: async () => 'tok', fetchFn });
    const states: [string, string?][] = [];
    client.on('state', (s: string, d?: string) => states.push([s, d]));
    client.start();
    await waitFor(() => states.some(([, d]) => d === 'Broadcast ended'), 5000);
    client.stop();
    expect(client.mode).toBe('poll');
    expect(store.chat.items.map((m) => m.text)).toEqual(['one', 'two']);
    expect(store.chat.items[0].ts).toBe(Date.UTC(2026, 11, 7, 12, 0, 5));
  });

  it('reports API errors while looking for the broadcast and keeps trying', async () => {
    let n = 0;
    const fetchFn = (async () => (++n < 2 ? json({ error: { message: 'quotaExceeded' } }, 403) : json({ items: [] }))) as unknown as typeof fetch;
    const client = new YouTubeChatClient(new SignalStore(fastClock), fastClock, { streamLatencyMs: 0, getAccessToken: async () => 'tok', fetchFn, retryMs: 500 });
    const errors: string[] = [];
    client.on('state', (s: string, d?: string) => { if (s === 'error') errors.push(d ?? ''); });
    client.start();
    await waitFor(() => n >= 3, 3000);
    client.stop();
    expect(errors[0]).toMatch(/liveBroadcasts.list 403.*quotaExceeded/);
  });
});
