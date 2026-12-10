import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { join } from 'node:path';
import { fingerprint, matchesEntry, type ExpectedEntry, type StoredTokens } from '../sdk/types.js';
import { withLock } from '../util/lock.js';
import { readConfig } from '../config/store.js';
import { CliError } from '../output/errors.js';
import { readJsonFile, updateJsonFile } from '../config/files.js';
import { configDir } from '../config/paths.js';

/**
 * Removes a credentials file only when nothing is in it: another login's entry stays. The
 * check and the removal happen under the lock that every write to the file takes, so an entry
 * added in between cannot be lost.
 */
export async function removeFileIfEmpty(path: string): Promise<void> {
  await withLock(
    basename(path),
    async () => {
      try {
        if (Object.keys(JSON.parse(readFileSync(path, 'utf8'))).length === 0) {
          rmSync(path, { force: true });
        }
      } catch {
        // Unreadable or already gone: leave it alone.
      }
    },
    { dir: dirname(path) },
  );
}

export type StoreKind = 'keychain' | 'file';

export type { StoredTokens };

/** What a conditional write did, captured inside its critical section. */
export interface WriteReceipt {
  written: boolean;
  /** Where the entry was written; null when nothing was, or the entry was deleted. */
  backend: StoreKind | null;
  /** The fingerprint of exactly what was written. */
  fingerprint: ExpectedEntry;
}

/** A write that failed half-way and could not be undone: the receipt says what is left. */
export class PartialWriteError extends CliError {
  constructor(
    message: string,
    readonly receipt: WriteReceipt,
  ) {
    super(message, { exitCode: 1, code: 'keychain_unavailable' });
    this.name = 'PartialWriteError';
  }
}

export interface CredentialStore {
  get(id: string): Promise<StoredTokens | null>;
  set(id: string, tokens: StoredTokens): Promise<StoreKind>;
  delete(id: string): Promise<void>;
  /** Like `compareAndSet`, with a receipt of what was written and where. */
  writeIfMatches(
    id: string,
    expected: ExpectedEntry,
    next: StoredTokens | null,
  ): Promise<WriteReceipt>;
  /** Conditional replace or (null) delete; see `TokenStore.compareAndSet`. */
  compareAndSet(id: string, expected: ExpectedEntry, next: StoredTokens | null): Promise<boolean>;
  /** Like `compareAndSet`, but on one backend only (used to undo a write there). */
  compareAndSetIn(
    kind: StoreKind,
    id: string,
    expected: ExpectedEntry,
    next: StoredTokens | null,
  ): Promise<boolean>;
  /** The entry in one backend only. Throws when that backend cannot be read. */
  getFrom(kind: StoreKind, id: string): Promise<StoredTokens | null>;
  /** Writes one backend only, leaving the other untouched. */
  setIn(kind: StoreKind, id: string, tokens: StoredTokens): Promise<void>;
  /** Removes the entry from one backend only. */
  deleteFrom(kind: StoreKind, id: string): Promise<void>;
}

/** The part of `@napi-rs/keyring` the CLI uses. */
export interface KeyringEntry {
  setPassword(password: string): void;
  getPassword(): string | null;
  deletePassword(): boolean;
}
export interface KeyringLike {
  Entry: new (service: string, account: string) => KeyringEntry;
}

export interface OpenStoreOptions {
  insecureStorage?: boolean;
  /** Undefined loads the OS keychain module; null means there is none. */
  keyring?: KeyringLike | null;
  warn: (msg: string) => void;
  env?: Record<string, string | undefined>;
}

const SERVICE = 'foxnose-cli';

export function openStore(opts: OpenStoreOptions): CredentialStore {
  const env = opts.env ?? process.env;
  const filePath = () => join(configDir(env), 'credentials.json');
  let keyringPromise: Promise<KeyringLike | null> | undefined;
  let warned = false;

  const loadKeyring = (): Promise<KeyringLike | null> => {
    if (opts.keyring !== undefined) return Promise.resolve(opts.keyring);
    keyringPromise ??= import('@napi-rs/keyring').then(
      (mod) => mod as unknown as KeyringLike,
      () => null,
    );
    return keyringPromise;
  };

  /** Thrown by the keychain wrapper when the native module cannot be loaded at all. */
  class KeychainModuleMissing extends Error {}

  const entry = async (id: string): Promise<KeyringEntry> => {
    const keyring = await loadKeyring();
    if (!keyring) throw new KeychainModuleMissing('keychain module unavailable');
    return new keyring.Entry(SERVICE, account(id));
  };

  // The keychain is per OS user, while locks and config are per config directory: two
  // directories must not share an entry, or their refreshes would not exclude each other.
  const canonicalDir = (): string => {
    const dir = resolve(configDir(env));
    try {
      return realpathSync(dir);
    } catch {
      return dir;
    }
  };
  const account = (id: string) =>
    `${id}|${createHash('sha256').update(canonicalDir()).digest('hex').slice(0, 16)}`;

  const unreadable = () =>
    new CliError(
      'The OS keychain could not be used; your sign-in is stored there. Try again, run foxnose login --insecure-storage, or foxnose logout --force.',
      { exitCode: 1, code: 'keychain_unavailable' },
    );

  const keychain = {
    /** Throws when the keychain cannot be read, or holds something that is not a login. */
    async get(id: string): Promise<StoredTokens | null> {
      const raw = (await entry(id)).getPassword();
      if (!raw) return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = undefined;
      }
      if (
        parsed === null ||
        typeof parsed !== 'object' ||
        typeof (parsed as StoredTokens).accessToken !== 'string' ||
        typeof (parsed as StoredTokens).refreshToken !== 'string'
      ) {
        throw new CliError(
          'The sign-in stored in the OS keychain is unreadable. Run foxnose login.',
          {
            exitCode: 1,
            code: 'keychain_unreadable',
          },
        );
      }
      return parsed as StoredTokens;
    },
    async set(id: string, tokens: StoredTokens): Promise<void> {
      (await entry(id)).setPassword(JSON.stringify(tokens));
    },
    /** A failed delete is an error unless the entry is provably absent or cannot exist. */
    async delete(id: string): Promise<void> {
      try {
        (await entry(id)).deletePassword();
      } catch {
        const presence = await keychainPresence(id);
        if (
          presence === 'present' ||
          (presence === 'unknown' && recordedStore(id) === 'keychain')
        ) {
          throw unreadable();
        }
      }
    },
  };

  const file = {
    async get(id: string): Promise<StoredTokens | null> {
      return readJsonFile<Record<string, StoredTokens>>(filePath())?.[id] ?? null;
    },
    async set(id: string, tokens: StoredTokens): Promise<void> {
      await updateJsonFile<Record<string, StoredTokens>>(filePath(), 0o600, (cur) => ({
        ...cur,
        [id]: tokens,
      }));
    },
    async delete(id: string): Promise<void> {
      if (!readJsonFile<Record<string, StoredTokens>>(filePath())?.[id]) return;
      await updateJsonFile<Record<string, StoredTokens>>(filePath(), 0o600, (cur) => {
        const next = { ...cur };
        delete next[id];
        return next;
      });
    },
  };

  const recordedStore = (id: string): StoreKind | undefined => {
    try {
      return readConfig(env).profiles[id]?.storage;
    } catch {
      return undefined;
    }
  };

  /** Where `get` looks first: the recorded store, else the keychain unless --insecure-storage. */
  const lookupOrder = (id: string): StoreKind[] => {
    const first: StoreKind = recordedStore(id) ?? (opts.insecureStorage ? 'file' : 'keychain');
    return first === 'file' ? ['file', 'keychain'] : ['keychain', 'file'];
  };

  type Presence = 'present' | 'absent' | 'unknown';

  const keychainPresence = async (id: string): Promise<Presence> => {
    try {
      return (await keychain.get(id)) ? 'present' : 'absent';
    } catch {
      // Including a missing module: an entry may exist that this process cannot see.
      return 'unknown';
    }
  };

  const filePresence = async (id: string): Promise<boolean> => {
    try {
      return (await file.get(id)) !== null;
    } catch {
      return false; // an unreadable file is dealt with by the write that follows
    }
  };

  const store: CredentialStore = {
    async get(id) {
      const recorded = recordedStore(id);
      let keychainError: unknown;
      for (const kind of lookupOrder(id)) {
        if (kind === 'file') {
          const found = await file.get(id);
          if (found) return found;
          continue;
        }
        try {
          const found = await keychain.get(id);
          if (found) return found;
        } catch (err) {
          if (err instanceof CliError) throw err; // an unreadable entry is not a missing one
          keychainError = err;
        }
      }
      // The keychain could not be read and the file has nothing. Only a profile recorded as
      // stored in the keychain can have a login there; for any other, nothing is signed in.
      if (keychainError !== undefined && recorded === 'keychain') throw unreadable();
      return null;
    },

    /**
     * An existing entry is rewritten where it lives, and a failed write is an error: moving it
     * would leave the old, unmarked copy behind for a later read to find. Only a login with no
     * entry anywhere may fall back to the file.
     */
    async set(id, tokens) {
      const [firstKind] = lookupOrder(id);
      const inFile = await filePresence(id);
      const inKeychain = await keychainPresence(id);

      if (opts.insecureStorage) {
        // An explicit choice of the file: move the entry, and make sure no copy stays behind.
        // A keychain that cannot be reached cannot be cleaned, and must not trap the user: the
        // file is written and the old entry, if any, is left for a later logout to remove.
        const priorFile = await file.get(id).catch(() => null);
        const fileExisted = existsSync(filePath());
        await file.set(id, tokens);
        if (inKeychain === 'unknown' && recordedStore(id) === 'keychain') {
          opts.warn(
            'The OS keychain could not be reached, so an older sign-in stored there was not removed.',
          );
        }
        if (inKeychain === 'present') {
          try {
            (await entry(id)).deletePassword();
          } catch {
            // The old entry stays where it is, so the file must go back to what it was: a
            // failed write changes nothing. If even that fails, say what is left behind.
            try {
              if (priorFile) await file.set(id, priorFile);
              else await file.delete(id);
              if (!fileExisted) await removeFileIfEmpty(filePath());
            } catch {
              throw new PartialWriteError(unreadable().message, {
                written: true,
                backend: 'file',
                fingerprint: fingerprint(tokens),
              });
            }
            throw unreadable();
          }
        }
        return 'file';
      }

      if (inKeychain === 'present' && !(inFile && firstKind === 'file')) {
        try {
          await keychain.set(id, tokens);
        } catch {
          throw unreadable();
        }
        return 'keychain';
      }
      if (inFile) {
        await file.set(id, tokens);
        return 'file';
      }
      if (inKeychain === 'unknown' && recordedStore(id) === 'keychain') throw unreadable();

      try {
        await keychain.set(id, tokens);
        return 'keychain';
      } catch {
        if (!warned) {
          warned = true;
          opts.warn(
            `OS keychain unavailable; credentials stored in ${filePath()}, readable only by you`,
          );
        }
      }
      await file.set(id, tokens);
      return 'file';
    },

    async delete(id) {
      let failure: unknown;
      try {
        await keychain.delete(id);
      } catch (err) {
        failure = err;
      }
      await file.delete(id);
      if (failure !== undefined) throw failure;
    },

    /**
     * Read, compare and write as one critical section under a short lock of its own, so a
     * writer that was stalled and resumed cannot overwrite what another process stored since.
     */
    async compareAndSet(id, expected, next) {
      return (await store.writeIfMatches(id, expected, next)).written;
    },

    async writeIfMatches(id, expected, next) {
      const name = `cas-${createHash('sha256').update(account(id)).digest('hex').slice(0, 24)}`;
      return withLock(
        name,
        async (): Promise<WriteReceipt> => {
          let current: StoredTokens | null = null;
          try {
            current = await store.get(id);
          } catch (err) {
            // Nothing is known about an unreachable keychain: only a write that expects
            // nothing may go on, and the write itself reports what it cannot do.
            if (expected !== 'absent') throw err;
          }
          if (!matchesEntry(current, expected)) {
            return { written: false, backend: null, fingerprint: fingerprint(current) };
          }
          if (next === null) {
            await store.delete(id);
            return { written: true, backend: null, fingerprint: 'absent' };
          }
          try {
            await store.set(id, next);
          } catch (err) {
            if (err instanceof PartialWriteError) {
              throw new PartialWriteError(err.message, {
                ...err.receipt,
                fingerprint: fingerprint(next),
              });
            }
            throw err;
          }
          let backend: StoreKind = 'keychain';
          try {
            const inFile = await file.get(id);
            if (inFile?.refreshToken === next.refreshToken) backend = 'file';
          } catch {
            /* the entry went to the keychain */
          }
          return { written: true, backend, fingerprint: fingerprint(next) };
        },
        { dir: configDir(env) },
      );
    },

    async compareAndSetIn(kind, id, expected, next) {
      const name = `cas-${createHash('sha256').update(account(id)).digest('hex').slice(0, 24)}`;
      return withLock(
        name,
        async () => {
          let current: StoredTokens | null = null;
          try {
            current = await store.getFrom(kind, id);
          } catch (err) {
            if (expected !== 'absent') throw err;
          }
          if (!matchesEntry(current, expected)) return false;
          if (next === null) await store.deleteFrom(kind, id);
          else await store.setIn(kind, id, next);
          return true;
        },
        { dir: configDir(env) },
      );
    },

    getFrom(kind, id) {
      return kind === 'file' ? file.get(id) : keychain.get(id);
    },
    async setIn(kind, id, tokens) {
      if (kind === 'file') return file.set(id, tokens);
      try {
        await keychain.set(id, tokens);
      } catch {
        throw unreadable();
      }
    },
    deleteFrom(kind, id) {
      return kind === 'file' ? file.delete(id) : keychain.delete(id);
    },
  };
  return store;
}
