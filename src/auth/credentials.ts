import { JWTAuth, SecureKeyAuth, type AuthStrategy } from '@foxnose/sdk';
import { configDir } from '../config/paths.js';
import { CliError } from '../output/errors.js';
import { OAuthClient } from '../sdk/oauthClient.js';
import { TokenSession } from '../sdk/tokenSession.js';
import type { ErrorFactory } from '../sdk/types.js';
import { withLock, type LockOptions } from '../util/lock.js';
import type { CredentialStore } from './storage.js';

/** Builds the CLI's own error type for the SDK-side session. */
export const cliErrors: ErrorFactory = {
  create: (message, spec) => new CliError(message, spec),
};

type Env = Record<string, string | undefined>;

export interface SessionOptions {
  profileId: string;
  apiUrl: string;
  env: Env;
  store: CredentialStore;
  /** The guard's `internalFetch`, or plain `fetch` where no guard is installed. */
  fetchImpl: typeof fetch;
  lockOptions?: LockOptions;
}

export function createTokenSession(opts: SessionOptions): TokenSession {
  const oauth = new OAuthClient(opts.apiUrl, opts.fetchImpl, cliErrors);
  const lock = <T>(name: string, fn: () => Promise<T>) =>
    withLock(name, fn, { dir: configDir(opts.env), ...opts.lockOptions });
  return new TokenSession(opts.profileId, opts.store, oauth, { lock, errors: cliErrors });
}

export interface ResolvedAuth {
  kind: 'oauth' | 'token' | 'key';
  auth: AuthStrategy;
  session?: TokenSession;
}

export interface ResolveAuthDeps {
  env: Env;
  store: CredentialStore;
  fetchImpl: typeof fetch;
  lockOptions?: LockOptions;
}

function set(env: Env, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value === '' ? undefined : value;
}

/**
 * FOXNOSE_TOKEN, then both management key variables, then the profile's stored login.
 * The OAuth strategy serves the token the session handed out last, so wrap each use in
 * `withAuthRetry`, which primes it.
 */
export async function resolveAuth(
  ctx: { apiUrl: string; profileId?: string },
  deps: ResolveAuthDeps,
): Promise<ResolvedAuth> {
  const token = set(deps.env, 'FOXNOSE_TOKEN');
  if (token) return { kind: 'token', auth: JWTAuth.fromStaticToken(token) };

  const publicKey = set(deps.env, 'FOXNOSE_MGMT_PUBLIC_KEY');
  const privateKey = set(deps.env, 'FOXNOSE_MGMT_PRIVATE_KEY');
  if ((publicKey === undefined) !== (privateKey === undefined)) {
    throw new CliError('Set both FOXNOSE_MGMT_PUBLIC_KEY and FOXNOSE_MGMT_PRIVATE_KEY', {
      exitCode: 2,
      code: 'usage',
    });
  }
  if (publicKey !== undefined && privateKey !== undefined) {
    try {
      return { kind: 'key', auth: new SecureKeyAuth(publicKey, privateKey) };
    } catch (err) {
      // The SDK message can quote the key material it failed to load: use a fixed one.
      void err;
      throw new CliError('The management private key could not be loaded', {
        exitCode: 2,
        code: 'usage',
      });
    }
  }

  if (ctx.profileId && (await deps.store.get(ctx.profileId))) {
    const session = createTokenSession({
      profileId: ctx.profileId,
      apiUrl: ctx.apiUrl,
      env: deps.env,
      store: deps.store,
      fetchImpl: deps.fetchImpl,
      lockOptions: deps.lockOptions,
    });
    const provider = {
      getToken(): string {
        if (!session.currentToken)
          throw new CliError('Not logged in. Run foxnose login.', {
            exitCode: 3,
            code: 'not_authenticated',
          });
        return session.currentToken;
      },
    };
    return { kind: 'oauth', auth: new JWTAuth(provider), session };
  }
  throw new CliError('Not logged in. Run foxnose login.', {
    exitCode: 3,
    code: 'not_authenticated',
  });
}
