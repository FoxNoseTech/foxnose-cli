import { cliErrors } from '../auth/credentials.js';
import { openStore, type CredentialStore, type KeyringLike } from '../auth/storage.js';
import type { Io } from '../io.js';
import {
  installFetchGuard,
  type ObservedResponse,
  type RecordedRequest,
} from '../net/fetchGuard.js';
import { resolveContext, type Context, type ContextFlags } from '../config/context.js';
import { OAuthClient } from '../sdk/oauthClient.js';
import type { LockRunner } from '../sdk/types.js';
import { withLock, type LockOptions } from '../util/lock.js';
import { configDir } from '../config/paths.js';
import { updateConfig, type Config } from '../config/store.js';

/** Everything a session command takes from outside, injectable for tests. */
export interface SessionCommandDeps {
  /** Replaces the guarded fetch. Without it the command installs the fetch guard itself. */
  fetchImpl?: typeof fetch;
  /** Undefined loads the OS keychain module; null means there is none. */
  keyring?: KeyringLike | null;
  lockOptions?: LockOptions;
  cwd?: string;
}

export function warnTo(io: Io): (message: string) => void {
  return (message) => io.stderr.write(`Warning: ${message}\n`);
}

export function openCredentialStore(
  io: Io,
  deps: SessionCommandDeps,
  insecureStorage = false,
): CredentialStore {
  return openStore({
    insecureStorage,
    keyring: deps.keyring,
    warn: warnTo(io),
    env: io.env,
  });
}

export function lockRunner(io: Io, deps: SessionCommandDeps): LockRunner {
  return (name, fn) => withLock(name, fn, { dir: configDir(io.env), ...deps.lockOptions });
}

/**
 * Runs `fn` with the fetch guard installed: every request reaches only `apiOrigin`, and no
 * redirect is followed. `fn` gets the guard's internal fetch (for the OAuth client) and, in
 * dry-run mode, the list the guard fills with the writes it recorded instead of sending, and the
 * statuses the API answered.
 */
export async function withGuardedFetch<T>(
  apiOrigin: string,
  deps: SessionCommandDeps,
  fn: (
    fetchImpl: typeof fetch,
    recorded: RecordedRequest[],
    responses: ObservedResponse[],
  ) => Promise<T>,
  opts: { dryRun?: boolean } = {},
): Promise<T> {
  if (deps.fetchImpl) return fn(deps.fetchImpl, [], []);
  const guard = installFetchGuard({ apiOrigin, dryRun: opts.dryRun === true });
  try {
    return await fn(guard.internalFetch, guard.recorded, guard.responses);
  } finally {
    guard.uninstall();
  }
}

/**
 * The context of a command. A profile of another organization than the one asked for is never
 * used: a typo must not act on someone else's sign-in.
 */
export function resolveCommandContext(
  flags: ContextFlags,
  io: Io,
  deps: SessionCommandDeps,
): Context {
  const ctx = resolveContext(flags, io.env, { cwd: deps.cwd, warn: warnTo(io) });
  return ctx.profile && ctx.org && ctx.profile.org !== ctx.org
    ? { ...ctx, profileId: undefined, profile: undefined }
    : ctx;
}

export function oauthClient(apiUrl: string, fetchImpl: typeof fetch): OAuthClient {
  return new OAuthClient(apiUrl, fetchImpl, cliErrors);
}

/** Removes a profile, and the origin's default if it pointed at it. */
export function withoutProfile(config: Config, id: string): Config {
  const profiles = { ...config.profiles };
  delete profiles[id];
  const defaultProfiles = Object.fromEntries(
    Object.entries(config.defaultProfiles).filter(([, value]) => value !== id),
  );
  return { defaultProfiles, profiles };
}

export { updateConfig };
