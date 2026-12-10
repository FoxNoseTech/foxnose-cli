import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore, type KeyringLike, type StoredTokens } from '../src/auth/storage.js';
import { profileId, updateConfig } from '../src/config/store.js';

let dir: string;
let env: Record<string, string>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fx-store-'));
  env = { FOXNOSE_CONFIG_DIR: dir };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const tokens = (n: string): StoredTokens => ({
  accessToken: `fxm_${n}`,
  refreshToken: `fxmr_${n}`,
  accessExpiresAt: 1_000,
});
const credsPath = () => join(dir, 'credentials.json');

function fakeKeyring() {
  const data = new Map<string, string>();
  const calls: string[] = [];
  const keyring: KeyringLike = {
    Entry: class {
      constructor(
        private service: string,
        private account: string,
      ) {}
      private k() {
        return `${this.service}/${this.account}`;
      }
      setPassword(p: string) {
        calls.push('set');
        data.set(this.k(), p);
      }
      getPassword() {
        return data.get(this.k()) ?? null;
      }
      deletePassword() {
        return data.delete(this.k());
      }
    },
  };
  return { keyring, data, calls };
}

const throwingKeyring: KeyringLike = {
  Entry: class {
    setPassword(): void {
      throw new Error('no secret service');
    }
    getPassword(): string | null {
      throw new Error('no secret service');
    }
    deletePassword(): boolean {
      throw new Error('no secret service');
    }
  },
};

describe('credential store', () => {
  it('round-trips in the keychain under the foxnose-cli service', async () => {
    const { keyring, data } = fakeKeyring();
    const warns: string[] = [];
    const store = openStore({ keyring, warn: (m) => warns.push(m), env });
    expect(
      await store.set('p|o', {
        ...tokens('a'),
        refreshing: { startedAt: 5, refreshTokenHash: 'h' },
      }),
    ).toBe('keychain');
    expect(await store.get('p|o')).toEqual({
      ...tokens('a'),
      refreshing: { startedAt: 5, refreshTokenHash: 'h' },
    });
    expect([...data.keys()]).toEqual(['foxnose-cli/p|o']);
    expect(existsSync(credsPath())).toBe(false);
    expect(warns).toEqual([]);
  });

  it('falls back to the file with exactly one warning and reads it back', async () => {
    const warns: string[] = [];
    const store = openStore({ keyring: throwingKeyring, warn: (m) => warns.push(m), env });
    expect(await store.set('a', tokens('1'))).toBe('file');
    expect(await store.set('b', tokens('2'))).toBe('file');
    expect(warns).toHaveLength(1);
    expect(warns[0]).toBe(
      `OS keychain unavailable; credentials stored in ${credsPath()}, readable only by you`,
    );
    expect(await store.get('a')).toEqual(tokens('1'));
    expect(await store.get('b')).toEqual(tokens('2'));
    if (process.platform !== 'win32') expect(statSync(credsPath()).mode & 0o777).toBe(0o600);
  });

  it('falls back when the keychain module is missing (null)', async () => {
    const warns: string[] = [];
    const store = openStore({ keyring: null, warn: (m) => warns.push(m), env });
    expect(await store.set('a', tokens('1'))).toBe('file');
    expect(warns).toHaveLength(1);
  });

  it('uses the file without a warning for --insecure-storage', async () => {
    const { keyring, calls } = fakeKeyring();
    const warns: string[] = [];
    const store = openStore({ keyring, insecureStorage: true, warn: (m) => warns.push(m), env });
    expect(await store.set('a', tokens('1'))).toBe('file');
    expect(warns).toEqual([]);
    expect(calls).toEqual([]);
    expect(JSON.parse(readFileSync(credsPath(), 'utf8')).a.accessToken).toBe('fxm_1');
  });

  it('checks the store recorded in the profile first, then the other', async () => {
    const { keyring } = fakeKeyring();
    const warn = () => {};
    // Same id, different content in each store.
    const kc = openStore({ keyring, warn, env });
    await kc.set('p', tokens('keychain'));
    await openStore({ keyring, insecureStorage: true, warn, env }).set('p', tokens('file'));
    const id = profileId('https://x.test', 'o');
    const other = openStore({ keyring, warn, env });
    await kc.set(id, tokens('k2'));
    await openStore({ keyring, insecureStorage: true, warn, env }).set(id, tokens('f2'));
    const profile = {
      apiUrl: 'https://x.test',
      org: 'o',
      orgName: 'O',
      user: 'u',
      level: 'org',
      scope: 's',
      expiresAt: 'x',
    };
    await updateConfig((c) => ({ ...c, profiles: { [id]: { ...profile, storage: 'file' } } }), env);
    expect((await other.get(id))?.accessToken).toBe('fxm_f2');
    await updateConfig(
      (c) => ({ ...c, profiles: { [id]: { ...profile, storage: 'keychain' } } }),
      env,
    );
    expect((await other.get(id))?.accessToken).toBe('fxm_k2');
  });

  it('delete clears both stores', async () => {
    const { keyring, data } = fakeKeyring();
    const warn = () => {};
    await openStore({ keyring, warn, env }).set('a', tokens('k'));
    await openStore({ keyring, insecureStorage: true, warn, env }).set('a', tokens('f'));
    const store = openStore({ keyring, warn, env });
    await store.delete('a');
    expect(data.size).toBe(0);
    expect(JSON.parse(readFileSync(credsPath(), 'utf8'))).toEqual({});
    expect(await store.get('a')).toBeNull();
  });

  it('writing to the keychain removes a stale file copy', async () => {
    const { keyring } = fakeKeyring();
    const warn = () => {};
    await openStore({ keyring, insecureStorage: true, warn, env }).set('a', tokens('old'));
    await openStore({ keyring, warn, env }).set('a', tokens('new'));
    expect(JSON.parse(readFileSync(credsPath(), 'utf8'))).toEqual({});
  });

  it('keeps both profiles written concurrently through two stores on the file backend', async () => {
    const s1 = openStore({ keyring: null, insecureStorage: true, warn: () => {}, env });
    const s2 = openStore({ keyring: null, insecureStorage: true, warn: () => {}, env });
    await Promise.all([
      s1.set('one', tokens('1')),
      s2.set('two', tokens('2')),
      s1.set('three', tokens('3')),
    ]);
    expect(await s1.get('one')).toEqual(tokens('1'));
    expect(await s2.get('two')).toEqual(tokens('2'));
    expect(await s2.get('three')).toEqual(tokens('3'));
  });
});
