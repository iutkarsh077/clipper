import type { Clock } from '../core/clock';
import type { SignalStore } from '../signals/SignalStore';
import type { ObsApi } from './ObsClient';

interface MeterInput { inputName?: string; inputLevelsMul?: number[][]; }

/** Converts a linear multiplier to dBFS; -100 for silence. */
export function mulToDb(mul: number): number {
  if (!(mul > 0)) return -100;
  return Math.max(-100, 20 * Math.log10(mul));
}

/** Peak across channels. inputLevelsMul is [[magnitude, peak, inputPeak], ...] per channel. */
export function peakOf(levels: number[][] | undefined): number {
  let p = 0;
  for (const ch of levels ?? []) if (ch && typeof ch[1] === 'number' && ch[1] > p) p = ch[1];
  return mulToDb(p);
}

/**
 * Listens to OBS's InputVolumeMeters event (~every 50 ms) and stores the peak
 * dB of the mic and desktop-audio inputs every 100 ms (design §2 step 4).
 */
export class LevelMeter {
  private acc = { mic: -100, desktop: -100 };
  private timer: { clear(): void } | null = null;

  constructor(private obs: ObsApi, private store: SignalStore, private clock: Clock,
    public inputs: { mic: string; desktop: string }) {
    this.onMeters = this.onMeters.bind(this);
  }

  onMeters(e: { inputs: unknown[] }) {
    for (const raw of e.inputs as MeterInput[]) {
      const db = peakOf(raw.inputLevelsMul);
      if (raw.inputName === this.inputs.mic) this.acc.mic = Math.max(this.acc.mic, db);
      else if (raw.inputName === this.inputs.desktop) this.acc.desktop = Math.max(this.acc.desktop, db);
    }
  }

  flush() {
    const ts = this.clock.now();
    this.store.pushLevel({ ts, input: 'mic', peakDb: this.acc.mic });
    this.store.pushLevel({ ts, input: 'desktop', peakDb: this.acc.desktop });
    this.acc = { mic: -100, desktop: -100 };
  }

  start() {
    this.obs.on('InputVolumeMeters', this.onMeters as any);
    this.timer?.clear();
    this.timer = this.clock.setInterval(() => this.flush(), 100);
  }

  stop() {
    this.timer?.clear();
    this.timer = null;
    this.obs.off('InputVolumeMeters', this.onMeters as any);
  }
}

/** Lists OBS audio inputs so the user can pick which one is the mic. */
export async function listAudioInputs(obs: ObsApi): Promise<string[]> {
  const r = await obs.call('GetInputList');
  const names: string[] = [];
  for (const i of r.inputs as { inputName: string; inputKind: string }[]) {
    if (/wasapi|coreaudio|pulse|alsa|dshow|audio/i.test(i.inputKind)) names.push(i.inputName);
  }
  try {
    const sp = await obs.call('GetSpecialInputs');
    for (const v of Object.values(sp)) if (typeof v === 'string' && v && !names.includes(v)) names.push(v);
  } catch { /* older OBS */ }
  return names;
}
