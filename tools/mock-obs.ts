/**
 * A stand-in OBS WebSocket server for trying the app without OBS.
 *
 *   npm run mock-obs -- [--port 4455] [--password secret] [--replay path\to\file.mkv]
 *
 * Type "start" / "stop" + Enter to start and stop the fake stream.
 * SaveReplayBuffer copies --replay (an MKV you provide) into the record folder.
 */
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { MockObsServer } from './mockObsServer';

const args = process.argv.slice(2);
const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const port = Number(opt('--port') ?? 4455);
const replay = opt('--replay');
const recDir = join(tmpdir(), 'clipper-mock-obs');
mkdirSync(recDir, { recursive: true });

const server = new MockObsServer({ password: opt('--password'), port });
server.state.recordDirectory = recDir;
server.onSaveReplay = () => {
  if (!replay) throw new Error('Start mock-obs with --replay <file.mkv> to save clips');
  const out = join(recDir, `Replay ${new Date().toISOString().replace(/[:.]/g, '-')}.mkv`);
  copyFileSync(replay, out);
  return out;
};
void server.start().then(() => 
  console.log(`Mock OBS on ws://127.0.0.1:${port}. Type start, stop or quit.`));
// Fake loud mic every few seconds so the Live page's chart moves.
setInterval(() => server.emitMeters({ 'Mic/Aux': Math.random() < 0.1 ? 0.5 : 0.03, 'Desktop Audio': 0.1 }), 100);
const rl = createInterface({ input: process.stdin });
rl.on('line', (l) => {
  const cmd = l.trim();
  if (cmd === 'start') { server.startStream(); console.log('streaming'); }
  else if (cmd === 'stop') { server.stopStream(); console.log('stopped'); }
  else if (cmd === 'quit') rl.close();
});
rl.on('close', () => { setTimeout(() => process.exit(0), 500); void server.stop().then(() => process.exit(0)); });
