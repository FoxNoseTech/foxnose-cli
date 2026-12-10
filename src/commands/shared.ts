import { cliErrors } from '../auth/credentials.js';
import { openStore, type CredentialStore, type KeyringLike } from '../auth/storage.js';
import type { Io } from '../io.js';
import { installFetchGuard } from '../net/fetchGuard.js';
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

/** Runs `fn` with a fetch that only reaches `apiOrigin` and follows no redirect. */
export async function withGuardedFetch<T>(
  apiOrigin: string,
  deps: SessionCommandDeps,
  fn: (fetchImpl: typeof fetch) => Promise<T>,
): Promise<T> {
  if (deps.fetchImpl) return fn(deps.fetchImpl);
  const guard = installFetchGuard({ apiOrigin, dryRun: false });
  try {
    return await fn(guard.internalFetch);
  } finally {
    guard.uninstall();
  }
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
