import { createHash } from 'node:crypto';
import { FoxnoseAPIError } from '@foxnose/sdk';
import {
  RefreshNotAttempted,
  RefreshRejected,
  type OAuthClient,
  type TokenResponse,
} from './oauthClient.js';
import {
  fingerprint,
  plainErrors,
  type ErrorFactory,
  type LockHandle,
  type LockRunner,
  type SessionDeps,
  type StoredTokens,
  type TokenStore,
} from './types.js';

/** Refresh when fewer than this many milliseconds are left. */
const REFRESH_WINDOW_MS = 120_000;

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** One lock per profile, shared by refresh, login and logout. */
export function refreshLockName(profileId: string): string {
  return `refresh-${sha256Hex(profileId)}`;
}

const UNKNOWN_ADVICE =
  'A token refresh did not finish, so this sign-in can no longer be renewed safely. Run foxnose login.';

/**
 * Serialises refreshes of one profile's tokens. A refresh whose outcome is unknown leaves a
 * marker in the store, and a marked token is never presented again: core revokes the grant
 * when a consumed refresh token is replayed.
 */
export class TokenSession {
  private readonly lock: LockRunner;
  private readonly errors: ErrorFactory;
  private readonly now: () => number;
  /** The access token most recently handed out, for the synchronous auth strategy. */
  currentToken: string | undefined;

  constructor(
    private readonly profileId: string,
    private readonly store: TokenStore,
    private readonly oauth: Pick<OAuthClient, 'refresh'>,
    deps: SessionDeps,
  ) {
    this.lock = deps.lock;
    this.errors = deps.errors ?? plainErrors;
    this.now = deps.now ?? Date.now;
  }

  private notLoggedIn(): Error {
    return this.errors.create('Not logged in. Run foxnose login.', {
      exitCode: 3,
      code: 'not_authenticated',
    });
  }

  async getAccessToken(): Promise<string> {
    const stored = await this.store.get(this.profileId);
    if (!stored) throw this.notLoggedIn();
    if (stored.accessExpiresAt - this.now() > REFRESH_WINDOW_MS) {
      return (this.currentToken = stored.accessToken);
    }
    const token = await this.lock(refreshLockName(this.profileId), (held) =>
      this.locked(null, held),
    );
    return (this.currentToken = token);
  }

  /** `rejected` is the access token core refused with a 401. */
  async forceRefresh(rejected: string): Promise<string> {
    const token = await this.lock(refreshLockName(this.profileId), (held) =>
      this.locked(rejected, held),
    );
    return (this.currentToken = token);
  }

  private async locked(rejected: string | null, held: LockHandle): Promise<string> {
    const stored = await this.store.get(this.profileId);
    if (!stored) throw this.notLoggedIn();

    if (rejected === null) {
      // Another process may have refreshed while this one waited for the lock.
      if (stored.accessExpiresAt - this.now() > REFRESH_WINDOW_MS) return stored.accessToken;
    } else if (stored.accessToken !== rejected) {
      return stored.accessToken;
    }

    if (stored.refreshing?.refreshTokenHash === sha256Hex(stored.refreshToken)) {
      // An earlier refresh with this token may have been consumed. Never send it again.
      if (rejected === null && stored.accessExpiresAt > this.now()) return stored.accessToken;
      throw this.errors.create(UNKNOWN_ADVICE, { exitCode: 3, code: 'refresh_unknown' });
    }

    return this.refresh(stored, held);
  }

  private lockLost(): Error {
    return this.errors.create('Another foxnose process took over; try again.', {
      exitCode: 1,
      code: 'lock_lost',
    });
  }

  private assertHeld(held: LockHandle): void {
    if (!held.stillHeld()) throw this.lockLost();
  }

  private async refresh(stored: StoredTokens, held: LockHandle): Promise<string> {
    const clean: StoredTokens = {
      accessToken: stored.accessToken,
      refreshToken: stored.refreshToken,
      accessExpiresAt: stored.accessExpiresAt,
    };
    // A holder that stalled (a keychain prompt, a suspended process) may have lost the lock to
    // a process that already rotated the token: stop before anything is written or sent.
    this.assertHeld(held);
    // The marker must be durable before the request leaves: a crash after it is sent must
    // still find the marker.
    const marked: StoredTokens = {
      ...clean,
      refreshing: { startedAt: this.now(), refreshTokenHash: sha256Hex(stored.refreshToken) },
    };
    // Every write below is conditional: a process that stalled inside a write and resumed
    // after losing the lock finds a different entry and writes nothing.
    if (!(await this.store.compareAndSet(this.profileId, fingerprint(stored), marked))) {
      throw this.lockLost();
    }
    held.touch();
    this.assertHeld(held);
    const ours = fingerprint(marked);

    let tokens: TokenResponse;
    try {
      tokens = await this.oauth.refresh(stored.refreshToken);
    } catch (err) {
      if (err instanceof RefreshRejected) {
        if (!(await this.store.compareAndSet(this.profileId, ours, null))) throw this.lockLost();
        throw this.errors.create('Your sign-in has expired or was revoked. Run foxnose login.', {
          exitCode: 3,
          code: 'not_authenticated',
        });
      }
      if (err instanceof RefreshNotAttempted) {
        if (!(await this.store.compareAndSet(this.profileId, ours, clean))) throw this.lockLost();
        throw this.errors.create(
          `The token refresh was refused (${err.error}). Try again shortly.`,
          {
            exitCode: err.status === 429 ? 7 : 1,
            code: err.error,
            status: err.status,
          },
        );
      }
      // Anything else leaves the outcome open: keep the marker.
      throw this.errors.create(UNKNOWN_ADVICE, { exitCode: 1, code: 'refresh_unknown' });
    }

    try {
      // If another process replaced the entry meanwhile, theirs stays and this run just uses
      // the token it was given.
      await this.store.compareAndSet(this.profileId, ours, {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        accessExpiresAt: this.now() + tokens.expiresIn * 1000,
      });
    } catch {
      // The old refresh token is consumed and the new pair was not saved: the marker stays, so
      // the next run asks for a login. This run still has a working access token.
    }
    return tokens.accessToken;
  }
}

/**
 * Runs `run` with a current token. After one 401 from an OAuth session it refreshes once and
 * runs again; a second 401 is the caller's error. A 401 means core refused the request before
 * processing it, so the rerun cannot repeat a write.
 */
export async function withAuthRetry<T>(
  session: TokenSession | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (!session) return run();
  const used = await session.getAccessToken();
  try {
    return await run();
  } catch (err) {
    if (!(err instanceof FoxnoseAPIError) || err.statusCode !== 401) throw err;
    await session.forceRefresh(used);
    return run();
  }
}
