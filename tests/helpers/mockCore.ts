import { createHash, randomBytes } from 'node:crypto';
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
  /** The query string without the leading "?". */
  query: string;
  authorization?: string;
  form: Record<string, string>;
  /** The parsed body of a JSON request. */
  json?: unknown;
}

/** A management-API request, for a test's route handler. */
export interface MgmtRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  json?: unknown;
  authorization?: string;
}

export interface MgmtReply {
  status: number;
  body?: unknown;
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
  /** Overrides for /oauth/me: a status, or fields merged into the default body. */
  meStatus = 200;
  meExtra: Record<string, unknown> = {};
  revokeStatus = 200;
  issuerOverride?: string;
  onRevoke?: (token: string) => void | Promise<void>;
  refreshDelayMs = 0;
  /** Answers /v1/... and /organizations/... requests; returning undefined answers 404. */
  mgmt?: (req: MgmtRequest) => MgmtReply | undefined | Promise<MgmtReply | undefined>;
  codes = new Map<string, { challenge?: string; used: boolean }>();
  /** The grants minted by authorization-code exchanges, newest last. */
  exchanged: { grant: string; accessToken: string; refreshToken: string }[] = [];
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

  issueCode(challenge?: string): string {
    const code = `code_${randomBytes(12).toString('base64url')}`;
    this.codes.set(code, { challenge, used: false });
    return code;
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
    const text = Buffer.concat(chunks).toString();
    const isJson = (req.headers['content-type'] ?? '').includes('application/json');
    const form = isJson ? {} : Object.fromEntries(new URLSearchParams(text));
    let parsed: unknown;
    if (isJson && text) parsed = JSON.parse(text);
    const [path, query = ''] = (req.url ?? '').split('?') as [string, string | undefined];
    const authorization = req.headers.authorization;
    this.seen.push({ method: req.method ?? '', path, query, authorization, form, json: parsed });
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
      return json(200, {
        issuer: this.issuerOverride ?? this.origin,
        token_endpoint: `${this.origin}/oauth/token`,
      });
    }
    if (path === '/oauth/me') {
      const grant = this.accessTokens.get((authorization ?? '').replace(/^Bearer /, ''));
      if (!grant || this.revokedGrants.has(grant)) return json(401, { detail: 'no' });
      if (this.meStatus !== 200) return json(this.meStatus, { detail: 'no' });
      return json(200, {
        user: { email: 'u@example.test' },
        organization: { key: 'org', name: 'Org' },
        level: 'admin',
        scope: 'organization',
        projects: [],
        environments: [],
        expires_at: '2027-01-01T00:00:00Z',
        client_id: 'foxnose-cli',
        ...this.meExtra,
      });
    }
    if (path === '/oauth/revoke') {
      this.revokeCalls.push(form.token ?? '');
      await this.onRevoke?.(form.token ?? '');
      if (this.revokeStatus !== 200) return json(this.revokeStatus, { error: 'server_error' });
      const found = this.refreshTokens.get(form.token ?? '');
      if (found) this.revokedGrants.add(found.grant);
      return json(200, {});
    }
    if (this.mgmt && (path.startsWith('/v1/') || path.startsWith('/organizations/'))) {
      const reply = await this.mgmt({
        method: req.method ?? '',
        path,
        query: new URLSearchParams(query),
        json: parsed,
        authorization,
      });
      if (reply) {
        if (reply.body === undefined) {
          res.writeHead(reply.status);
          return void res.end();
        }
        return json(reply.status, reply.body);
      }
    }
    if (path === '/echo') {
      return json(200, { received: this.echoAuthorization ? authorization : null });
    }
    if (path === '/oauth/token' && form.grant_type === 'refresh_token') {
      if (this.refreshDelayMs) await new Promise((r) => setTimeout(r, this.refreshDelayMs));
      return this.refresh(form, res, json);
    }
    if (path === '/oauth/token' && form.grant_type === 'authorization_code') {
      return this.exchange(form, json);
    }
    return json(404, { error_code: 'not_found', message: 'nope' });
  }

  private exchange(
    form: Record<string, string>,
    json: (status: number, body: unknown) => void,
  ): void {
    const found = this.codes.get(form.code ?? '');
    const challenge = found?.challenge;
    const verifierOk =
      challenge === undefined ||
      createHash('sha256')
        .update(form.code_verifier ?? '')
        .digest('base64url') === challenge;
    if (
      !found ||
      found.used ||
      !verifierOk ||
      !form.redirect_uri ||
      form.resource !== this.origin
    ) {
      if (found) found.used = true;
      return json(400, { error: 'invalid_grant' });
    }
    found.used = true;
    const t = this.issue();
    this.exchanged.push(t);
    json(200, {
      access_token: t.accessToken,
      refresh_token: t.refreshToken,
      token_type: 'Bearer',
      expires_in: 3600,
    });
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
