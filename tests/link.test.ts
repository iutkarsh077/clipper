import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { systemClock } from '../src/main/core/clock';
import { SignalStore } from '../src/main/signals/SignalStore';
import { TriggerEngine } from '../src/main/signals/TriggerEngine';
import { FrameSampler } from '../src/main/obs/FrameSampler';
import { LevelMeter } from '../src/main/obs/LevelMeter';
import { MicTranscriber } from '../src/main/capture/MicTranscriber';
import { ClipCutter } from '../src/main/clips/ClipCutter';
import { SessionManager } from '../src/main/session/SessionManager';
import { memoryStore } from '../src/main/db/Store';
import { defaultSettings } from '../src/main/settings/Settings';
import type { HighlightJudge } from '../src/main/ai/HighlightJudge';
import type { AppSettings, Candidate, Decision } from '../src/shared/types';
import { liveUrlFor, parseResolveOutput, buildResolveArgs, jsRuntimeArgs } from '../src/main/link/resolve';
import { parseLiveChatLine, LiveChatReader } from '../src/main/link/LiveChatReader';
import { blockPeaks, buildLinkRecorderArgs, parseOpened } from '../src/main/link/LinkRecorder';
import { LinkSource } from '../src/main/link/LinkSource';
import type { LiveCheck } from '../src/main/link/resolve';
import { connectedPair, waitFor } from './helpers/harness';
import { FIXTURE_DIR, firstFrameLuma, probeDuration, secondForLuma, tempDir } from './helpers/fixtures';

describe('link: which URL yt-dlp should check', () => {
  it('turns channel links into their /live page', () => {
    expect(liveUrlFor('https://www.youtube.com/@MrBeast')).toBe('https://www.youtube.com/@MrBeast/live');
    expect(liveUrlFor('youtube.com/@some.one/videos')).toBe('https://www.youtube.com/@some.one/live');
    expect(liveUrlFor('@handle')).toBe('https://www.youtube.com/@handle/live');
    expect(liveUrlFor('https://m.youtube.com/channel/UCabc123_-x')).toBe('https://www.youtube.com/channel/UCabc123_-x/live');
    expect(liveUrlFor('https://www.youtube.com/c/OldName/')).toBe('https://www.youtube.com/c/OldName/live');
  });
  it('uses video and live links as they are', () => {
    expect(liveUrlFor('https://www.youtube.com/watch?v=abcdefghijk&t=5')).toBe('https://www.youtube.com/watch?v=abcdefghijk');
    expect(liveUrlFor('https://www.youtube.com/live/abcdefghijk?si=x')).toBe('https://www.youtube.com/watch?v=abcdefghijk');
    expect(liveUrlFor('https://youtu.be/abcdefghijk')).toBe('https://www.youtube.com/watch?v=abcdefghijk');
  });
  it('refuses anything that is not YouTube', () => {
    expect(liveUrlFor('https://twitch.tv/someone')).toBeNull();
    expect(liveUrlFor('https://www.youtube.com.evil.example/@x')).toBeNull();
    expect(liveUrlFor('')).toBeNull();
  });
  it('asks yt-dlp for id, live status, title and the stream address', () => {
    const a = buildResolveArgs('https://www.youtube.com/@x/live');
    expect(a).toEqual(expect.arrayContaining(['-O', '%(id)s', '-O', '%(live_status)s', '-O', 'urls', '--no-playlist']));
    expect(a[a.length - 1]).toBe('https://www.youtube.com/@x/live');
  });
  it('keeps yt-dlp warnings, so a failure can say why', () => {
    expect(buildResolveArgs('https://www.youtube.com/@x/live')).not.toContain('--no-warnings');
  });
  it('passes a deno.exe found next to yt-dlp.exe or where Deno installs', () => {
    expect(jsRuntimeArgs('/abs/yt-dlp.exe', { exists: (p) => p === join('/abs', 'deno.exe'), windows: true })).toEqual(['--js-runtimes', `deno:${join('/abs', 'deno.exe')}`]);
    const home = join('/home', 'u');
    expect(jsRuntimeArgs('yt-dlp', { exists: (p) => p === join(home, '.deno', 'bin', 'deno.exe'), home, windows: true })).toEqual(['--js-runtimes', `deno:${join(home, '.deno', 'bin', 'deno.exe')}`]);
    expect(jsRuntimeArgs('yt-dlp', { exists: () => false, home, windows: true })).toEqual([]);
  });
});

describe('link: reading yt-dlp answers', () => {
  it('live', () => {
    expect(parseResolveOutput(0, 'abcdefghijk\nis_live\nMy stream\nhttps://manifest.googlevideo.com/x/index.m3u8\n', '')).toEqual({
      live: true, videoId: 'abcdefghijk', title: 'My stream', hlsUrl: 'https://manifest.googlevideo.com/x/index.m3u8',
    });
  });
  it('not live, in its various forms', () => {
    expect(parseResolveOutput(1, '', 'ERROR: [youtube:tab] @x: The channel is not currently live')).toMatchObject({ live: false, reason: expect.stringMatching(/isn't live/) });
    expect(parseResolveOutput(0, 'abc\nis_upcoming\nSoon\nNA\n', '')).toMatchObject({ live: false, reason: expect.stringMatching(/scheduled/) });
    expect(parseResolveOutput(0, 'abc\nwas_live\nOld\nhttps://x\n', '')).toMatchObject({ live: false, reason: expect.stringMatching(/ended/) });
    expect(parseResolveOutput(1, '', 'ERROR: [youtube] abc: Sign in to confirm you’re not a bot')).toMatchObject({ live: false, reason: expect.stringMatching(/sign in/) });
  });
  // What yt-dlp really prints (checked with yt-dlp 2026.12.06 and a saved info file)
  // when it finds the live video but gets no stream address: exit 0, and NA for urls.
  it('live, but yt-dlp got no stream address (needs Deno)', () => {
    const r = parseResolveOutput(0, 'abcdefghijk\nis_live\n24/7 Minecraft SMP 2026-12-09 10:02\nNA\n',
      'WARNING: [youtube] No supported JavaScript runtime could be found. Only deno is enabled by default\nWARNING: Requested format is not available\n');
    expect(r.live).toBe(false);
    if (!r.live) {
      expect(r.reason).toMatch(/live now/);
      expect(r.reason).toMatch(/24\/7 Minecraft SMP/);
      expect(r.reason).toMatch(/Deno/);
      expect(r.reason).not.toMatch(/exited with code/);
    }
  });
  it('live, no stream address and no hint: says so and shows what yt-dlp said', () => {
    const r = parseResolveOutput(0, 'abc\nis_live\nStream\nNA\n', 'WARNING: [youtube] abc: No video formats found!\n');
    expect(r).toMatchObject({ live: false, reason: expect.stringMatching(/live now.*yt-dlp -U.*No video formats found/s) });
  });
  it('exit 0 with nothing printed: a clear message, not an exit code', () => {
    const r = parseResolveOutput(0, '', '');
    expect(r).toMatchObject({ live: false, reason: expect.stringMatching(/no live video/) });
  });
  it('takes the stream address even after extra lines', () => {
    expect(parseResolveOutput(0, 'abc\nis_live\nT\nhttps://a.googlevideo.com/index.m3u8\n', 'WARNING: something minor\n')).toMatchObject({ live: true, hlsUrl: 'https://a.googlevideo.com/index.m3u8' });
  });
  it('an error that names a missing JavaScript runtime points to Deno', () => {
    expect(parseResolveOutput(1, '', 'WARNING: Signature solving failed: Some formats may be missing\nERROR: [youtube] abc: Requested format is not available')).toMatchObject({ live: false, reason: expect.stringMatching(/Deno/) });
  });
});

const usec = (ms: number) => String(ms * 1000);
const textItem = (ms: number, author: string, runs: unknown[]) => ({
  addChatItemAction: { item: { liveChatTextMessageRenderer: { message: { runs }, authorName: { simpleText: author }, timestampUsec: usec(ms) } } },
});

describe('link: live chat lines from yt-dlp', () => {
  it('reads text with emoji, Super Chats, stickers and new members', () => {
    const t = 1_765_000_000_000;
    const wrapped = (a: unknown) => JSON.stringify({ replayChatItemAction: { actions: [a] }, videoOffsetTimeMsec: '1000', isLive: true });
    expect(parseLiveChatLine(wrapped(textItem(t, 'Ana', [{ text: 'NO WAY ' }, { emoji: { emojiId: 'x', shortcuts: [':joy:'] } }])))).toEqual([
      { ts: t, author: 'Ana', text: 'NO WAY :joy:', kind: 'text' },
    ]);
    expect(parseLiveChatLine(JSON.stringify(textItem(t + 5, 'Bo', [{ text: 'lol' }])))).toEqual([{ ts: t + 5, author: 'Bo', text: 'lol', kind: 'text' }]);
    const paid = { addChatItemAction: { item: { liveChatPaidMessageRenderer: { purchaseAmountText: { simpleText: '₹500.00' }, message: { runs: [{ text: 'gg' }] }, authorName: { simpleText: 'Cy' }, timestampUsec: usec(t) } } } };
    expect(parseLiveChatLine(wrapped(paid))[0]).toMatchObject({ kind: 'superChat', text: '₹500.00 gg' });
    const sticker = { addChatItemAction: { item: { liveChatPaidStickerRenderer: { purchaseAmountText: { simpleText: '$2.00' }, authorName: { simpleText: 'Di' }, timestampUsec: usec(t) } } } };
    expect(parseLiveChatLine(wrapped(sticker))[0]).toMatchObject({ kind: 'superSticker', text: '$2.00 sticker' });
    const member = { addChatItemAction: { item: { liveChatMembershipItemRenderer: { headerSubtext: { runs: [{ text: 'Welcome to ' }, { text: 'Crew' }] }, authorName: { simpleText: 'Ed' }, timestampUsec: usec(t) } } } };
    expect(parseLiveChatLine(wrapped(member))[0]).toMatchObject({ kind: 'newSponsor', text: 'Welcome to Crew', author: 'Ed' });
  });
  it('ignores tickers, deletions, placeholders and broken lines', () => {
    expect(parseLiveChatLine(JSON.stringify({ addLiveChatTickerItemAction: { item: {} } }))).toEqual([]);
    expect(parseLiveChatLine(JSON.stringify({ markChatItemAsDeletedAction: {} }))).toEqual([]);
    expect(parseLiveChatLine(JSON.stringify({ addChatItemAction: { item: { liveChatPlaceholderItemRenderer: { timestampUsec: '1' } } } }))).toEqual([]);
    expect(parseLiveChatLine('{"addChatItemAction": {"item"')).toEqual([]);
  });

  it('tails the chat file yt-dlp writes, line by line', async () => {
    const dir = tempDir();
    // A stand-in yt-dlp that writes three chat lines over ~1.5 s to <-o>.live_chat.json.
    const fake = join(dir, 'fake-yt-dlp.cjs');
    const now = Date.now();
    const lines = [textItem(now, 'A', [{ text: 'first' }]), textItem(now + 1, 'B', [{ text: 'second' }]), textItem(now + 2, 'C', [{ text: 'third' }])].map((l) => JSON.stringify(l));
    writeFileSync(fake, `#!/usr/bin/env node
const fs = require('fs'); const a = process.argv.slice(2); const out = a[a.indexOf('-o') + 1] + '.live_chat.json';
const lines = ${JSON.stringify(lines)};
let i = 0; const t = setInterval(() => { fs.appendFileSync(out, lines[i] + '\\n'); if (++i === lines.length) { clearInterval(t); setTimeout(() => process.exit(0), 300); } }, 400);
`);
    chmodSync(fake, 0o755);
    const store = new SignalStore(systemClock);
    const reader = new LiveChatReader(store, systemClock, { ytDlpPath: fake, workDir: join(dir, 'chat'), latencyMs: 0 });
    const states: string[] = [];
    reader.on('state', (s: string) => states.push(s));
    reader.start('https://www.youtube.com/watch?v=abcdefghijk');
    await waitFor(() => states.includes('off'), 8000);
    expect(store.chat.items.map((m) => m.text)).toEqual(['first', 'second', 'third']);
    expect(store.chat.items[0].ts).toBe(now);
  });
});

describe('link: recorder pieces', () => {
  it('writes segments, frames, speech chunks and a level feed from one ffmpeg', () => {
    const a = buildLinkRecorderArgs(['-re', '-i', 'https://x/index.m3u8'], 'R');
    expect(a.slice(0, 7)).toEqual(['-hide_banner', '-loglevel', 'info', '-y', '-re', '-i', 'https://x/index.m3u8']);
    expect(a).toContain(join('R', 'seg_%06d.ts'));
    expect(a).toContain(join('R', 'frame_%06d.jpg'));
    expect(a).toContain(join('R', 'aud_%06d.wav'));
    expect(a[a.length - 1]).toBe('pipe:1');
  });
  it('finds opened segments and speech chunks in ffmpeg output', () => {
    expect(parseOpened("[segment @ 0x1] Opening 'C:\\Temp\\clipper\\link\\video\\run1\\seg_000003.ts' for writing")).toEqual({ kind: 'seg', n: 3, path: 'C:\\Temp\\clipper\\link\\video\\run1\\seg_000003.ts' });
    expect(parseOpened("[segment @ 0x2] Opening '/t/run2/aud_000010.wav' for writing")).toMatchObject({ kind: 'aud', n: 10 });
    expect(parseOpened("[image2 @ 0x3] Opening '/t/frame_000001.jpg' for writing")).toBeNull();
  });
  it('measures peak loudness per 100 ms', () => {
    const pcm = Buffer.alloc(800 * 2 * 2);
    pcm.writeInt16LE(16384, 10);     // -6 dB in block 1
    pcm.writeInt16LE(-32768, 1600 + 20); // 0 dB in block 2
    const p = blockPeaks(pcm);
    expect(p).toHaveLength(2);
    expect(p[0]).toBeCloseTo(-6.02, 1);
    expect(p[1]).toBeCloseTo(0, 5);
  });
});

/**
 * A 30 s "live stream": each second has its own grey level (as in the OBS
 * fixtures) and the audio is quiet except for a loud burst at 10–13 s.
 */
function liveFixture(): string {
  mkdirSync(FIXTURE_DIR, { recursive: true });
  const out = join(FIXTURE_DIR, 'live_30s_spike.ts');
  if (existsSync(out)) return out;
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', "color=c=black:s=640x360:r=30:d=30,format=yuv420p,geq=lum='16+2*floor(T)':cb=128:cr=128",
    '-f', 'lavfi', '-i', "aevalsrc='if(between(t,10,13),0.9,0.02)*sin(2*PI*440*t)':s=48000:d=30",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-c:a', 'aac', '-shortest', '-f', 'mpegts', out,
  ]);
  return out;
}

describe('link mode end to end (real ffmpeg, real time)', () => {
  it('records a live link, spots the loud moment, asks the judge and cuts a clip that lines up', async () => {
    const fixture = liveFixture();
    const dir = tempDir();
    const pair = await connectedPair();
    const clock = systemClock;
    const settings: AppSettings = {
      ...defaultSettings(dir, dir), clipsDir: join(dir, 'clips'), micDevice: '', recordSignals: false,
      sourceMode: 'link', youtubeLink: 'https://www.youtube.com/@test', triggerThreshold: 0.25,
    };
    const db = memoryStore();
    const store = new SignalStore(clock);
    const levels: { ts: number; peakDb: number }[] = [];
    store.subscribe((e) => { if (e.type === 'level') levels.push(e.data); });
    const trigger = new TriggerEngine(store, clock, { threshold: 0.25, sweeps: false });
    const frames = new FrameSampler(pair.obs, store, clock);
    const meter = new LevelMeter(pair.obs, store, clock, { mic: 'Mic/Aux', desktop: 'Desktop Audio' });
    const mic = new MicTranscriber(store, clock, { ffmpegPath: 'ffmpeg', whisperPath: 'whisper-cli', whisperModelPath: '', micDevice: '', tempDir: join(dir, 'tmp') });
    const cutter = new ClipCutter(pair.obs, clock, { ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', clipsDir: settings.clipsDir, deleteReplayAfterCut: true }, (row) => db.insertClip(row));
    let checks = 0;
    const check = async (): Promise<LiveCheck> => (++checks === 1
      ? { live: true, videoId: 'abcdefghijk', title: 'Test stream', hlsUrl: fixture }
      : { live: false, reason: 'That stream has ended.' });
    const link = new LinkSource(store, clock, {
      link: settings.youtubeLink, ytDlpPath: 'yt-dlp', ffmpegPath: 'ffmpeg', whisperPath: 'whisper-cli', whisperModelPath: '', workDir: join(dir, 'link'),
    }, { check, inputArgs: (url) => ['-re', '-i', url], chat: false, pollMs: 60_000, retryMs: 100 });
    const judged: Candidate[] = [];
    const decision: Decision = { is_highlight: true, score: 90, start_s: 43, end_s: 52, category: 'reaction', title: 'Loud moment', reason: 'spike' };
    const judge = {
      judge: async (c: Candidate) => { judged.push(c); return { decision, refused: false, usage: { input_tokens: 1, output_tokens: 1 }, costUsd: 0, model: 'm' }; },
    } as unknown as HighlightJudge;
    const sessions = new SessionManager({ obs: pair.obs, clock, store, trigger, frames, levels: meter, mic, cutter, db, settings: () => settings, chat: () => null, judge: () => judge, link });
    sessions.linkLagMs = 1000;
    let ended = false;
    sessions.on('status-changed', () => { if (judged.length && !sessions.sessionId) ended = true; });

    await sessions.applyMode();
    await waitFor(() => sessions.sessionId !== null, 10_000);
    const sid = sessions.sessionId!;
    await waitFor(() => link.state === 'recording', 10_000);
    // The fixture ends at 30 s, the next check says the stream ended, and the session wraps up.
    await waitFor(() => ended, 60_000);

    expect(judged).toHaveLength(1);
    expect(judged[0].reason).toMatch(/mic \+\d+ dB/);
    const clips = await db.listClips(sid);
    expect(clips).toHaveLength(1);
    const clip = clips[0];
    expect(clip.title).toBe('Loud moment');
    expect(clip.end_ts - clip.start_ts).toBe(9_000);
    expect(probeDuration(clip.path)).toBeGreaterThan(8.8);
    expect(probeDuration(clip.path)).toBeLessThan(9.3);
    expect(await db.getSession(sid)).toMatchObject({ youtube_broadcast_id: 'abcdefghijk' });

    // Audio and video line up: the burst starts at second 10 of the video, so
    // the clip's first frame is from second 10 + (clip start - burst start).
    const burst = levels.find((l) => l.peakDb > -6)!.ts;
    const expectedSecond = 10 + (clip.start_ts - burst) / 1000;
    expect(Math.abs(secondForLuma(firstFrameLuma(clip.path)) - expectedSecond)).toBeLessThanOrEqual(1);

    // Frames reached the store for Claude, and the rolling recording is gone.
    expect(link.recorder.framesPushed).toBeGreaterThanOrEqual(10);
    expect(existsSync(join(dir, 'link', 'video')) ? readdirSync(join(dir, 'link', 'video')) : []).toEqual([]);
    expect(link.state).toBe('waiting');

    link.unwatch();
    await pair.close();
  }, 90_000);
});
