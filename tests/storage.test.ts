import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeKeyring } from './helpers/fakeKeyring.js';
import {
  openStore,
  removeFileIfEmpty,
  type KeyringLike,
  type StoredTokens,
} from '../src/auth/storage.js';
import { withLock } from '../src/util/lock.js';
import { fingerprint } from '../src/sdk/types.js';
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
/** The keychain account of a profile: bound to the config directory as well. */
const account = (id: string, d = dir) =>
  `foxnose-cli/${id}|${createHash('sha256').update(realpathSync(d)).digest('hex').slice(0, 16)}`;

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
    expect([...data.keys()]).toEqual([account('p|o')]);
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
    const { keyring, data } = fakeKeyring();
    const warn = () => {};
    const id = profileId('https://x.test', 'o');
    // The same id with different content in each store.
    data.set(account(id), JSON.stringify(tokens('k2')));
    writeFileSync(credsPath(), JSON.stringify({ [id]: tokens('f2') }));
    const other = openStore({ keyring, warn, env });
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

  it('writes an existing entry only where it lives: a file entry stays in the file', async () => {
    const { keyring, data } = fakeKeyring();
    const warn = () => {};
    await openStore({ keyring, insecureStorage: true, warn, env }).set('a', tokens('old'));
    expect(await openStore({ keyring, warn, env }).set('a', tokens('new'))).toBe('file');
    expect(JSON.parse(readFileSync(credsPath(), 'utf8')).a.accessToken).toBe('fxm_new');
    expect(data.size).toBe(0);
  });

  it('an existing keychain entry is never moved to the file when the keychain write fails', async () => {
    const { keyring, data, controls } = fakeKeyring();
    const warns: string[] = [];
    const store = openStore({ keyring, warn: (m) => warns.push(m), env });
    await store.set('a', tokens('1'));
    controls.failSet = true;
    await expect(store.set('a', tokens('2'))).rejects.toMatchObject({
      exitCode: 1,
      code: 'keychain_unavailable',
    });
    expect(existsSync(credsPath())).toBe(false);
    expect(warns).toEqual([]);
    controls.failSet = false;
    expect(JSON.parse(data.get(account('a')) as string).accessToken).toBe('fxm_1');
    expect(await store.set('a', tokens('3'))).toBe('keychain');
  });

  it('a fresh login falls back to the file even when the keychain refuses writes', async () => {
    const { keyring, controls } = fakeKeyring();
    controls.failSet = true;
    const store = openStore({ keyring, warn: () => {}, env });
    expect(await store.set('fresh', tokens('1'))).toBe('file');
  });

  it('--insecure-storage migrates an existing keychain entry to the file and removes it', async () => {
    const { keyring, data } = fakeKeyring();
    const warn = () => {};
    await openStore({ keyring, warn, env }).set('a', tokens('k'));
    expect(
      await openStore({ keyring, insecureStorage: true, warn, env }).set('a', tokens('f')),
    ).toBe('file');
    expect(data.size).toBe(0);
    expect(JSON.parse(readFileSync(credsPath(), 'utf8')).a.accessToken).toBe('fxm_f');
  });

  describe('undoing a migration to the file', () => {
    /** A keychain whose entry cannot be removed; `onDelete` runs just before it fails. */
    const stuckKeyring = (onDelete: () => void) => {
      const fake = fakeKeyring();
      const Entry = fake.keyring.Entry;
      return {
        fake,
        stuck: {
          Entry: class extends Entry {
            deletePassword(): boolean {
              onDelete();
              throw new Error('locked');
            }
          },
        } as KeyringLike,
      };
    };

    it('removes a credentials file it created, when nothing else is in it', async () => {
      const { fake, stuck } = stuckKeyring(() => {});
      await openStore({ keyring: fake.keyring, warn: () => {}, env }).set('a', tokens('k'));
      await expect(
        openStore({ keyring: stuck, insecureStorage: true, warn: () => {}, env }).set(
          'a',
          tokens('f'),
        ),
      ).rejects.toMatchObject({ exitCode: 1 });
      expect(existsSync(credsPath())).toBe(false);
    });

    it('keeps an entry another process wrote meanwhile, and removes only its own', async () => {
      const { fake, stuck } = stuckKeyring(() => {
        writeFileSync(
          credsPath(),
          JSON.stringify({ ...JSON.parse(readFileSync(credsPath(), 'utf8')), other: tokens('o') }),
        );
      });
      await openStore({ keyring: fake.keyring, warn: () => {}, env }).set('a', tokens('k'));
      expect(existsSync(credsPath())).toBe(false);
      await expect(
        openStore({ keyring: stuck, insecureStorage: true, warn: () => {}, env }).set(
          'a',
          tokens('f'),
        ),
      ).rejects.toMatchObject({ exitCode: 1 });
      expect(JSON.parse(readFileSync(credsPath(), 'utf8'))).toEqual({ other: tokens('o') });
    });
  });

  describe('removeFileIfEmpty', () => {
    it('waits for the file lock, and keeps an entry written while it waited', async () => {
      const saved = process.env.FOXNOSE_CONFIG_DIR;
      process.env.FOXNOSE_CONFIG_DIR = dir;
      try {
        writeFileSync(credsPath(), '{}\n');
        let removal: Promise<void> | undefined;
        await withLock('credentials.json', async () => {
          removal = removeFileIfEmpty(credsPath());
          // Without the lock the removal would already be done by now.
          await new Promise((r) => setTimeout(r, 200));
          expect(existsSync(credsPath())).toBe(true);
          // Another process's write lands inside the window between check and removal.
          writeFileSync(credsPath(), JSON.stringify({ other: tokens('o') }));
        });
        await removal;
        expect(JSON.parse(readFileSync(credsPath(), 'utf8'))).toEqual({ other: tokens('o') });
      } finally {
        if (saved === undefined) delete process.env.FOXNOSE_CONFIG_DIR;
        else process.env.FOXNOSE_CONFIG_DIR = saved;
      }
    });

    it('removes an empty file', async () => {
      const saved = process.env.FOXNOSE_CONFIG_DIR;
      process.env.FOXNOSE_CONFIG_DIR = dir;
      try {
        writeFileSync(credsPath(), '{}\n');
        await removeFileIfEmpty(credsPath());
        expect(existsSync(credsPath())).toBe(false);
      } finally {
        if (saved === undefined) delete process.env.FOXNOSE_CONFIG_DIR;
        else process.env.FOXNOSE_CONFIG_DIR = saved;
      }
    });
  });

  describe('reading', () => {
    const KEYCHAIN_MSG =
      'The OS keychain could not be used; your sign-in is stored there. Try again, run foxnose login --insecure-storage, or foxnose logout --force.';

    const record = (id: string) =>
      updateConfig(
        (c) => ({
          ...c,
          profiles: {
            [id]: {
              apiUrl: 'https://x.test',
              org: 'o',
              orgName: 'O',
              user: 'u',
              level: 'org',
              scope: 's',
              expiresAt: 'x',
              storage: 'keychain',
            },
          },
        }),
        env,
      );

    it('a keychain read error for a profile not recorded as keychain reads as null', async () => {
      const { keyring, controls } = fakeKeyring();
      controls.failGet = true;
      expect(await openStore({ keyring, warn: () => {}, env }).get('unrecorded')).toBeNull();
    });

    it('a keychain read error for a keychain profile is not "not logged in"', async () => {
      const { keyring, controls } = fakeKeyring();
      const store = openStore({ keyring, warn: () => {}, env });
      const id = profileId('https://x.test', 'o');
      await store.set(id, tokens('1'));
      await record(id);
      const a = id;
      controls.failGet = true;
      await expect(store.get(a)).rejects.toMatchObject({
        exitCode: 1,
        code: 'keychain_unavailable',
        message: KEYCHAIN_MSG,
      });
      controls.failGet = false;
      expect((await store.get(a))?.accessToken).toBe('fxm_1');
    });

    it('a file entry is still found when the keychain cannot be read', async () => {
      const { keyring, controls } = fakeKeyring();
      await openStore({ keyring, insecureStorage: true, warn: () => {}, env }).set(
        'a',
        tokens('f'),
      );
      controls.failGet = true;
      expect((await openStore({ keyring, warn: () => {}, env }).get('a'))?.accessToken).toBe(
        'fxm_f',
      );
    });

    it('a missing keychain module reads as null for a profile never recorded in the keychain', async () => {
      const store = openStore({ keyring: null, warn: () => {}, env });
      expect(await store.get('never')).toBeNull();
    });

    it('a missing keychain module is an error for a profile recorded as keychain', async () => {
      const id = profileId('https://x.test', 'o');
      await updateConfig(
        (c) => ({
          ...c,
          profiles: {
            [id]: {
              apiUrl: 'https://x.test',
              org: 'o',
              orgName: 'O',
              user: 'u',
              level: 'org',
              scope: 's',
              expiresAt: 'x',
              storage: 'keychain',
            },
          },
        }),
        env,
      );
      await expect(openStore({ keyring: null, warn: () => {}, env }).get(id)).rejects.toMatchObject(
        {
          code: 'keychain_unavailable',
        },
      );
    });

    it('with the keychain module missing, a keychain profile is never written to the file', async () => {
      const id = profileId('https://x.test', 'o');
      await record(id);
      const store = openStore({ keyring: null, warn: () => {}, env });
      await expect(store.set(id, tokens('1'))).rejects.toMatchObject({
        code: 'keychain_unavailable',
      });
      expect(existsSync(credsPath())).toBe(false);
    });

    it('--insecure-storage writes the file when the keychain is unreachable, and warns', async () => {
      const id = profileId('https://x.test', 'o');
      await record(id);
      const warns: string[] = [];
      const insecure = openStore({
        keyring: null,
        insecureStorage: true,
        warn: (m) => warns.push(m),
        env,
      });
      expect(await insecure.set(id, tokens('1'))).toBe('file');
      expect(warns.join()).toContain('not removed');
      // Once the profile records the file, reads find it first.
      await updateConfig(
        (c) => ({ ...c, profiles: { [id]: { ...c.profiles[id]!, storage: 'file' } } }),
        env,
      );
      expect((await openStore({ keyring: null, warn: () => {}, env }).get(id))?.accessToken).toBe(
        'fxm_1',
      );
    });

    it('an unparseable keychain entry is an error, not null', async () => {
      const { keyring, data } = fakeKeyring();
      data.set(account('a'), '{not json');
      await expect(openStore({ keyring, warn: () => {}, env }).get('a')).rejects.toMatchObject({
        exitCode: 1,
      });
    });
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

describe('keychain accounts and deletes', () => {
  it('two config directories never share a keychain entry', async () => {
    const { keyring, data } = fakeKeyring();
    const dir2 = mkdtempSync(join(tmpdir(), 'fx-store2-'));
    try {
      const a = openStore({ keyring, warn: () => {}, env });
      const b = openStore({ keyring, warn: () => {}, env: { FOXNOSE_CONFIG_DIR: dir2 } });
      await a.set('p|o', tokens('a'));
      expect(await b.get('p|o')).toBeNull();
      await b.set('p|o', tokens('b'));
      expect(data.size).toBe(2);
      expect((await a.get('p|o'))?.accessToken).toBe('fxm_a');
      expect([...data.keys()]).toContain(account('p|o', dir2));
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  it('the same directory spelled differently shares one entry', async () => {
    const { keyring } = fakeKeyring();
    const link = `${dir}-link`;
    symlinkSync(dir, link);
    try {
      const a = openStore({ keyring, warn: () => {}, env });
      const b = openStore({ keyring, warn: () => {}, env: { FOXNOSE_CONFIG_DIR: `${link}/` } });
      await a.set('p|o', tokens('a'));
      expect((await b.get('p|o'))?.accessToken).toBe('fxm_a');
    } finally {
      rmSync(link, { force: true });
    }
  });

  it('compareAndSet writes only while the entry still matches', async () => {
    const { keyring } = fakeKeyring();
    const store = openStore({ keyring, warn: () => {}, env });
    expect(await store.compareAndSet('a', 'absent', tokens('1'))).toBe(true);
    expect(await store.compareAndSet('a', 'absent', tokens('2'))).toBe(false);
    expect(await store.compareAndSet('a', fingerprint(tokens('9')), tokens('3'))).toBe(false);
    expect((await store.get('a'))?.refreshToken).toBe('fxmr_1');
    expect(await store.compareAndSet('a', fingerprint(tokens('1')), tokens('4'))).toBe(true);
    // A different marker is a different entry.
    const marked = { ...tokens('4'), refreshing: { startedAt: 1, refreshTokenHash: 'h' } };
    expect(await store.compareAndSet('a', fingerprint(tokens('4')), marked)).toBe(true);
    expect(await store.compareAndSet('a', fingerprint(tokens('4')), null)).toBe(false);
    expect(await store.compareAndSet('a', fingerprint(marked), null)).toBe(true);
    expect(await store.get('a')).toBeNull();
  });

  it('a failed keychain delete of a present entry is an error, and the file copy still goes', async () => {
    const { keyring, data } = fakeKeyring();
    const store = openStore({ keyring, warn: () => {}, env });
    await store.set('a', tokens('k'));
    await store.setIn('file', 'a', tokens('f'));
    const Entry = keyring.Entry;
    const failing: KeyringLike = {
      Entry: class extends Entry {
        deletePassword(): boolean {
          throw new Error('locked');
        }
      },
    };
    const broken = openStore({ keyring: failing, warn: () => {}, env });
    await expect(broken.delete('a')).rejects.toMatchObject({ code: 'keychain_unavailable' });
    expect(data.size).toBe(1);
    expect(await broken.getFrom('file', 'a')).toBeNull();
  });

  it('reads, writes and deletes one backend at a time', async () => {
    const { keyring } = fakeKeyring();
    const store = openStore({ keyring, warn: () => {}, env });
    await store.setIn('keychain', 'a', tokens('k'));
    await store.setIn('file', 'a', tokens('f'));
    expect((await store.getFrom('keychain', 'a'))?.accessToken).toBe('fxm_k');
    expect((await store.getFrom('file', 'a'))?.accessToken).toBe('fxm_f');
    await store.deleteFrom('keychain', 'a');
    expect(await store.getFrom('keychain', 'a')).toBeNull();
    expect((await store.getFrom('file', 'a'))?.accessToken).toBe('fxm_f');
  });
});
