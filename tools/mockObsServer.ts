/**
 * A small obs-websocket v5 server for tests and for trying the app without OBS.
 * Speaks the JSON sub-protocol: Hello (op 0) -> Identify (1) -> Identified (2),
 * Request (6) -> RequestResponse (7), Event (5). Supports password auth.
 */
import { WebSocketServer, WebSocket } from 'ws';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';

type Handler = (data: any, server: MockObsServer) => unknown | Promise<unknown>;

const sha256b64 = (s: string) => createHash('sha256').update(s).digest('base64');

export interface MockObsOptions { password?: string; port?: number; }

export class MockObsServer {
  wss!: WebSocketServer;
  port = 0;
  clients = new Set<WebSocket>();
  requests: { requestType: string; requestData: any }[] = [];
  state = {
    obsVersion: '31.0.2',
    streaming: false,
    replayBuffer: false,
    scene: 'Gameplay',
    recordDirectory: 'C:\\Users\\u\\Videos',
    profile: {
      'Output/Mode': 'Advanced',
      'AdvOut/RecRBTime': '300',
      'AdvOut/RecFormat2': 'mkv',
      'AdvOut/RecEncoder': 'none',
    } as Record<string, string>,
    inputs: [
      { inputName: 'Mic/Aux', inputKind: 'wasapi_input_capture' },
      { inputName: 'Desktop Audio', inputKind: 'wasapi_output_capture' },
      { inputName: 'Game Capture', inputKind: 'game_capture' },
    ],
    /** base64 JPEG returned by GetSourceScreenshot */
    screenshot: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  };
  /** Called for SaveReplayBuffer; returns the saved path. Tests override this. */
  onSaveReplay: () => Promise<string> | string = () => 'C:\\Users\\u\\Videos\\Replay.mkv';
  handlers: Record<string, Handler> = {};

  constructor(private opts: MockObsOptions = {}) {
    const s = this.state;
    const ok = (fn: Handler): Handler => fn;
    this.handlers = {
      GetVersion: ok(() => ({ obsVersion: s.obsVersion, obsWebSocketVersion: '5.5.4', rpcVersion: 1, availableRequests: [], supportedImageFormats: ['jpg', 'png'], platform: 'windows', platformDescription: 'Windows 11' })),
      GetStreamStatus: ok(() => ({ outputActive: s.streaming, outputReconnecting: false, outputTimecode: '00:00:00.000', outputDuration: 0, outputCongestion: 0, outputBytes: 0, outputSkippedFrames: 0, outputTotalFrames: 0 })),
      GetReplayBufferStatus: ok(() => ({ outputActive: s.replayBuffer })),
      StartReplayBuffer: ok((_d, srv) => { s.replayBuffer = true; srv.emitEvent('ReplayBufferStateChanged', { outputActive: true, outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED' }); return {}; }),
      StopReplayBuffer: ok((_d, srv) => { s.replayBuffer = false; srv.emitEvent('ReplayBufferStateChanged', { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED' }); return {}; }),
      SaveReplayBuffer: ok(async (_d, srv) => {
        if (!s.replayBuffer) throw Object.assign(new Error('Replay buffer is not active.'), { code: 501 });
        const p = await srv.onSaveReplay();
        setTimeout(() => srv.emitEvent('ReplayBufferSaved', { savedReplayPath: p }), 50);
        return {};
      }),
      GetCurrentProgramScene: ok(() => ({ sceneName: s.scene, sceneUuid: 'uuid-scene', currentProgramSceneName: s.scene, currentProgramSceneUuid: 'uuid-scene' })),
      GetSourceScreenshot: ok(() => ({ imageData: `data:image/jpg;base64,${s.screenshot}` })),
      GetRecordDirectory: ok(() => ({ recordDirectory: s.recordDirectory })),
      GetProfileParameter: ok((d) => {
        const v = s.profile[`${d.parameterCategory}/${d.parameterName}`];
        return { parameterValue: v ?? null, defaultParameterValue: null };
      }),
      GetInputList: ok(() => ({ inputs: s.inputs })),
      GetSpecialInputs: ok(() => ({ desktop1: 'Desktop Audio', desktop2: null, mic1: 'Mic/Aux', mic2: null, mic3: null, mic4: null })),
    };
  }

  async start(): Promise<number> {
    this.wss = new WebSocketServer({
      port: this.opts.port ?? 0, host: '127.0.0.1',
      handleProtocols: (protocols) => (protocols.has('obswebsocket.json') ? 'obswebsocket.json' : false),
    });
    await new Promise<void>((r) => this.wss.once('listening', () => r()));
    this.port = (this.wss.address() as AddressInfo).port;
    this.wss.on('connection', (ws) => this.onConnection(ws));
    return this.port;
  }

  async stop() {
    for (const c of this.clients) c.terminate();
    await new Promise<void>((r) => this.wss.close(() => r()));
  }

  private onConnection(ws: WebSocket) {
    const challenge = randomBytes(16).toString('base64');
    const salt = randomBytes(16).toString('base64');
    let identified = false;
    const hello: any = { obsWebSocketVersion: '5.5.4', rpcVersion: 1 };
    if (this.opts.password) hello.authentication = { challenge, salt };
    ws.send(JSON.stringify({ op: 0, d: hello }));
    ws.on('message', async (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.op === 1) {
        if (this.opts.password) {
          const secret = sha256b64(this.opts.password + salt);
          const expected = sha256b64(secret + challenge);
          if (msg.d.authentication !== expected) { ws.close(4009, 'Authentication failed.'); return; }
        }
        identified = true;
        this.clients.add(ws);
        ws.send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }));
        return;
      }
      if (msg.op === 6 && identified) {
        const { requestType, requestId, requestData } = msg.d;
        this.requests.push({ requestType, requestData });
        const h = this.handlers[requestType];
        let responseData: unknown;
        let requestStatus: any = { result: true, code: 100 };
        if (!h) requestStatus = { result: false, code: 204, comment: `Unknown request type ${requestType}` };
        else {
          try { responseData = await h(requestData ?? {}, this); } catch (e: any) { requestStatus = { result: false, code: e.code ?? 600, comment: e.message }; }
        }
        ws.send(JSON.stringify({ op: 7, d: { requestType, requestId, requestStatus, responseData } }));
      }
    });
    ws.on('close', () => this.clients.delete(ws));
  }

  emitEvent(eventType: string, eventData: unknown, eventIntent = 1) {
    const payload = JSON.stringify({ op: 5, d: { eventType, eventIntent, eventData } });
    for (const c of this.clients) c.send(payload);
  }

  startStream() {
    this.state.streaming = true;
    this.emitEvent('StreamStateChanged', { outputActive: true, outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED' });
  }
  stopStream() {
    this.state.streaming = false;
    this.emitEvent('StreamStateChanged', { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED' });
  }
  /** Linear peak multipliers per input name. */
  emitMeters(levels: Record<string, number>) {
    this.emitEvent('InputVolumeMeters', { inputs: Object.entries(levels).map(([inputName, peak]) => ({ inputName, inputLevelsMul: [[peak * 0.7, peak, peak], [peak * 0.7, peak, peak]] })) }, 65536);
  }
}
