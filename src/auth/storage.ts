import { join } from 'node:path';
import { readConfig } from '../config/store.js';
import { readJsonFile, updateJsonFile } from '../config/files.js';
import { configDir } from '../config/paths.js';

export type StoreKind = 'keychain' | 'file';

export interface StoredTokens {
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds. */
  accessExpiresAt: number;
  /** Set while a refresh is in flight or its outcome is unknown. */
  refreshing?: { startedAt: number; refreshTokenHash: string };
}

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

  const entry = async (id: string): Promise<KeyringEntry> => {
    const keyring = await loadKeyring();
    if (!keyring) throw new Error('keychain module unavailable');
    return new keyring.Entry(SERVICE, id);
  };

  const keychain = {
    async get(id: string): Promise<StoredTokens | null> {
      try {
        const raw = (await entry(id)).getPassword();
        return raw ? (JSON.parse(raw) as StoredTokens) : null;
      } catch {
        return null;
      }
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

  return {
    async get(id) {
      let recorded: StoreKind | undefined;
      try {
        recorded = readConfig(env).profiles[id]?.storage;
      } catch {
        recorded = undefined;
      }
      const first: StoreKind = recorded ?? (opts.insecureStorage ? 'file' : 'keychain');
      const order: StoreKind[] = first === 'file' ? ['file', 'keychain'] : ['keychain', 'file'];
      for (const kind of order) {
        const found = await (kind === 'file' ? file : keychain).get(id);
        if (found) return found;
      }
      return null;
    },

    async set(id, tokens) {
      if (!opts.insecureStorage) {
        try {
          await keychain.set(id, tokens);
          try {
            await file.delete(id); // no stale copy of an older login
          } catch {
            /* the new login is stored; an unreadable old file is reported on the next file write */
          }
          return 'keychain';
        } catch {
          if (!warned) {
            warned = true;
            opts.warn(
              `OS keychain unavailable; credentials stored in ${filePath()}, readable only by you`,
            );
          }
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
