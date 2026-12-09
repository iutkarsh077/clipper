import type { Clock } from '../core/clock';
import { log } from '../core/log';
import type { SignalStore } from '../signals/SignalStore';
import type { ObsApi } from './ObsClient';

export const FRAME_EVERY_MS = 2_000;

/**
 * Every 2 s asks OBS for a JPEG of the program scene (what viewers see) and
 * stores it. No second video encode (design §2 step 3).
 */
export class FrameSampler {
  private timer: { clear(): void } | null = null;
  private inFlight = false;
  sceneName = '';

  constructor(private obs: ObsApi, private store: SignalStore, private clock: Clock) {
    this.onSceneChanged = this.onSceneChanged.bind(this);
  }

  private onSceneChanged(e: { sceneName: string }) { this.sceneName = e.sceneName; }

  async start() {
    try {
      const r = await this.obs.call('GetCurrentProgramScene');
      this.sceneName = r.sceneName ?? r.currentProgramSceneName;
    } catch (e) { log.warn(`GetCurrentProgramScene failed: ${e}`); }
    this.obs.on('CurrentProgramSceneChanged', this.onSceneChanged);
    this.timer?.clear();
    this.timer = this.clock.setInterval(() => void this.sample(), FRAME_EVERY_MS);
  }

  stop() {
    this.timer?.clear();
    this.timer = null;
    this.obs.off('CurrentProgramSceneChanged', this.onSceneChanged);
  }

  async sample() {
    if (this.inFlight || !this.sceneName) return;
    this.inFlight = true;
    const ts = this.clock.now();
    try {
      const r = await this.obs.call('GetSourceScreenshot', {
        sourceName: this.sceneName, imageFormat: 'jpg', imageWidth: 768, imageCompressionQuality: 70,
      });
      const data = r.imageData.replace(/^data:image\/\w+;base64,/, '');
      this.store.pushFrame({ ts, jpegBase64: data });
    } catch (e) {
      log.debug(`Screenshot failed: ${e}`);
    } finally {
      this.inFlight = false;
    }
  }
}
