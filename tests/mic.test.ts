import { chmodSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeClock } from '../src/main/core/clock';
import { SignalStore } from '../src/main/signals/SignalStore';
import {
  CHUNK_SECONDS, MicTranscriber, buildRecorderArgs, parseDshowAudioDevices, parseOpenedChunk, parseWhisperJson,
} from '../src/main/capture/MicTranscriber';
import { tempDir } from './helpers/fixtures';
import { waitFor } from './helpers/harness';

describe('MicTranscriber parsers', () => {
  it('finds the chunk ffmpeg opened, on Windows and Unix paths', () => {
    expect(parseOpenedChunk("[segment @ 000001] Opening 'C:\\Users\\u\\AppData\\Local\\Temp\\clipper\\mic_000012.wav' for writing")).toBe(12);
    expect(parseOpenedChunk("size=N/A time=00:00:04.61 [segment @ 0x55] Opening '/tmp/x/mic_000001.wav' for writing")).toBe(1);
    expect(parseOpenedChunk('size=N/A time=00:00:04.61 bitrate=N/A')).toBeNull();
  });

  it('builds a dshow recorder writing 5 s 16 kHz mono chunks', () => {
    const args = buildRecorderArgs({ ffmpegPath: 'ffmpeg', whisperPath: 'w', whisperModelPath: 'm', micDevice: 'Microphone (Yeti)', tempDir: 'T' });
    expect(args).toEqual(expect.arrayContaining(['-f', 'dshow', '-i', 'audio=Microphone (Yeti)', '-ac', '1', '-ar', '16000', '-segment_time', String(CHUNK_SECONDS)]));
    expect(args[args.length - 1]).toBe(join('T', 'mic_%06d.wav'));
  });

  it('keeps speech and drops whisper non-speech tags', () => {
    const json = JSON.stringify({ transcription: [
      { offsets: { from: 0, to: 1200 }, text: ' No way, did you see that?' },
      { offsets: { from: 1200, to: 2000 }, text: ' [BLANK_AUDIO]' },
      { offsets: { from: 2000, to: 3000 }, text: ' (laughs)' },
      { offsets: { from: 3000, to: 4500 }, text: ' *music* that was insane' },
    ] });
    expect(parseWhisperJson(json)).toEqual([
      { fromMs: 0, toMs: 1200, text: 'No way, did you see that?' },
      { fromMs: 3000, toMs: 4500, text: 'that was insane' },
    ]);
  });

  it('lists dshow audio devices from both old and new ffmpeg output', () => {
    const newStyle = [
      '[dshow @ 0] "HD Webcam" (video)',
      '[dshow @ 0]   Alternative name "@device_pnp_\\\\?\\usb#vid"',
      '[dshow @ 0] "Microphone (Yeti Stereo Microphone)" (audio)',
      '[dshow @ 0] "Line In (Realtek(R) Audio)" (audio)',
    ].join('\r\n');
    expect(parseDshowAudioDevices(newStyle)).toEqual(['Microphone (Yeti Stereo Microphone)', 'Line In (Realtek(R) Audio)']);
    const oldStyle = [
      '[dshow @ 0] DirectShow video devices (some may be both video and audio devices)',
      '[dshow @ 0]  "HD Webcam"',
      '[dshow @ 0] DirectShow audio devices',
      '[dshow @ 0]  "Microphone (USB Audio)"',
      '[dshow @ 0]     Alternative name "@device_cm_{33D9}"',
    ].join('\n');
    expect(parseDshowAudioDevices(oldStyle)).toEqual(['Microphone (USB Audio)']);
  });
});

/** Stand-in for whisper-cli: writes <-of>.json with one line naming the chunk. */
function fakeWhisper(dir: string): string {
  const p = join(dir, 'fake-whisper.mjs');
  writeFileSync(p, `#!/usr/bin/env node
import { writeFileSync, statSync } from 'node:fs';
const a = process.argv.slice(2);
const wav = a[a.indexOf('-f') + 1];
const base = a[a.indexOf('-of') + 1];
if (!a.includes('-oj') || !a.includes('-m')) process.exit(2);
const bytes = statSync(wav).size;
const name = wav.match(/mic_(\\d+)/)[1];
writeFileSync(base + '.json', JSON.stringify({ transcription: [
  { offsets: { from: 500, to: 1500 }, text: ' chunk ' + name + ' bytes ' + bytes },
  { offsets: { from: 1500, to: 2000 }, text: ' [BLANK_AUDIO]' },
] }));
`);
  chmodSync(p, 0o755);
  return p;
}

describe('MicTranscriber with real ffmpeg', () => {
  it('records 5 s chunks, transcribes each closed chunk and stamps lines with the chunk time', async () => {
    const dir = tempDir();
    const clock = new FakeClock(Date.UTC(2026, 11, 7, 12, 0, 0));
    const store = new SignalStore(clock);
    const mic = new MicTranscriber(store, clock, {
      ffmpegPath: 'ffmpeg', whisperPath: fakeWhisper(dir), whisperModelPath: 'ggml-base.en.bin', micDevice: '',
      tempDir: join(dir, 'chunks'), inputArgs: ['-re', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=11'],
    });
    const states: string[] = [];
    mic.on('state', (s: string) => states.push(s));
    const t0 = clock.now();
    mic.start();
    // Chunks 0 and 1 are transcribed when ffmpeg opens 1 and 2 (at ~5 s and ~10 s of audio).
    await waitFor(() => store.transcript.items.length >= 2, 20_000);
    await waitFor(() => states.includes('off') || states.includes('error'), 20_000).catch(() => mic.stop());
    await mic.stop();
    const lines = store.transcript.items;
    expect(lines.map((l) => l.text.split(' bytes')[0])).toEqual(['chunk 000000', 'chunk 000001', 'chunk 000002']);
    expect(lines.map((l) => l.ts - t0)).toEqual([500, 5500, 10_500]);
    // A full 5 s chunk of 16 kHz mono 16-bit PCM is 160 000 bytes of samples.
    const fullBytes = Number(lines[0].text.split('bytes ')[1]);
    expect(fullBytes).toBeGreaterThan(159_000);
    expect(states[0]).toBe('running');
    expect(readdirSync(join(dir, 'chunks')).filter((f) => f.endsWith('.wav') || f.endsWith('.json'))).toEqual([]);
  }, 40_000);

  it('reports a clear error when ffmpeg cannot open the mic', async () => {
    const dir = tempDir();
    const clock = new FakeClock();
    const mic = new MicTranscriber(new SignalStore(clock), clock, {
      ffmpegPath: 'ffmpeg', whisperPath: 'nope', whisperModelPath: 'nope', micDevice: 'x', tempDir: dir,
      inputArgs: ['-f', 'lavfi', '-i', 'no_such_filter_xyz'],
    });
    const states: [string, string?][] = [];
    mic.on('state', (s: string, d?: string) => states.push([s, d]));
    mic.start();
    await waitFor(() => states.some(([s]) => s === 'error'), 10_000);
    expect(states.find(([s]) => s === 'error')![1]).toMatch(/Check the microphone/);
    expect(existsSync(dir)).toBe(true);
  });

  it('does nothing when no mic is chosen', () => {
    const clock = new FakeClock();
    const mic = new MicTranscriber(new SignalStore(clock), clock, { ffmpegPath: 'ffmpeg', whisperPath: 'w', whisperModelPath: 'm', micDevice: '', tempDir: tempDir() });
    const states: string[] = [];
    mic.on('state', (s: string) => states.push(s));
    mic.start();
    expect(states).toEqual(['off']);
  });
});
