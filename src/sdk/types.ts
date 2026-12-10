// Interfaces the token session and the OAuth client depend on. Nothing here imports from the
// rest of the CLI: the lock, the credential store and error construction are injected, so this
// directory can move into the SDK unchanged.

import { createHash } from 'node:crypto';

export interface StoredTokens {
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds. */
  accessExpiresAt: number;
  /** Set while a refresh is in flight or its outcome is unknown. */
  refreshing?: { startedAt: number; refreshTokenHash: string };
}

/** What an entry must look like for a conditional write to go ahead. */
export type ExpectedEntry =
  'absent' | { refreshTokenHash: string | null; markerHash: string | null };

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

/** Identifies an entry by its refresh token and its marker, never by their values. */
export function fingerprint(tokens: StoredTokens | null): ExpectedEntry {
  if (!tokens) return 'absent';
  return {
    refreshTokenHash: sha(tokens.refreshToken),
    markerHash: tokens.refreshing
      ? sha(`${tokens.refreshing.startedAt}|${tokens.refreshing.refreshTokenHash}`)
      : null,
  };
}

export function matchesEntry(current: StoredTokens | null, expected: ExpectedEntry): boolean {
  const now = fingerprint(current);
  if (now === 'absent' || expected === 'absent') return now === expected;
  return (
    now.refreshTokenHash === expected.refreshTokenHash && now.markerHash === expected.markerHash
  );
}

/** Where the tokens of one profile live. */
export interface TokenStore {
  get(id: string): Promise<StoredTokens | null>;
  set(id: string, tokens: StoredTokens): Promise<unknown>;
  delete(id: string): Promise<void>;
  /**
   * Replaces (or, with null, removes) the entry only if it still matches `expected`, as one
   * critical section. Returns false and writes nothing otherwise.
   */
  compareAndSet(id: string, expected: ExpectedEntry, next: StoredTokens | null): Promise<boolean>;
}

/** Runs `fn` while holding a cross-process lock of this name. */
export type LockRunner = <T>(name: string, fn: (lock: LockHandle) => Promise<T>) => Promise<T>;

/** What the holder of a lock can ask about it while it holds it. */
export interface LockHandle {
  stillHeld(): boolean;
  touch(): void;
}

export interface ErrorSpec {
  exitCode: number;
  code: string;
  status?: number;
}

/** Builds the errors the session throws, so it never depends on the CLI's error class. */
export interface ErrorFactory {
  create(message: string, spec: ErrorSpec): Error;
}

export class PlainError extends Error {
  readonly exitCode: number;
  readonly code: string;
  readonly status?: number;
  constructor(message: string, spec: ErrorSpec) {
    super(message);
    this.name = 'PlainError';
    this.exitCode = spec.exitCode;
    this.code = spec.code;
    this.status = spec.status;
  }
}

export const plainErrors: ErrorFactory = {
  create: (message, spec) => new PlainError(message, spec),
};

export interface SessionDeps {
  lock: LockRunner;
  errors?: ErrorFactory;
  now?: () => number;
}
