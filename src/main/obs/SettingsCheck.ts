import type { SettingsCheckItem } from '@shared/types';
import type { ObsApi } from './ObsClient';

/** Minimum Replay Buffer length the auto-clipper needs (design §2: ~75 s, 300 s recommended). */
export const MIN_REPLAY_SECONDS = 120;
export const RECOMMENDED_REPLAY_SECONDS = 300;

async function param(obs: ObsApi, category: string, name: string): Promise<string | null> {
  try {
    const r = await obs.call('GetProfileParameter', { parameterCategory: category, parameterName: name });
    return r.parameterValue ?? r.defaultParameterValue ?? null;
  } catch {
    return null;
  }
}

/**
 * Checks the OBS settings from design §3 and returns a fix-it checklist.
 * Items the app cannot read come back as 'unknown' with the manual step.
 */
export async function checkObsSettings(obs: ObsApi): Promise<SettingsCheckItem[]> {
  const items: SettingsCheckItem[] = [];

  // OBS and obs-websocket version
  try {
    const v = await obs.call('GetVersion');
    const major = parseInt(String(v.obsVersion).split('.')[0], 10);
    items.push({
      key: 'version',
      label: 'OBS version 30 or newer',
      status: major >= 30 ? 'ok' : 'fix',
      detail: `OBS ${v.obsVersion}, obs-websocket ${v.obsWebSocketVersion}`,
      fix: major >= 30 ? undefined : 'Update OBS Studio to version 30 or newer.',
    });
  } catch (e) {
    items.push({ key: 'version', label: 'OBS version 30 or newer', status: 'unknown', detail: String(e) });
  }

  // Output mode decides which profile section holds replay-buffer settings.
  const mode = await param(obs, 'Output', 'Mode'); // "Simple" | "Advanced"
  const section = mode === 'Advanced' ? 'AdvOut' : 'SimpleOutput';

  // Replay buffer enabled + running
  try {
    const rb = await obs.call('GetReplayBufferStatus');
    items.push({
      key: 'replayBuffer',
      label: 'Replay Buffer enabled',
      status: 'ok',
      detail: rb.outputActive ? 'Running' : 'Enabled (the app starts it when you go live)',
    });
  } catch {
    items.push({
      key: 'replayBuffer',
      label: 'Replay Buffer enabled',
      status: 'fix',
      detail: 'OBS says the Replay Buffer is not available.',
      fix: 'Settings > Output > Replay Buffer: tick "Enable Replay Buffer", then press OK.',
    });
  }

  // Replay buffer length
  const rbTime = await param(obs, section, 'RecRBTime');
  if (rbTime == null) {
    items.push({ key: 'replayTime', label: `Maximum Replay Time ${RECOMMENDED_REPLAY_SECONDS} s`, status: 'unknown', detail: 'Could not read the setting.', fix: `Settings > Output > Replay Buffer: set Maximum Replay Time to ${RECOMMENDED_REPLAY_SECONDS} s.` });
  } else {
    const secs = parseInt(rbTime, 10);
    items.push({
      key: 'replayTime',
      label: `Maximum Replay Time ${RECOMMENDED_REPLAY_SECONDS} s`,
      status: secs >= MIN_REPLAY_SECONDS ? 'ok' : 'fix',
      detail: `${secs} s`,
      fix: secs >= MIN_REPLAY_SECONDS ? undefined : `Settings > Output > Replay Buffer: raise Maximum Replay Time to ${RECOMMENDED_REPLAY_SECONDS} s.`,
    });
  }

  // Recording format: mkv or hybrid mp4
  const fmt = (await param(obs, section, 'RecFormat2')) ?? (await param(obs, section, 'RecFormat'));
  if (fmt == null) {
    items.push({ key: 'recFormat', label: 'Recording format MKV or Hybrid MP4', status: 'unknown', detail: 'Could not read the setting.', fix: 'Settings > Output > Recording: set Recording Format to Matroska (.mkv) or Hybrid MP4.' });
  } else {
    const ok = /mkv|hybrid_mp4|hmp4/i.test(fmt);
    items.push({
      key: 'recFormat',
      label: 'Recording format MKV or Hybrid MP4',
      status: ok ? 'ok' : 'fix',
      detail: fmt,
      fix: ok ? undefined : 'Settings > Output > Recording: set Recording Format to Matroska (.mkv) or Hybrid MP4, so replay files stay readable if OBS crashes.',
    });
  }

  // Recording folder (replay files land there)
  try {
    const d = await obs.call('GetRecordDirectory');
    items.push({ key: 'recDir', label: 'Recording folder', status: d.recordDirectory ? 'ok' : 'fix', detail: d.recordDirectory || 'Not set', fix: d.recordDirectory ? undefined : 'Settings > Output > Recording: choose a local Recording Path.' });
  } catch (e) {
    items.push({ key: 'recDir', label: 'Recording folder', status: 'unknown', detail: String(e) });
  }

  // Recording encoder should reuse the stream encoder (advanced mode only)
  if (mode === 'Advanced') {
    const enc = await param(obs, 'AdvOut', 'RecEncoder');
    const ok = enc == null ? null : enc === 'none';
    items.push({
      key: 'recEncoder',
      label: 'Recording encoder: use stream encoder',
      status: ok == null ? 'unknown' : ok ? 'ok' : 'fix',
      detail: enc ?? 'Could not read the setting.',
      fix: ok ? undefined : 'Settings > Output > Recording: set Video Encoder to "(Use stream encoder)" so the Replay Buffer costs no extra GPU/CPU.',
    });
  }

  // Keyframe interval lives in the encoder's JSON settings file, which the
  // WebSocket API cannot read. Shown as a manual check.
  items.push({
    key: 'keyframe',
    label: 'Keyframe interval 2 s',
    status: 'unknown',
    detail: 'OBS does not expose this over WebSocket.',
    fix: 'Settings > Output (Advanced) > Streaming: set Keyframe Interval to 2 s.',
  });

  return items;
}
