import { describe, it, expect } from 'vitest';
import { ObsClient } from '../src/main/obs/ObsClient';
import { checkObsSettings } from '../src/main/obs/SettingsCheck';
import { LevelMeter, mulToDb, peakOf, listAudioInputs } from '../src/main/obs/LevelMeter';
import { FrameSampler } from '../src/main/obs/FrameSampler';
import { SignalStore } from '../src/main/signals/SignalStore';
import { FakeClock } from '../src/main/core/clock';
import { MockObsServer } from '../tools/mockObsServer';
import { connectedPair, waitFor } from './helpers/harness';

describe('ObsClient against the mock obs-websocket server', () => {
  it('connects with the right password and makes requests', async () => {
    const p = await connectedPair('s3cret');
    expect(p.obs.getState()).toBe('connected');
    const v = await p.obs.call('GetVersion');
    expect(v.obsVersion).toBe('31.0.2');
    await p.close();
  });

  it('explains a wrong password', async () => {
    const server = new MockObsServer({ password: 'right' });
    const port = await server.start();
    const obs = new ObsClient({ host: '127.0.0.1', port, password: 'wrong', reconnectMs: 60_000 });
    await expect(obs.connect()).rejects.toThrow(/password/i);
    expect(obs.getState()).toBe('error');
    await obs.disconnect();
    await server.stop();
  });

  it('reconnects after OBS restarts', async () => {
    const server = new MockObsServer();
    const port = await server.start();
    const obs = new ObsClient({ host: '127.0.0.1', port, reconnectMs: 50 });
    await obs.connect();
    await server.stop();
    await waitFor(() => obs.getState() !== 'connected');
    const server2 = new MockObsServer({ port });
    await server2.start();
    await waitFor(() => obs.getState() === 'connected');
    await obs.disconnect();
    await server2.stop();
  });

  it('re-emits OBS events', async () => {
    const p = await connectedPair();
    const got: boolean[] = [];
    p.obs.on('StreamStateChanged', (e: { outputActive: boolean }) => got.push(e.outputActive));
    p.server.startStream();
    await waitFor(() => got.length === 1);
    expect(got).toEqual([true]);
    await p.close();
  });
});

describe('OBS settings check', () => {
  it('passes a correctly set up OBS', async () => {
    const p = await connectedPair();
    const items = await checkObsSettings(p.obs);
    const byKey = Object.fromEntries(items.map((i) => [i.key, i.status]));
    expect(byKey).toMatchObject({ version: 'ok', replayBuffer: 'ok', replayTime: 'ok', recFormat: 'ok', recDir: 'ok', recEncoder: 'ok', keyframe: 'unknown' });
    await p.close();
  });

  it('flags old OBS, short replay time, MP4 recording and a separate recording encoder', async () => {
    const p = await connectedPair();
    p.server.state.obsVersion = '29.1.3';
    p.server.state.profile['AdvOut/RecRBTime'] = '30';
    p.server.state.profile['AdvOut/RecFormat2'] = 'mp4';
    p.server.state.profile['AdvOut/RecEncoder'] = 'obs_x264';
    const items = await checkObsSettings(p.obs);
    const fixes = items.filter((i) => i.status === 'fix').map((i) => i.key).sort();
    expect(fixes).toEqual(['recEncoder', 'recFormat', 'replayTime', 'version']);
    for (const i of items.filter((x) => x.status === 'fix')) expect(i.fix).toBeTruthy();
    await p.close();
  });

  it('reads simple-mode settings from the SimpleOutput section', async () => {
    const p = await connectedPair();
    p.server.state.profile = { 'Output/Mode': 'Simple', 'SimpleOutput/RecRBTime': '300', 'SimpleOutput/RecFormat2': 'hybrid_mp4' };
    const items = await checkObsSettings(p.obs);
    expect(items.find((i) => i.key === 'replayTime')!.status).toBe('ok');
    expect(items.find((i) => i.key === 'recFormat')!.status).toBe('ok');
    expect(items.find((i) => i.key === 'recEncoder')).toBeUndefined();
    await p.close();
  });
});

describe('LevelMeter and FrameSampler', () => {
  it('converts multipliers to dB', () => {
    expect(mulToDb(1)).toBe(0);
    expect(mulToDb(0.5)).toBeCloseTo(-6.02, 1);
    expect(mulToDb(0)).toBe(-100);
    expect(peakOf([[0.1, 0.25, 0.3], [0.2, 0.5, 0.6]])).toBeCloseTo(-6.02, 1);
  });

  it('stores per-100 ms peaks for the mic and desktop inputs', async () => {
    const p = await connectedPair();
    const clock = new FakeClock();
    const store = new SignalStore(clock);
    const meter = new LevelMeter(p.obs, store, clock, { mic: 'Mic/Aux', desktop: 'Desktop Audio' });
    meter.start();
    p.server.emitMeters({ 'Mic/Aux': 0.1, 'Desktop Audio': 0.05, 'Game Capture': 1 });
    p.server.emitMeters({ 'Mic/Aux': 0.5 });
    await new Promise((r) => setTimeout(r, 100));
    clock.advance(100);
    expect(store.peakDb('mic', clock.now() - 1000, clock.now() + 1)).toBeCloseTo(-6.02, 1);
    expect(store.peakDb('desktop', clock.now() - 1000, clock.now() + 1)).toBeCloseTo(-26.02, 1);
    meter.stop();
    expect(await listAudioInputs(p.obs)).toEqual(['Mic/Aux', 'Desktop Audio']);
    await p.close();
  });

  it('samples a JPEG of the program scene', async () => {
    const p = await connectedPair();
    const clock = new FakeClock();
    const store = new SignalStore(clock);
    const fs = new FrameSampler(p.obs, store, clock);
    await fs.start();
    await fs.sample();
    expect(store.frames.items).toHaveLength(1);
    expect(store.frames.items[0].jpegBase64.startsWith('/9j/')).toBe(true);
    const req = p.server.requests.find((r) => r.requestType === 'GetSourceScreenshot')!;
    expect(req.requestData).toMatchObject({ sourceName: 'Gameplay', imageFormat: 'jpg', imageWidth: 768, imageCompressionQuality: 70 });
    p.server.emitEvent('CurrentProgramSceneChanged', { sceneName: 'Just Chatting', sceneUuid: 'x' });
    await waitFor(() => fs.sceneName === 'Just Chatting');
    fs.stop();
    await p.close();
  });
});
