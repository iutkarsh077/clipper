import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeClock, systemClock } from '../src/main/core/clock';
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
import { liveUrlFor, parseResolveOutput, buildResolveArgs, jsRuntimeArgs, describeFormats, buildFormatListArgs } from '../src/main/link/resolve';
import { parseLiveChatLine, LiveChatReader, ChatTiming } from '../src/main/link/LiveChatReader';
import { blockPeaks, buildLinkRecorderArgs, hlsInputArgs, parseOpened, LinkRecorder } from '../src/main/link/LinkRecorder';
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
  it('two addresses mean separate video and audio streams', () => {
    expect(parseResolveOutput(0, 'abc\nis_live\nT\nhttps://g/v/index.m3u8\nhttps://g/a/index.m3u8\n', '')).toEqual({
      live: true, videoId: 'abc', title: 'T', hlsUrl: 'https://g/v/index.m3u8', audioUrl: 'https://g/a/index.m3u8',
    });
  });
  // Exactly what yt-dlp 2026.12.06 prints when only storyboard pictures came back
  // (the case on the first Windows test: "Requested format is not available").
  it('live with only preview pictures says so, and says whether Deno was given', () => {
    const out = 'abc\nis_live\nFREE FIRE LIVE 2026-12-09 15:54\nNA\n';
    const err = 'WARNING: Only images are available for download. use --list-formats to see them\nWARNING: Requested format is not available\n';
    const without = parseResolveOutput(0, out, err);
    expect(without).toMatchObject({ live: false, reason: expect.stringMatching(/only preview pictures.*didn't find Deno/s) });
    const withDeno = parseResolveOutput(0, out, err, { deno: 'C:\\tools\\yt-dlp\\deno.exe', formats: 'only preview pictures, no video stream' });
    expect(withDeno).toMatchObject({ live: false, reason: expect.stringMatching(/gave yt-dlp Deno \(C:\\tools\\yt-dlp\\deno\.exe\).*yt-dlp -v -F/s) });
  });
  it('sums up the formats yt-dlp saw', () => {
    expect(buildFormatListArgs('https://www.youtube.com/watch?v=abc')).toContain('%(formats.:.{format_id,protocol,vcodec,acodec,height})j');
    expect(describeFormats('[{"format_id": "sb0", "protocol": "mhtml", "vcodec": "none", "acodec": "none"}]')).toBe('only preview pictures, no video stream');
    expect(describeFormats('[{"format_id": "sb0", "protocol": "mhtml", "vcodec": "none", "acodec": "none"}, {"format_id": "234", "protocol": "m3u8_native", "vcodec": "none", "acodec": "mp4a.40.2"}, {"format_id": "232", "protocol": "m3u8_native", "vcodec": "avc1.4d401f", "acodec": "none", "height": 720}]'))
      .toBe('3 formats: 1 video-only, 1 audio-only, 1 preview-picture (m3u8_native)');
    expect(describeFormats('[]')).toBe('no formats at all');
    expect(describeFormats('NA')).toBeUndefined();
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
  it('takes sound from a separate audio stream when YouTube splits them', () => {
    const a = buildLinkRecorderArgs(hlsInputArgs('https://x/v.m3u8', 'https://x/a.m3u8'), 'R');
    expect(a.slice(4, 10)).toEqual(['-re', '-i', 'https://x/v.m3u8', '-re', '-i', 'https://x/a.m3u8']);
    expect(a).toContain('1:a:0?');
    expect(a.filter((x) => x === '1:a:0')).toHaveLength(2);
    expect(a.filter((x) => /^0:a/.test(x))).toHaveLength(0);
    expect(buildLinkRecorderArgs(hlsInputArgs('https://x/m.m3u8'), 'R')).toContain('0:a:0?');
  });
  it('records a split video + audio pair with real ffmpeg', () => {
    const dir = tempDir();
    const v = join(dir, 'v.ts'); const au = join(dir, 'a.ts'); const run = join(dir, 'run'); mkdirSync(run);
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25:d=12', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-an', '-f', 'mpegts', v]);
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:d=12', '-c:a', 'aac', '-f', 'mpegts', au]);
    const args = buildLinkRecorderArgs(['-i', v, '-i', au], run);
    args[args.length - 1] = join(dir, 'levels.raw'); // a file instead of stdout
    execFileSync('ffmpeg', args, { stdio: 'ignore' });
    const files = readdirSync(run);
    const seg = join(run, files.filter((f) => f.startsWith('seg_')).sort()[0]);
    const streams = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', seg]).toString().split(/\s+/).filter(Boolean);
    expect(streams).toEqual(expect.arrayContaining(['video', 'audio']));
    expect(files.some((f) => f.startsWith('aud_'))).toBe(true);
    expect(files.some((f) => f.startsWith('frame_'))).toBe(true);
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
      ...defaultSettings(dir, dir), clipsDir: join(dir, 'clips'), micDevice: '', recordSignals: false, makeShorts: false,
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
    const decision: Decision = { is_highlight: true, score: 90, start_s: 43, end_s: 52, category: 'reaction', title: 'Loud moment', reason: 'spike', description: 'A test clip.\n#gaming #shorts', layout: 'fit', crop_x: 0.5, facecam: { x: 0, y: 0, w: 0, h: 0 } };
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
    // Claude asked for 9 s; every clip is at least 20 s, so it grows around the same middle.
    expect(clip.end_ts - clip.start_ts).toBe(20_000);
    expect(probeDuration(clip.path)).toBeGreaterThan(19.8);
    expect(probeDuration(clip.path)).toBeLessThan(20.3);
    expect(await db.getSession(sid)).toMatchObject({ youtube_broadcast_id: 'abcdefghijk' });

    // Audio and video line up: the burst starts at second 10 of the video, so
    // the clip's first frame is from second 10 + (clip start - burst start).
    const burst = levels.find((l) => l.peakDb > -6)!.ts;
    const expectedSecond = 10 + (clip.start_ts - burst) / 1000;
    expect(Math.abs(secondForLuma(firstFrameLuma(clip.path)) - expectedSecond)).toBeLessThanOrEqual(1);

    // The thumbnail comes from the middle of the clip, not its first second.
    expect(clip.thumb_path).toBeTruthy();
    const thumbY = firstFrameLuma(clip.thumb_path!);
    const thumbSecond = Math.min(Math.abs(secondForLuma(thumbY) - expectedSecond - 9), Math.abs(thumbY * 219 / 255 / 2 - expectedSecond - 9));
    expect(thumbSecond).toBeLessThanOrEqual(1.5);

    // Frames reached the store for Claude, and the rolling recording is gone.
    expect(link.recorder.framesPushed).toBeGreaterThanOrEqual(10);
    expect(existsSync(join(dir, 'link', 'video')) ? readdirSync(join(dir, 'link', 'video')) : []).toEqual([]);
    expect(link.state).toBe('waiting');

    link.unwatch();
    await pair.close();
  }, 90_000);
});

/** A stand-in for yt-dlp's live chat: appends a chat line every 300 ms until stopped. */
function fakeChatYtDlp(dir: string): string {
  const fake = join(dir, 'yt-dlp-chat');
  const line = JSON.stringify({ replayChatItemAction: { actions: [{ addChatItemAction: { item: { liveChatTextMessageRenderer: { message: { runs: [{ text: 'gg' }] }, authorName: { simpleText: 'viewer' }, timestampUsec: 'TS' } } } }] }, isLive: true });
  writeFileSync(fake, `#!/usr/bin/env node
const fs = require('fs'); const a = process.argv.slice(2); const out = a[a.indexOf('-o') + 1] + '.live_chat.json';
setInterval(() => fs.appendFileSync(out, ${JSON.stringify(line)}.replace('TS', String(Date.now() * 1000)) + '\\n'), 300);
`);
  chmodSync(fake, 0o755);
  return fake;
}

function shortLive(dir: string): string {
  const out = join(dir, 'live.ts');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25:d=60', '-f', 'lavfi', '-i', 'sine=d=60',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-c:a', 'aac', '-shortest', '-f', 'mpegts', out]);
  return out;
}

describe('link mode: chat, signals and switching streams', () => {
  async function rig(workDir?: string, judgeFor?: () => HighlightJudge | null) {
    const dir = tempDir();
    const fixture = shortLive(dir);
    const fake = fakeChatYtDlp(dir);
    const pair = await connectedPair();
    const clock = systemClock;
    const settings: AppSettings = { ...defaultSettings(dir, dir), clipsDir: join(dir, 'clips'), recordSignals: false, makeShorts: false, sourceMode: 'link', youtubeLink: 'https://www.youtube.com/@first', ytDlpPath: fake };
    const db = memoryStore();
    const store = new SignalStore(clock);
    const trigger = new TriggerEngine(store, clock, { threshold: 0.6, sweeps: false });
    const ticks: { chatPerMin: number }[] = [];
    trigger.on('tick', (t) => ticks.push(t));
    const frames = new FrameSampler(pair.obs, store, clock);
    const meter = new LevelMeter(pair.obs, store, clock, { mic: 'Mic/Aux', desktop: 'Desktop Audio' });
    const mic = new MicTranscriber(store, clock, { ffmpegPath: 'ffmpeg', whisperPath: 'whisper-cli', whisperModelPath: '', micDevice: '', tempDir: join(dir, 'tmp') });
    const cutter = new ClipCutter(pair.obs, clock, { ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', clipsDir: settings.clipsDir, deleteReplayAfterCut: true }, (row) => db.insertClip(row));
    const check = async (_p: string, l: string): Promise<LiveCheck> => ({ live: true, videoId: l.endsWith('@first') ? 'firstvideo1' : 'secondvide2', title: l, hlsUrl: fixture });
    const linkOpts = () => ({ link: settings.youtubeLink, ytDlpPath: fake, ffmpegPath: 'ffmpeg', whisperPath: 'whisper-cli', whisperModelPath: '', workDir: workDir ?? join(dir, 'link') });
    const link = new LinkSource(store, clock, linkOpts(), { check, pollMs: 60_000, retryMs: 100 });
    const sessions = new SessionManager({ obs: pair.obs, clock, store, trigger, frames, levels: meter, mic, cutter, db, settings: () => settings, chat: () => null, judge: judgeFor ?? (() => null), link });
    sessions.linkLagMs = 0;
    const banners: string[] = [];
    sessions.on('banner', (b: { text: string }) => banners.push(b.text));
    const status = () => sessions.snapshot({ hasApiKey: false, hasGoogleToken: false });
    const close = async () => { link.unwatch(); await sessions.stopSession(); await pair.close(); };
    return { dir, settings, link, sessions, ticks, store, db, status, banners, linkOpts, close };
  }

  it('a recording starts chat and the signals, and a new link switches over without waiting', async () => {
    const r = await rig();
    await r.sessions.applyMode();
    await waitFor(() => r.link.state === 'recording', 10_000);
    const first = r.sessions.sessionId!;
    await waitFor(() => r.ticks.length >= 3 && r.store.chatCount(0, Date.now() + 1000) >= 3, 10_000);
    expect(r.status().youtube).toBe('live');

    // Change the link mid-stream, as on the Setup page.
    r.settings.youtubeLink = 'https://www.youtube.com/@second';
    r.link.configure(r.linkOpts());
    await r.sessions.applyMode();
    await waitFor(() => r.link.videoId === 'secondvide2' && r.link.state === 'recording', 15_000);
    await waitFor(() => r.sessions.sessionId !== null && r.sessions.sessionId !== first, 5_000);
    const ticksBefore = r.ticks.length;
    await waitFor(() => r.ticks.length >= ticksBefore + 3 && r.store.chatCount(0, Date.now() + 1000) >= 3, 10_000);
    expect(r.status()).toMatchObject({ streaming: true, youtube: 'live' });
    expect(r.ticks.at(-1)!.chatPerMin).toBeGreaterThan(0);
    expect((await r.db.getSession(first))?.ended_at).toBeTruthy();
    await r.close();
  }, 60_000);

  it('a problem starting the recording still leaves the signals running', async () => {
    const dir = tempDir();
    const blocker = join(dir, 'not-a-folder');
    writeFileSync(blocker, 'x'); // the work folder can't be made under a file
    const r = await rig(join(blocker, 'link'));
    await r.sessions.applyMode();
    await waitFor(() => r.sessions.sessionId !== null, 10_000);
    await waitFor(() => r.ticks.length >= 2, 10_000);
    expect(r.banners.some((b) => /Could not start recording/.test(b))).toBe(true);
    await r.close();
  }, 30_000);
});

describe('link mode: chat that arrives late, or with the PC clock off', () => {
  it('measures how late chat is and how far off the PC clock is', () => {
    const now = 1_765_000_000_000;
    const ok = new ChatTiming();
    expect(ok.lagHint()).toBeNull();
    expect(ok.add(now, Array.from({ length: 20 }, (_, i) => now - 5000 - i * 500))).toBe(0);
    expect(ok.lagHint()).toBeGreaterThan(14_000);
    expect(ok.lagHint()).toBeLessThan(17_000);

    const behind = new ChatTiming(); // YouTube's times are 40 s ahead of this PC
    const s1 = behind.add(now, Array.from({ length: 20 }, (_, i) => now + 40_000 - 3000 - i * 400));
    expect(s1).toBeLessThan(-30_000);
    expect(behind.lagHint()).toBeLessThan(12_000);

    const ahead = new ChatTiming(); // this PC is 5 minutes ahead
    expect(ahead.add(now, Array.from({ length: 20 }, (_, i) => now - 300_000 - 4000 - i * 300))).toBeGreaterThan(290_000);
  });

  // yt-dlp asks YouTube for chat, then sleeps the timeoutMs YouTube gives before writing the batch,
  // so each message lands 10 to 20 s after it was sent. Scoring 8 s back never saw any of it.
  async function lateChat(opts: { clockOffsetMs: number; adaptive: boolean }) {
    const dir = tempDir();
    const fake = join(dir, 'idle-yt-dlp');
    writeFileSync(fake, '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n');
    chmodSync(fake, 0o755);
    const clock = new FakeClock(1_765_000_000_000);
    const store = new SignalStore(clock);
    const reader = new LiveChatReader(store, clock, { ytDlpPath: fake, workDir: join(dir, 'chat'), latencyMs: 0 });
    const trigger = new TriggerEngine(store, clock, { threshold: 0.6, sweeps: false, lagMs: 8000, lagTarget: opts.adaptive ? () => Math.max(8000, reader.lagHint() ?? 0) : undefined });
    const ticks: { ts: number; chatPerMin: number }[] = [];
    trigger.on('tick', (t) => ticks.push(t));
    reader.start('https://www.youtube.com/watch?v=abcdefghijk');
    const file = (reader as unknown as { file: string }).file;
    trigger.start('s');
    for (let batch = 0; batch < 18; batch++) {
      const t = clock.now();
      // 30 messages sent over the last 10 s of a 20 s old window, by YouTube's clock.
      const lines = Array.from({ length: 30 }, (_, i) => JSON.stringify({ replayChatItemAction: { actions: [textItem(t - 20_000 + i * 333 + opts.clockOffsetMs, 'v', [{ text: 'gg' }])] }, isLive: true }));
      appendFileSync(file, lines.join('\n') + '\n');
      clock.advance(10_000);
    }
    trigger.stop();
    await reader.stop();
    for (let i = 1; i < ticks.length; i++) expect(ticks[i].ts).toBeGreaterThan(ticks[i - 1].ts);
    return { ticks, reader };
  }

  it('scoring follows how late chat really arrives, so a busy chat is counted', async () => {
    const before = await lateChat({ clockOffsetMs: 0, adaptive: false });
    expect(Math.min(...before.ticks.slice(-60).map((t) => t.chatPerMin))).toBe(0); // fixed 8 s: chat keeps dropping to nothing
    const after = await lateChat({ clockOffsetMs: 0, adaptive: true });
    const late = after.ticks.slice(-60).map((t) => t.chatPerMin);
    expect(Math.min(...late)).toBeGreaterThan(60);  // ~180/min sent; every recent second sees chat
    expect(after.reader.messagesSeen).toBe(18 * 30);
  });

  it('counts chat when the PC clock is behind YouTube', async () => {
    const r = await lateChat({ clockOffsetMs: 45_000, adaptive: true });
    expect(r.reader.timing.clockShiftMs).toBeLessThan(-30_000);
    expect(Math.max(...r.ticks.slice(-60).map((t) => t.chatPerMin))).toBeGreaterThan(60);
  });

  it('counts chat when the PC clock is ahead of YouTube', async () => {
    const r = await lateChat({ clockOffsetMs: -4 * 60_000, adaptive: true });
    expect(r.reader.timing.clockShiftMs).toBeGreaterThan(200_000);
    expect(Math.max(...r.ticks.slice(-60).map((t) => t.chatPerMin))).toBeGreaterThan(60);
  });

  it('waits for the rest of a line, even when it stops halfway through a character', async () => {
    const dir = tempDir();
    const fake = join(dir, 'idle-yt-dlp');
    writeFileSync(fake, '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n');
    chmodSync(fake, 0o755);
    const clock = new FakeClock(1_765_000_000_000);
    const store = new SignalStore(clock);
    const reader = new LiveChatReader(store, clock, { ytDlpPath: fake, workDir: join(dir, 'chat'), latencyMs: 0 });
    reader.start('https://www.youtube.com/watch?v=abcdefghijk');
    const file = (reader as unknown as { file: string }).file;
    const line = Buffer.from(JSON.stringify(textItem(clock.now() - 3000, 'Ravi', [{ text: 'क्या बात 😂' }])) + '\n');
    const cut = line.indexOf(Buffer.from('😂')) + 2;
    appendFileSync(file, line.subarray(0, cut));
    reader.poll();
    expect(store.chat.items).toHaveLength(0);
    appendFileSync(file, line.subarray(cut));
    reader.poll();
    expect(store.chat.items.map((m) => m.text)).toEqual(['क्या बात 😂']);
    // yt-dlp started the file over: read it from the top again.
    writeFileSync(file, JSON.stringify(textItem(clock.now() - 1000, 'Ana', [{ text: 'again' }])) + '\n');
    reader.poll();
    expect(store.chat.items.map((m) => m.text)).toEqual(['क्या बात 😂', 'again']);
    expect(reader.messagesSeen).toBe(2);
    await reader.stop();
  });
});

describe('link mode: Start/Stop, moments on the Live page, and clip length', () => {
  async function rig(judge: HighlightJudge | null) {
    const dir = tempDir();
    const fixture = shortLive(dir);
    const pair = await connectedPair();
    const clock = systemClock;
    const settings: AppSettings = { ...defaultSettings(dir, dir), clipsDir: join(dir, 'clips'), recordSignals: false, makeShorts: false, sourceMode: 'link', youtubeLink: 'https://www.youtube.com/@first', triggerThreshold: 0, scoreThreshold: 40, spendCapUsd: 0 };
    const db = memoryStore();
    const store = new SignalStore(clock);
    const trigger = new TriggerEngine(store, clock, { threshold: 0, sweeps: false });
    const frames = new FrameSampler(pair.obs, store, clock);
    const meter = new LevelMeter(pair.obs, store, clock, { mic: 'Mic/Aux', desktop: 'Desktop Audio' });
    const mic = new MicTranscriber(store, clock, { ffmpegPath: 'ffmpeg', whisperPath: 'whisper-cli', whisperModelPath: '', micDevice: '', tempDir: join(dir, 'tmp') });
    const cutter = new ClipCutter(pair.obs, clock, { ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', clipsDir: settings.clipsDir, deleteReplayAfterCut: true }, (row) => db.insertClip(row));
    const check = async (): Promise<LiveCheck> => ({ live: true, videoId: 'firstvideo1', title: 'Test stream', hlsUrl: fixture });
    const link = new LinkSource(store, clock, { link: settings.youtubeLink, ytDlpPath: 'yt-dlp', ffmpegPath: 'ffmpeg', whisperPath: 'whisper-cli', whisperModelPath: '', workDir: join(dir, 'link') },
      { check, inputArgs: (url) => ['-re', '-i', url], chat: false, pollMs: 60_000, retryMs: 100 });
    const sessions = new SessionManager({ obs: pair.obs, clock, store, trigger, frames, levels: meter, mic, cutter, db, settings: () => settings, chat: () => null, judge: () => judge, link });
    sessions.linkLagMs = 0;
    const close = async () => { link.unwatch(); await sessions.stopSession(); await pair.close(); };
    // Fire once: threshold 0 makes the first tick a moment, then nothing more (later ones would merge into it).
    trigger.on('queued', () => { trigger.opts.threshold = 2; });
    return { link, sessions, db, close, status: () => sessions.snapshot({ hasApiKey: !!judge, hasGoogleToken: false }) };
  }

  it('a moment Claude scores at your setting is clipped even if Claude calls it no highlight, and it shows why', async () => {
    const decision: Decision = { is_highlight: false, score: 50, start_s: 40, end_s: 44, category: 'other', title: 'Close call', reason: 'Not much happens at 40 s.', description: 'A test clip.\n#gaming #shorts', layout: 'fit', crop_x: 0.5, facecam: { x: 0, y: 0, w: 0, h: 0 } };
    const judge = { judge: async () => ({ decision, refused: false, usage: { input_tokens: 1, output_tokens: 1 }, costUsd: 0.001, model: 'm' }) } as unknown as HighlightJudge;
    const r = await rig(judge);
    await r.sessions.applyMode();
    await waitFor(() => r.link.state === 'recording', 10_000);
    await waitFor(() => r.sessions.moments.length > 0, 10_000);
    expect(r.sessions.moments[0].state).toBe('waiting');
    await waitFor(() => r.sessions.moments.some((m) => m.state === 'cut'), 40_000);
    const m = r.sessions.moments.find((x) => x.state === 'cut')!;
    expect(m).toMatchObject({ score: 50, title: 'Close call', note: 'Not much happens at 40 s.' });
    expect(m.clipSeconds).toBeGreaterThanOrEqual(20);
    const clips = await r.db.listClips(r.sessions.sessionId!);
    expect(probeDuration(clips[0].path)).toBeGreaterThan(19.5);
    // The This stream panel counts it, and a manual clip separately.
    expect(r.status().sessionClips).toEqual({ auto: 1, manual: 0 });
    await r.sessions.clipNow();
    expect(r.status().sessionClips).toEqual({ auto: 1, manual: 1 });
    // The graph's history stays in the main process for when the Live page opens again.
    expect(r.sessions.recentTicks.length).toBeGreaterThan(20);
    expect(r.sessions.recentTicks.length).toBeLessThanOrEqual(300);
    // A new stream starts both over.
    await r.sessions.setCapture(false);
    await r.sessions.setCapture(true);
    await waitFor(() => r.sessions.sessionId !== null && r.link.state === 'recording', 10_000);
    expect(r.status().sessionClips).toEqual({ auto: 0, manual: 0 });
    expect(r.sessions.recentTicks.length).toBeLessThan(5);
    await r.close();
  }, 90_000);

  it('Stop ends the recording and stops checking; Start records again', async () => {
    const r = await rig(null);
    await r.sessions.applyMode();
    await waitFor(() => r.link.state === 'recording', 10_000);
    expect(r.status().captureOn).toBe(true);
    await r.sessions.setCapture(false);
    expect(r.sessions.sessionId).toBeNull();
    expect(r.link.state).toBe('off');
    expect(r.link.detail).toMatch(/Stopped/);
    expect(r.status().captureOn).toBe(false);
    await r.sessions.applyMode(); // saving settings while stopped doesn't start it again
    await new Promise((res) => setTimeout(res, 500));
    expect(r.link.state).toBe('off');
    await r.sessions.setCapture(true);
    await waitFor(() => r.link.state === 'recording' && r.sessions.sessionId !== null, 10_000);
    await r.close();
  }, 40_000);

  it('a moment with no Claude key says so instead of vanishing', async () => {
    const r = await rig(null);
    await r.sessions.applyMode();
    await waitFor(() => r.sessions.moments.some((m) => m.state === 'skipped'), 40_000);
    expect(r.sessions.moments.find((m) => m.state === 'skipped')!.note).toMatch(/No Claude API key/);
    await r.close();
  }, 60_000);
});

describe('link mode: a clip right after a reconnect', () => {
  it('joins the recording from before the reconnect, so the clip is full length', async () => {
    const dir = tempDir();
    const work = join(dir, 'video');
    mkdirSync(work, { recursive: true });
    // Two ffmpeg runs, each starting its timestamps from zero, like a reconnect does.
    const segs: { n: number; path: string; openedAt: number; run: number }[] = [];
    const T = Date.now() - 60_000;
    for (const [run, from] of [[1, 0], [2, 30]] as const) {
      for (let k = 0; k < 2; k++) {
        const path = join(work, `r${run}_seg${k}.ts`);
        execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=size=160x120:rate=25:d=10`, '-f', 'lavfi', '-i', 'sine=d=10',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-c:a', 'aac', '-shortest', '-output_ts_offset', String(k * 10), '-f', 'mpegts', path]);
        segs.push({ n: k, path, openedAt: T + (from + k * 10) * 1000, run });
      }
    }
    const rec = new LinkRecorder(new SignalStore(systemClock), systemClock, { ffmpegPath: 'ffmpeg', whisperPath: '', whisperModelPath: '', workDir: work });
    const inner = rec as unknown as { segments: typeof segs; runNo: number; runEnds: Map<number, number> };
    inner.segments = segs;
    inner.runNo = 2;
    inner.runEnds.set(1, T + 20_000); // run 1 recorded 20 s, then a 10 s gap
    const saved = await rec.saveRecent(T + 5_000);
    expect(probeDuration(saved.path)).toBeGreaterThan(39);
    // The newest run keeps its own time: it started at T + 30 s, after 20 s of the earlier run.
    expect(saved.fileStart).toBe(T + 30_000 - 20_000);
    // Only the newest run asked for: no join needed.
    const recent = await rec.saveRecent(T + 45_000);
    expect(recent.fileStart).toBe(T + 40_000);
    expect(probeDuration(recent.path)).toBeGreaterThan(9);
  }, 30_000);
});
