import { ObsClient } from '../../src/main/obs/ObsClient';
import { MockObsServer } from '../../tools/mockObsServer';

export async function connectedPair(password?: string) {
  const server = new MockObsServer({ password });
  const port = await server.start();
  const obs = new ObsClient({ host: '127.0.0.1', port, password, reconnectMs: 100 });
  await obs.connect();
  return { server, obs, async close() { await obs.disconnect(); await server.stop(); } };
}

export const waitFor = async (cond: () => boolean | Promise<boolean>, ms = 5000) => {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};
