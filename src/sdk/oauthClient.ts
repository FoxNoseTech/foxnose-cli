import { plainErrors, type ErrorFactory } from './types.js';

export const CLIENT_ID = 'foxnose-cli';
const REFRESH_TIMEOUT_MS = 10_000;
const ACCESS_RE = /^fxm_[A-Za-z0-9_-]{43}$/;
const REFRESH_RE = /^fxmr_[A-Za-z0-9_-]{43}$/;

export interface TokenResponse {
  accessToken: string;
  refreshToken: string;
  /** Seconds. */
  expiresIn: number;
}

/** The refresh may or may not have consumed the token: it must never be sent again. */
export class RefreshOutcomeUnknown extends Error {
  constructor(message = 'The outcome of the token refresh is unknown') {
    super(message);
    this.name = 'RefreshOutcomeUnknown';
  }
}

/** Core refused the refresh token (`invalid_grant`): the grant is gone. */
export class RefreshRejected extends Error {
  constructor() {
    super('The refresh token was rejected');
    this.name = 'RefreshRejected';
  }
}

/** Core refused the request before it touched the token, so the token is still good. */
export class RefreshNotAttempted extends Error {
  constructor(
    readonly error: string,
    readonly status: number,
  ) {
    super(`The refresh was not attempted (${error})`);
    this.name = 'RefreshNotAttempted';
  }
}

export interface OAuthClientOptions {
  refreshTimeoutMs?: number;
}

function parseOAuthError(body: unknown): string | null {
  if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
    const error = (body as { error?: unknown }).error;
    if (typeof error === 'string' && error !== '') return error;
  }
  return null;
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return JSON.parse(await res.text());
  } catch {
    return undefined;
  }
}

function validTokens(body: unknown): TokenResponse | null {
  if (body === null || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  const { access_token: access, refresh_token: refresh, expires_in: expires } = b;
  if (
    typeof access === 'string' &&
    ACCESS_RE.test(access) &&
    typeof refresh === 'string' &&
    REFRESH_RE.test(refresh) &&
    b.token_type === 'Bearer' &&
    typeof expires === 'number' &&
    Number.isInteger(expires) &&
    expires > 0
  ) {
    return { accessToken: access, refreshToken: refresh, expiresIn: expires };
  }
  return null;
}

export class OAuthClient {
  private readonly origin: string;

  constructor(
    apiUrl: string,
    private readonly fetchImpl: typeof fetch,
    private readonly errors: ErrorFactory = plainErrors,
    private readonly options: OAuthClientOptions = {},
  ) {
    this.origin = new URL(apiUrl).origin;
  }

  private fail(message: string, exitCode = 1, code = 'api_error', status?: number): Error {
    return this.errors.create(message, { exitCode, code, status });
  }

  private post(path: string, params: Record<string, string>, signal?: AbortSignal) {
    return this.fetchImpl(`${this.origin}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ client_id: CLIENT_ID, ...params }).toString(),
      signal,
    });
  }

  private async send<T>(call: () => Promise<T>, what: string): Promise<T> {
    try {
      return await call();
    } catch (err) {
      if ((err as { exitCode?: number }).exitCode !== undefined) throw err;
      throw this.fail(`Could not reach ${this.origin} (${what})`, 1, 'network');
    }
  }

  /** The authorization server's metadata. The issuer must be the API origin. */
  async metadata(): Promise<{ issuer: string; [key: string]: unknown }> {
    const res = await this.send(
      () => this.fetchImpl(`${this.origin}/.well-known/oauth-authorization-server`),
      'metadata',
    );
    const body = (await readJson(res)) as { issuer?: unknown } | undefined;
    if (!res.ok || typeof body?.issuer !== 'string') {
      throw this.fail('The server did not return OAuth metadata');
    }
    if (body.issuer !== this.origin) {
      throw this.fail('The OAuth issuer does not match the API address', 1, 'issuer_mismatch');
    }
    return body as { issuer: string };
  }

  async exchangeCode(args: {
    code: string;
    verifier: string;
    redirectUri: string;
  }): Promise<TokenResponse> {
    const res = await this.send(
      () =>
        this.post('/oauth/token', {
          grant_type: 'authorization_code',
          code: args.code,
          code_verifier: args.verifier,
          redirect_uri: args.redirectUri,
          resource: this.origin,
        }),
      'token exchange',
    );
    const body = await readJson(res);
    const tokens = res.ok ? validTokens(body) : null;
    if (!tokens) {
      const error = parseOAuthError(body);
      throw this.fail(
        error ? `Sign-in could not be completed (${error})` : 'Sign-in could not be completed',
        1,
        error ?? 'api_error',
        res.status,
      );
    }
    return tokens;
  }

  /**
   * Never retried: core consumes the refresh token on rotation, and a second presentation of a
   * consumed token revokes the grant. Anything that leaves the outcome open is reported as
   * `RefreshOutcomeUnknown`.
   */
  async refresh(refreshToken: string): Promise<TokenResponse> {
    let res: Response;
    let body: unknown;
    try {
      const signal = AbortSignal.timeout(this.options.refreshTimeoutMs ?? REFRESH_TIMEOUT_MS);
      res = await this.post(
        '/oauth/token',
        { grant_type: 'refresh_token', refresh_token: refreshToken, resource: this.origin },
        signal,
      );
      body = await readJson(res);
    } catch {
      throw new RefreshOutcomeUnknown();
    }
    if (res.status === 200) {
      const tokens = validTokens(body);
      if (tokens) return tokens;
      throw new RefreshOutcomeUnknown();
    }
    if (res.status >= 400 && res.status < 500) {
      const error = parseOAuthError(body);
      if (error === null) throw new RefreshOutcomeUnknown();
      if (res.status === 400 && error === 'invalid_grant') throw new RefreshRejected();
      throw new RefreshNotAttempted(error, res.status);
    }
    throw new RefreshOutcomeUnknown();
  }

  /** Core answers 200 for unknown or already revoked tokens. */
  async revoke(token: string): Promise<void> {
    const res = await this.send(() => this.post('/oauth/revoke', { token }), 'revoke');
    if (!res.ok) {
      throw this.fail(
        `Revoking the sign-in failed (HTTP ${res.status})`,
        1,
        'api_error',
        res.status,
      );
    }
  }

  async me(accessToken: string): Promise<{
    user: { email: string };
    organization: { key: string; name: string };
    [key: string]: unknown;
  }> {
    const res = await this.send(
      () =>
        this.fetchImpl(`${this.origin}/oauth/me`, {
          headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
        }),
      'whoami',
    );
    const body = await readJson(res);
    if (res.status === 401) {
      throw this.fail(
        'Your sign-in has expired or was revoked. Run foxnose login.',
        3,
        'not_authenticated',
        401,
      );
    }
    if (!res.ok || body === null || typeof body !== 'object') {
      throw this.fail(
        `Reading the sign-in failed (HTTP ${res.status})`,
        1,
        'api_error',
        res.status,
      );
    }
    const grant = body as {
      user?: { email?: unknown };
      organization?: { key?: unknown; name?: unknown };
    };
    if (
      typeof grant.user?.email !== 'string' ||
      typeof grant.organization?.key !== 'string' ||
      grant.organization.key === '' ||
      typeof grant.organization.name !== 'string'
    ) {
      throw this.fail('The server returned an unexpected sign-in response');
    }
    return body as never;
  }
}
