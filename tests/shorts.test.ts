import { describe, it, expect } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { FakeClock } from '../src/main/core/clock';
import { SignalStore } from '../src/main/signals/SignalStore';
import {
  assText, assTime, buildAss, captionChunks, cropOffset, layoutName, makeShort, shortFilter, shortPathFor,
} from '../src/main/clips/ShortMaker';
import { DEFAULT_STYLE, DESCRIBE_SCHEMA, DECISION_SCHEMA, HighlightJudge, SYSTEM_PROMPT, describeClip, sanitizeShort, type MessagesClient } from '../src/main/ai/HighlightJudge';
import type { ShortStyle } from '../src/shared/types';
import { makeApp } from './helpers/session';
import { waitFor } from './helpers/harness';
import { tempDir } from './helpers/fixtures';

const style = (p: Partial<ShortStyle>): ShortStyle => ({ ...DEFAULT_STYLE, ...p });

function probe(file: string) {
  const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width,height:format=duration', '-of', 'json', file]).toString()) as {
    streams: { codec_type: string; width?: number; height?: number }[]; format: { duration: string };
  };
  const v = j.streams.find((s) => s.codec_type === 'video')!;
  return { w: v.width, h: v.height, audio: j.streams.some((s) => s.codec_type === 'audio'), dur: parseFloat(j.format.duration) };
}

/** Mean and brightest pixel (0-255) of a region of one frame. */
function region(file: string, t: number, crop: string): { mean: number; max: number } {
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', `crop=${crop},format=gray`, '-f', 'rawvideo', '-']);
  let sum = 0, max = 0;
  for (const b of buf) { sum += b; if (b > max) max = b; }
  return { mean: sum / buf.length, max };
}

/** A dark 1280x720 test clip with a bright 300x200 "facecam" box at the top-left and a tone. */
function testClip(dir: string, seconds = 8): string {
  const out = join(dir, '20261209-120000_test-clip.mp4');
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `color=c=0x101010:s=1280x720:r=30:d=${seconds},drawbox=x=40:y=40:w=300:h=200:color=white:t=fill`,
    '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${seconds}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', out,
  ]);
  return out;
}

describe('Shorts: layouts', () => {
  it('crops a 9:16 slice around the action, kept inside the picture', () => {
    // 1920x1080 scaled to 1920 high is 3414 wide; the slice is 1080 wide.
    expect(cropOffset(3414, 1080, 0.5)).toBe(1166);
    expect(cropOffset(3414, 1080, 0)).toBe(0);
    expect(cropOffset(3414, 1080, 1)).toBe(2334);
    expect(shortFilter(style({ layout: 'crop', crop_x: 0.5 }), 1920, 1080, 'a.ass')).toBe('[0:v]scale=-2:1920,crop=1080:1920:1166:0,setsar=1,subtitles=a.ass[v]');
  });

  it('puts the whole frame on a blurred background for "fit"', () => {
    const f = shortFilter(style({ layout: 'fit' }), 1920, 1080, null);
    expect(f).toContain('boxblur');
    expect(f).toContain('[b]scale=1080:-2[fg]');
    expect(f.endsWith(',null[v]')).toBe(true);
  });

  it('stacks the facecam over the gameplay for "stack"', () => {
    const f = shortFilter(style({ layout: 'stack', crop_x: 0.5, facecam: { x: 0.75, y: 0.7, w: 0.25, h: 0.3 } }), 1920, 1080, 's.ass');
    expect(f).toContain('[a]crop=480:324:1440:756,scale=1080:640:force_original_aspect_ratio=increase,crop=1080:640[top]');
    expect(f).toContain('[b]scale=-2:1280,crop=1080:1280:');
    expect(f).toContain('[top][bot]vstack,setsar=1,subtitles=s.ass[v]');
    expect(layoutName(style({ layout: 'stack', facecam: { x: 0.75, y: 0.7, w: 0.25, h: 0.3 } }), 1920, 1080)).toBe('facecam on top, gameplay below');
  });

  it('shows a picture narrower than 9:16 whole instead of cropping', () => {
    expect(shortFilter(style({ layout: 'crop' }), 600, 1080, null)).toContain('boxblur');
  });

  it("keeps Claude's layout usable", () => {
    const base = { title: ' Big  play\n', description: ' Nice.\n#shorts ' };
    // A facecam box too small to show falls back to cropping around the action.
    expect(sanitizeShort({ ...base, layout: 'stack', crop_x: 0.3, facecam: { x: 0.9, y: 0.9, w: 0.01, h: 0.5 } })).toMatchObject({ layout: 'crop', crop_x: 0.3, facecam: { x: 0, y: 0, w: 0, h: 0 } });
    // Positions are kept inside the frame.
    const s = sanitizeShort({ ...base, layout: 'stack', crop_x: 7, facecam: { x: 0.8, y: -1, w: 0.5, h: 0.3 } });
    expect(s).toMatchObject({ layout: 'stack', crop_x: 1, facecam: { x: 0.8, y: 0, w: 0.2, h: 0.3 }, description: 'Nice.\n#shorts' });
    expect(s.title).toBe('Big  play');
    expect(sanitizeShort({ ...base, layout: 'fit', crop_x: NaN, facecam: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 } })).toMatchObject({ crop_x: 0.5, facecam: { x: 0, y: 0, w: 0, h: 0 } });
  });

  it('asks for the layout, title and description in the same judge answer', () => {
    expect(DECISION_SCHEMA.required).toEqual(expect.arrayContaining(['title', 'description', 'layout', 'crop_x', 'facecam']));
    expect(DESCRIBE_SCHEMA.required).toEqual(['title', 'description', 'layout', 'crop_x', 'facecam']);
    expect(DECISION_SCHEMA.properties.facecam.additionalProperties).toBe(false);
    expect(SYSTEM_PROMPT).toMatch(/9:16/);
    expect(SYSTEM_PROMPT).toMatch(/#shorts/);
  });
});

describe('Shorts: captions', () => {
  it('splits speech into short captions timed by word count', () => {
    const c = captionChunks([{ s: 2, text: 'no way he actually jumped off the roof' }], 30);
    expect(c.map((x) => x.text)).toEqual(['no way he actually', 'jumped off the roof']);
    expect(c[0].start).toBe(2);
    expect(c[1].start).toBe(c[0].end);
    expect(c[1].end).toBeCloseTo(2 + 0.5 + 8 * 0.45, 5);
  });

  it('ends a line when the next one starts, and at the end of the clip', () => {
    const c = captionChunks([{ s: 1, text: 'one two three four five six' }, { s: 2, text: 'next' }, { s: 9.5, text: 'last words here' }], 10);
    expect(c[c.length - 3].end).toBe(2);
    expect(c[c.length - 1].end).toBe(10);
  });

  it("drops Whisper's no-speech markers and words spoken before the clip", () => {
    expect(captionChunks([{ s: 3, text: '[BLANK_AUDIO]' }, { s: 4, text: ' (music) ' }], 20)).toEqual([]);
    const c = captionChunks([{ s: -2, text: 'a b c d e f g h' }], 20);
    expect(c[0].start).toBe(0);
    expect(c.map((x) => x.text).join(' ').split(' ').length).toBeLessThan(8);
  });

  it('writes an ASS file with the title on top for 4 s and safe text', () => {
    const ass = buildAss('He {did} it\\', [{ s: 5, text: 'what was {that}' }], 30);
    expect(ass).toContain('PlayResX: 1080');
    expect(ass).toContain('PlayResY: 1920');
    expect(ass).toContain('Dialogue: 1,0:00:00.00,0:00:04.00,Title,,0,0,0,,{\\fad(200,400)}He did it/');
    expect(ass).toContain('Caption,,0,0,0,,what was that');
    expect(assTime(3725.5)).toBe('1:02:05.50');
    expect(assText('a\n b')).toBe('a b');
    expect(shortPathFor('C:\\clips\\x.mp4')).toBe('C:\\clips\\x.short.mp4');
    expect(shortPathFor('/c/x.t5.mp4', 9)).toBe('/c/x.t5.short9.mp4');
  });
});

describe('Shorts: real ffmpeg', () => {
  const tools = { ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe' };

  it('makes a 1080x1920 Short in each layout, with sound, title and captions', async () => {
    const dir = tempDir();
    const clip = testClip(dir);
    const caps = [{ s: 4.5, text: 'look at that' }];
    for (const st of [
      style({ layout: 'fit' }),
      style({ layout: 'crop', crop_x: 0.2 }),
      style({ layout: 'stack', crop_x: 0.5, facecam: { x: 40 / 1280, y: 40 / 720, w: 300 / 1280, h: 200 / 720 } }),
    ]) {
      const out = join(dir, `${st.layout}.short.mp4`);
      const r = await makeShort(tools, clip, out, st, 'Test title', caps);
      expect(r.note).not.toMatch(/no title/);
      const p = probe(out);
      expect(p).toMatchObject({ w: 1080, h: 1920, audio: true });
      expect(Math.abs(p.dur - 8)).toBeLessThan(0.3);
    }
    // The captions file is removed afterwards.
    expect(readdirSync(dir).filter((f) => f.endsWith('.ass'))).toEqual([]);

    // Stack: the white facecam fills the top panel.
    expect(region(join(dir, 'stack.short.mp4'), 6, '1080:400:0:120').mean).toBeGreaterThan(200);
    // Fit: the white title shows at the top for the first seconds and is gone at 6 s.
    const fit = join(dir, 'fit.short.mp4');
    expect(region(fit, 1, '1080:160:0:140').max).toBeGreaterThan(200);
    expect(region(fit, 6, '1080:160:0:140').max).toBeLessThan(80);
    // The caption shows in the lower third at 5 s and not at 2 s.
    expect(region(fit, 5, '1080:200:0:1200').max).toBeGreaterThan(200);
    expect(region(fit, 2, '1080:200:0:1200').max).toBeLessThan(80);
  }, 120_000);

  it('a title with filter-graph characters cannot break the Short', async () => {
    const dir = tempDir();
    const clip = testClip(dir, 3);
    // A title made only of characters the filter graph chokes on can't break the Short: text goes in the
    // ASS file, never on the command line.
    const r = await makeShort(tools, clip, join(dir, 'x.short.mp4'), style({ layout: 'crop' }), "it's: [a,b];c=d", []);
    expect(probe(r.path)).toMatchObject({ w: 1080, h: 1920 });
  }, 60_000);
});

function stubReply(json: unknown, usage = { input_tokens: 3000, output_tokens: 120 }) {
  const calls: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
  const client: MessagesClient = {
    beta: { messages: { create: async (body) => {
      calls.push(body);
      return {
        id: 'm', type: 'message', role: 'assistant', model: body.model, stop_reason: 'end_turn', stop_sequence: null,
        content: [{ type: 'text', text: JSON.stringify(json), citations: null }],
        usage: { ...usage, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      } as unknown as Anthropic.Beta.BetaMessage;
    } } },
    models: { list: async () => ({}) },
  };
  return { client, calls };
}

const described = { title: 'He jumped off the roof', description: 'Nobody expected this.\n#gaming #fail #shorts', layout: 'stack', crop_x: 0.4, facecam: { x: 0.7, y: 0.65, w: 0.28, h: 0.33 } };

describe('Shorts: text for manual clips', () => {
  it('sends a few frames and the speech, and reads back the title, description and layout', async () => {
    const clock = new FakeClock(1_000_000);
    const store = new SignalStore(clock);
    for (let i = 0; i < 30; i++) store.pushFrame({ ts: 1_000_000 + i * 2000, jpegBase64: 'AAAA' });
    store.pushTranscript({ ts: 1_010_000, text: 'no way' });
    const { client, calls } = stubReply(described);
    const r = await describeClip(client, store, 1_000_000, 1_060_000, 'claude-haiku-5-5');
    expect(r!.text).toEqual({ title: 'He jumped off the roof', description: 'Nobody expected this.\n#gaming #fail #shorts' });
    expect(r!.style).toEqual({ layout: 'stack', crop_x: 0.4, facecam: { x: 0.7, y: 0.65, w: 0.28, h: 0.33 } });
    // Haiku 5.5: 3000 in, 120 out.
    expect(r!.costUsd).toBeCloseTo((3000 * 0.10 + 120 * 0.50) / 1e6, 9);
    const content = calls[0].messages[0].content as { type: string; text?: string }[];
    expect(content.filter((b) => b.type === 'image')).toHaveLength(6);
    expect(content.some((b) => b.text?.includes('[10.0s] no way'))).toBe(true);
    expect(calls[0].output_config?.format).toMatchObject({ type: 'json_schema' });
  });

  it('asks nothing when there is nothing to show', async () => {
    const clock = new FakeClock(1_000_000);
    const { client, calls } = stubReply(described);
    expect(await describeClip(client, new SignalStore(clock), 1_000_000, 1_060_000, 'claude-haiku-5-5')).toBeNull();
    expect(calls).toHaveLength(0);
  });
});

describe('Shorts: in the app', () => {
  it("a manual clip gets Claude's title, description and a 9:16 Short, saved with the clip", async () => {
    const { client, calls } = stubReply(described);
    const app = await makeApp({ judge: (store) => new HighlightJudge(client, store), settings: { makeShorts: true, manualClipSeconds: 20 }, replaySeconds: 40 });
    app.sessions.shortWaitMs = 0;
    const updates: string[] = [];
    app.sessions.on('clip:updated', (r: { short_status?: string | null }) => updates.push(String(r.short_status)));
    app.server.startStream();
    await waitFor(() => app.sessions.sessionId !== null);
    const now = app.clock.now();
    for (let i = 0; i < 10; i++) app.store.pushFrame({ ts: now - 20_000 + i * 2000, jpegBase64: 'AAAA' });
    app.store.pushTranscript({ ts: now - 10_000, text: 'he is going to jump' });
    const row = await app.sessions.clipNow();
    await waitFor(async () => (await app.db.getClip(row.id))?.short_status === 'ready', 90_000);
    const saved = (await app.db.getClip(row.id))!;
    expect(saved).toMatchObject({
      title: 'He jumped off the roof',
      description: 'Nobody expected this.\n#gaming #fail #shorts',
      short_style: { layout: 'stack' },
      captions: [{ s: 10, text: 'he is going to jump' }],
    });
    expect(saved.short_note).toBe('facecam on top, gameplay below');
    expect(saved.short_path).toBe(shortPathFor(saved.path));
    expect(probe(saved.short_path!)).toMatchObject({ w: 1080, h: 1920, audio: true });
    expect(Math.abs(probe(saved.short_path!).dur - 20)).toBeLessThan(0.3);
    expect(calls).toHaveLength(1);
    expect(updates[0]).toBe('making');
    expect(updates[updates.length - 1]).toBe('ready');
    // The describe call counts toward this stream's spend.
    expect(app.sessions.snapshot({ hasApiKey: true, hasGoogleToken: false }).sessionCostUsd).toBeCloseTo((3000 * 0.10 + 120 * 0.50) / 1e6, 4);

    // Rename, then remake: a new file with the new title replaces the old one.
    await app.db.updateClip(row.id, { title: 'Roof jump' });
    expect(await app.sessions.remakeShort(row.id)).toEqual({ ok: true });
    const again = (await app.db.getClip(row.id))!;
    expect(again.short_path).not.toBe(saved.short_path);
    expect(existsSync(again.short_path!)).toBe(true);
    expect(existsSync(saved.short_path!)).toBe(false);
    expect(dirname(again.short_path!)).toBe(dirname(saved.path));
    await app.close();
  }, 150_000);

  it('without an API key, a manual clip still gets a whole-frame Short and no description', async () => {
    const app = await makeApp({ judge: null, settings: { makeShorts: true, manualClipSeconds: 20 }, replaySeconds: 30 });
    app.sessions.shortWaitMs = 0;
    app.server.startStream();
    await waitFor(() => app.sessions.sessionId !== null);
    const row = await app.sessions.clipNow();
    await waitFor(async () => (await app.db.getClip(row.id))?.short_status === 'ready', 90_000);
    expect(await app.db.getClip(row.id)).toMatchObject({ title: 'Manual clip', description: null, short_style: DEFAULT_STYLE, short_note: 'whole frame on a blurred background' });
    await app.close();
  }, 150_000);

  it('makes no Short when Shorts are off in Setup', async () => {
    const app = await makeApp({ judge: null, settings: { makeShorts: false, manualClipSeconds: 20 }, replaySeconds: 30 });
    app.server.startStream();
    await waitFor(() => app.sessions.sessionId !== null);
    const row = await app.sessions.clipNow();
    app.server.stopStream();
    await waitFor(() => app.sessions.sessionId === null);
    const saved = (await app.db.getClip(row.id))!;
    expect(saved.short_path ?? null).toBeNull();
    expect(readdirSync(dirname(row.path)).filter((f) => f.includes('.short'))).toEqual([]);
    await app.close();
  }, 60_000);
});
