import { join } from 'node:path';
import type { StoredTokens } from '../sdk/types.js';
import { readConfig } from '../config/store.js';
import { CliError } from '../output/errors.js';
import { readJsonFile, updateJsonFile } from '../config/files.js';
import { configDir } from '../config/paths.js';

export type StoreKind = 'keychain' | 'file';

export type { StoredTokens };

export interface CredentialStore {
  get(id: string): Promise<StoredTokens | null>;
  set(id: string, tokens: StoredTokens): Promise<StoreKind>;
  delete(id: string): Promise<void>;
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
    return new keyring.Entry(SERVICE, id);
  };

  const unreadable = () =>
    new CliError(
      'The OS keychain could not be read; your sign-in is stored there. Try again, or run foxnose login --insecure-storage.',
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
    async delete(id: string): Promise<void> {
      try {
        (await entry(id)).deletePassword();
      } catch {
        /* nothing to delete, or no keychain */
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

  return {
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
        // If the keychain may hold the old entry but cannot be reached, it cannot be removed.
        if (inKeychain === 'unknown' && recordedStore(id) === 'keychain') throw unreadable();
        await file.set(id, tokens);
        if (inKeychain === 'present') {
          try {
            (await entry(id)).deletePassword();
          } catch {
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
      await keychain.delete(id);
      await file.delete(id);
    },
  };
}
