import { EventEmitter } from 'node:events';
import OBSWebSocket, { EventSubscription } from 'obs-websocket-js/json';
import type { OBSEventTypes, OBSRequestTypes, OBSResponseTypes } from 'obs-websocket-js/json';
import type { ObsConnState } from '@shared/types';
import { log } from '../core/log';

/** The slice of OBS the rest of the app uses. Tests can provide their own. */
export interface ObsApi {
  call<T extends keyof OBSRequestTypes>(type: T, data?: OBSRequestTypes[T]): Promise<OBSResponseTypes[T]>;
  on<E extends keyof OBSEventTypes>(event: E, fn: (data: OBSEventTypes[E]) => void): void;
  off<E extends keyof OBSEventTypes>(event: E, fn: (data: OBSEventTypes[E]) => void): void;
  isConnected(): boolean;
}

export interface ObsClientOptions {
  host: string;
  port: number;
  password?: string;
  /** Delay between reconnect attempts. */
  reconnectMs?: number;
}

/**
 * Connects to obs-websocket v5 (OBS 28+, design targets OBS 30+), keeps the
 * connection alive and re-emits OBS events. Subscribes to all normal events
 * plus the high-volume InputVolumeMeters event used by LevelMeter.
 *
 * Emits 'state' (ObsConnState, error?) on connection changes.
 */
export class ObsClient extends EventEmitter implements ObsApi {
  private obs = new OBSWebSocket();
  private state: ObsConnState = 'disconnected';
  private wantConnected = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private opts: ObsClientOptions;
  lastError: string | undefined;

  constructor(opts: ObsClientOptions) {
    super();
    this.opts = opts;
    this.obs.on('ConnectionClosed', (err) => {
      const wasConnected = this.state === 'connected';
      this.setState(this.wantConnected ? 'error' : 'disconnected', err?.message);
      if (wasConnected) log.warn(`OBS connection closed: ${err?.code} ${err?.message}`);
      this.scheduleReconnect();
    });
    this.obs.on('ConnectionError', (err) => {
      this.lastError = err?.message;
    });
  }

  configure(opts: Partial<ObsClientOptions>) {
    this.opts = { ...this.opts, ...opts };
  }

  getState() { return this.state; }
  isConnected() { return this.state === 'connected'; }

  async connect(): Promise<void> {
    this.wantConnected = true;
    if (this.state === 'connecting' || this.state === 'connected') return;
    this.setState('connecting');
    const url = `ws://${this.opts.host}:${this.opts.port}`;
    try {
      const res = await this.obs.connect(url, this.opts.password || undefined, {
        rpcVersion: 1,
        eventSubscriptions: EventSubscription.All | EventSubscription.InputVolumeMeters,
      });
      log.info(`OBS connected (obs-websocket ${res.obsWebSocketVersion}, rpc ${res.negotiatedRpcVersion})`);
      this.lastError = undefined;
      this.setState('connected');
    } catch (e) {
      const msg = describeConnectError(e);
      this.lastError = msg;
      this.setState('error', msg);
      this.scheduleReconnect();
      throw new Error(msg);
    }
  }

  async disconnect(): Promise<void> {
    this.wantConnected = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    await this.obs.disconnect().catch(() => undefined);
    this.setState('disconnected');
  }

  call<T extends keyof OBSRequestTypes>(type: T, data?: OBSRequestTypes[T]): Promise<OBSResponseTypes[T]> {
    return this.obs.call(type, data);
  }

  // Re-expose OBS events with their typed payloads. EventEmitter's own on/off
  // are used for 'state'; OBS events go straight to the socket.
  override on(event: string | symbol, fn: (...args: any[]) => void): this {
    if (event === 'state') return super.on(event, fn);
    this.obs.on(event as keyof OBSEventTypes, fn as any);
    return this;
  }
  override off(event: string | symbol, fn: (...args: any[]) => void): this {
    if (event === 'state') return super.off(event, fn);
    this.obs.off(event as keyof OBSEventTypes, fn as any);
    return this;
  }

  private setState(s: ObsConnState, err?: string) {
    if (s === this.state && !err) return;
    this.state = s;
    super.emit('state', s, err);
  }

  private scheduleReconnect() {
    if (!this.wantConnected || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.wantConnected && this.state !== 'connected') this.connect().catch(() => undefined);
    }, this.opts.reconnectMs ?? 3000);
  }
}

function describeConnectError(e: unknown): string {
  const err = e as { code?: number; message?: string };
  // 4009 = authentication failed (obs-websocket WebSocketCloseCode.AuthenticationFailed)
  if (err?.code === 4009) return 'OBS rejected the WebSocket password. Copy it again from Tools > WebSocket Server Settings.';
  if (err?.code === 4010 || err?.code === 4008) return 'This OBS WebSocket version is not supported. Use OBS 30 or newer.';
  const m = err?.message ?? String(e);
  if (/ECONNREFUSED|connect/i.test(m)) return `Could not reach OBS on that port. Is OBS open with the WebSocket server enabled? (${m})`;
  return m;
}
