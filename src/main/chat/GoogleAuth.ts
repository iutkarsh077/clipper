import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';

export const YT_SCOPE = 'https://www.googleapis.com/auth/youtube.readonly';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

export interface GoogleClient { clientId: string; clientSecret: string; }

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/**
 * Google OAuth for installed apps: loopback redirect on 127.0.0.1 with PKCE,
 * scope youtube.readonly (design §2, one-time setup). Returns the refresh token.
 * `openUrl` opens the consent page in the user's browser.
 */
export async function runLoopbackOAuth(client: GoogleClient, openUrl: (url: string) => Promise<void> | void,
  fetchFn: typeof fetch = fetch, timeoutMs = 5 * 60_000): Promise<{ refreshToken: string; accessToken: string; expiresAt: number }> {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const state = b64url(randomBytes(16));

  const { code, redirectUri } = await new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/') { res.writeHead(404).end(); return; }
      const err = url.searchParams.get('error');
      const c = url.searchParams.get('code');
      const ok = !err && c && url.searchParams.get('state') === state;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(ok ? '<h2>Clipper is connected to YouTube.</h2><p>You can close this tab.</p>' : '<h2>YouTube sign-in did not finish.</h2><p>Go back to Clipper and try again.</p>');
      clearTimeout(timer);
      server.close();
      if (ok) resolve({ code: c!, redirectUri }); else reject(new Error(err ? `Google returned: ${err}` : 'State mismatch'));
    });
    let redirectUri = '';
    const timer = setTimeout(() => { server.close(); reject(new Error('Timed out waiting for Google sign-in')); }, timeoutMs);
    server.listen(0, '127.0.0.1', () => {
      redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const q = new URLSearchParams({
        client_id: client.clientId, redirect_uri: redirectUri, response_type: 'code', scope: YT_SCOPE,
        code_challenge: challenge, code_challenge_method: 'S256', state, access_type: 'offline', prompt: 'consent',
      });
      Promise.resolve(openUrl(`${AUTH_URL}?${q}`)).catch(reject);
    });
  });

  const r = await fetchFn(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code, client_id: client.clientId, client_secret: client.clientSecret, redirect_uri: redirectUri,
      grant_type: 'authorization_code', code_verifier: verifier,
    }),
  });
  const j = (await r.json()) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string; error_description?: string };
  if (!r.ok || !j.refresh_token || !j.access_token) throw new Error(`Token exchange failed: ${j.error_description ?? j.error ?? r.status}`);
  return { refreshToken: j.refresh_token, accessToken: j.access_token, expiresAt: Date.now() + (j.expires_in ?? 3600) * 1000 };
}

/** Caches an access token and refreshes it from the refresh token when it is about to expire. */
export class GoogleTokenSource {
  private access: { token: string; expiresAt: number } | null = null;
  constructor(private client: GoogleClient, private refreshToken: string, private fetchFn: typeof fetch = fetch) {}

  async get(): Promise<string> {
    if (this.access && this.access.expiresAt - 60_000 > Date.now()) return this.access.token;
    const r = await this.fetchFn(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: this.client.clientId, client_secret: this.client.clientSecret, refresh_token: this.refreshToken, grant_type: 'refresh_token' }),
    });
    const j = (await r.json()) as { access_token?: string; expires_in?: number; error?: string };
    if (!r.ok || !j.access_token) throw new Error(j.error === 'invalid_grant' ? 'YouTube sign-in expired. Connect YouTube again on the Setup page.' : `Token refresh failed: ${j.error ?? r.status}`);
    this.access = { token: j.access_token, expiresAt: Date.now() + (j.expires_in ?? 3600) * 1000 };
    return this.access.token;
  }
}
