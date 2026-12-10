import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

const token = (prefix: string) => prefix + randomBytes(32).toString('base64url');

export type RefreshMode =
  | 'ok'
  | 'drop' // rotate, then destroy the socket
  | 'slow_down' // 429 before touching the token
  | 'empty200' // rotate, answer 200 {}
  | 'short200' // rotate, answer 200 with malformed tokens
  | 'server_error' // 503 without touching the token
  | 'html4xx'; // 400 with a non-OAuth body, without touching the token

export interface SeenRequest {
  method: string;
  path: string;
  authorization?: string;
  form: Record<string, string>;
}

/** A stand-in for core's authorization server: refresh tokens rotate and reuse revokes the grant. */
export class MockCore {
  server: Server;
  origin = '';
  seen: SeenRequest[] = [];
  refreshTokens = new Map<string, { grant: string; consumed: boolean }>();
  accessTokens = new Map<string, string>();
  revokedGrants = new Set<string>();
  revokeCalls: string[] = [];
  mode: RefreshMode = 'ok';
  delayMs = 0;
  redirectTo?: string;
  echoAuthorization = false;
  private grantCounter = 0;

  constructor() {
    this.server = createServer((req, res) => void this.handle(req, res));
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  issue(grant = `g${++this.grantCounter}`) {
    const accessToken = token('fxm_');
    const refreshToken = token('fxmr_');
    this.accessTokens.set(accessToken, grant);
    this.refreshTokens.set(refreshToken, { grant, consumed: false });
    return { grant, accessToken, refreshToken };
  }

  count(path: string, form?: Partial<Record<string, string>>): number {
    return this.seen.filter(
      (r) => r.path === path && Object.entries(form ?? {}).every(([k, v]) => r.form[k] === v),
    ).length;
  }

  refreshCount(): number {
    return this.count('/oauth/token', { grant_type: 'refresh_token' });
  }

  grantAlive(grant: string): boolean {
    return !this.revokedGrants.has(grant);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()));
    const path = (req.url ?? '').split('?')[0] as string;
    const authorization = req.headers.authorization;
    this.seen.push({ method: req.method ?? '', path, authorization, form });
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (this.redirectTo) {
      res.writeHead(307, { location: this.redirectTo });
      return void res.end();
    }
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));

    if (path === '/.well-known/oauth-authorization-server') {
      return json(200, { issuer: this.origin, token_endpoint: `${this.origin}/oauth/token` });
    }
    if (path === '/oauth/me') {
      const grant = this.accessTokens.get((authorization ?? '').replace(/^Bearer /, ''));
      if (!grant || this.revokedGrants.has(grant)) return json(401, { detail: 'no' });
      return json(200, {
        user: { email: 'u@example.test' },
        organization: { key: 'org', name: 'Org' },
      });
    }
    if (path === '/oauth/revoke') {
      this.revokeCalls.push(form.token ?? '');
      const found = this.refreshTokens.get(form.token ?? '');
      if (found) this.revokedGrants.add(found.grant);
      return json(200, {});
    }
    if (path === '/echo') {
      return json(200, { received: this.echoAuthorization ? authorization : null });
    }
    if (path === '/oauth/token' && form.grant_type === 'refresh_token') {
      return this.refresh(form, res, json);
    }
    return json(404, { error_code: 'not_found', message: 'nope' });
  }

  private refresh(
    form: Record<string, string>,
    res: ServerResponse,
    json: (status: number, body: unknown) => void,
  ): void {
    if (this.mode === 'slow_down') return json(429, { error: 'slow_down' });
    if (this.mode === 'server_error') return json(503, { error: 'temporarily_unavailable' });
    if (this.mode === 'html4xx') {
      res.writeHead(400, { 'content-type': 'text/html' });
      return void res.end('<html>bad</html>');
    }
    const found = this.refreshTokens.get(form.refresh_token ?? '');
    if (!found || this.revokedGrants.has(found.grant)) return json(400, { error: 'invalid_grant' });
    if (found.consumed) {
      this.revokedGrants.add(found.grant); // reuse revokes the grant
      return json(400, { error: 'invalid_grant' });
    }
    found.consumed = true;
    const next = this.issue(found.grant);
    if (this.mode === 'drop') return void res.socket?.destroy();
    if (this.mode === 'empty200') return json(200, {});
    if (this.mode === 'short200') {
      return json(200, {
        access_token: 'fxm_x',
        refresh_token: 'fxmr_x',
        token_type: 'Bearer',
        expires_in: 3600,
      });
    }
    json(200, {
      access_token: next.accessToken,
      refresh_token: next.refreshToken,
      token_type: 'Bearer',
      expires_in: 3600,
    });
  }
}
