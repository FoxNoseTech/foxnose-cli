import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { FoxnoseAPIError, JWTAuth, SecureKeyAuth } from '@foxnose/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cliErrors, createTokenSession, resolveAuth } from '../src/auth/credentials.js';
import { openStore, type CredentialStore, type StoredTokens } from '../src/auth/storage.js';
import { installFetchGuard } from '../src/net/fetchGuard.js';
import { RefreshOutcomeUnknown } from '../src/sdk/oauthClient.js';
import { TokenSession, sha256Hex, withAuthRetry } from '../src/sdk/tokenSession.js';
import { withLock } from '../src/util/lock.js';
import { updateConfig } from '../src/config/store.js';
import { fakeKeyring } from './helpers/fakeKeyring.js';
import { MockCore } from './helpers/mockCore.js';

let core: MockCore;
let dir: string;
let env: Record<string, string>;
let store: CredentialStore;
const PROFILE = 'p|org';

beforeEach(async () => {
  core = await new MockCore().start();
  dir = mkdtempSync(join(tmpdir(), 'fx-sess-'));
  env = { FOXNOSE_CONFIG_DIR: dir };
  store = openStore({ keyring: null, insecureStorage: true, warn: () => {}, env });
});
afterEach(async () => {
  vi.useRealTimers();
  await core.stop();
  rmSync(dir, { recursive: true, force: true });
});

const session = (over: Partial<Parameters<typeof createTokenSession>[0]> = {}) =>
  createTokenSession({
    profileId: PROFILE,
    apiUrl: core.origin,
    env,
    store,
    fetchImpl: fetch,
    ...over,
  });

/** Stores a login whose access token has expired. */
async function seedExpired() {
  const t = core.issue();
  await store.set(PROFILE, {
    accessToken: t.accessToken,
    refreshToken: t.refreshToken,
    accessExpiresAt: Date.now() - 1000,
  });
  return t;
}

describe('getAccessToken', () => {
  it('returns a fresh token without a lock or a request', async () => {
    const t = core.issue();
    await store.set(PROFILE, {
      accessToken: t.accessToken,
      refreshToken: t.refreshToken,
      accessExpiresAt: Date.now() + 3_600_000,
    });
    expect(await session().getAccessToken()).toBe(t.accessToken);
    expect(core.seen).toEqual([]);
  });

  it('refreshes an expired token, stores the new pair without a marker', async () => {
    const t = await seedExpired();
    const token = await session().getAccessToken();
    expect(token).not.toBe(t.accessToken);
    const stored = (await store.get(PROFILE)) as StoredTokens;
    expect(stored.accessToken).toBe(token);
    expect(stored.refreshing).toBeUndefined();
    expect(stored.accessExpiresAt).toBeGreaterThan(Date.now() + 3_000_000);
  });

  it('refreshes when under 120 s are left', async () => {
    const t = core.issue();
    await store.set(PROFILE, {
      accessToken: t.accessToken,
      refreshToken: t.refreshToken,
      accessExpiresAt: Date.now() + 60_000,
    });
    expect(await session().getAccessToken()).not.toBe(t.accessToken);
  });

  it('exits 3 when nothing is stored', async () => {
    await expect(session().getAccessToken()).rejects.toMatchObject({ exitCode: 3 });
  });

  it('writes the marker before the refresh request is sent', async () => {
    const t = await seedExpired();
    let markerAtRequest: StoredTokens | null = null;
    const base = fetch;
    const spy: typeof fetch = async (input, init) => {
      markerAtRequest = await store.get(PROFILE);
      return base(input, init);
    };
    await session({ fetchImpl: spy }).getAccessToken();
    expect(markerAtRequest).toMatchObject({
      refreshing: { refreshTokenHash: sha256Hex(t.refreshToken) },
    });
  });

  it('five sessions in one process: one refresh, all get the new token, the grant lives', async () => {
    const t = await seedExpired();
    const tokens = await Promise.all([1, 2, 3, 4, 5].map(() => session().getAccessToken()));
    expect(new Set(tokens).size).toBe(1);
    expect(core.refreshCount()).toBe(1);
    expect(core.grantAlive(t.grant)).toBe(true);
  });

  it('five separate processes: one refresh, all get the new token, the grant lives', async () => {
    const out = join(dir, 'worker.mjs');
    await build({
      entryPoints: ['tests/fixtures/refreshWorker.ts'],
      outfile: out,
      bundle: true,
      platform: 'node',
      format: 'esm',
      logLevel: 'silent',
      external: ['@napi-rs/keyring'],
      banner: {
        js: "import { createRequire as c } from 'node:module'; const require = c(import.meta.url);",
      },
    });
    const t = await seedExpired();
    const run = () =>
      new Promise<string>((resolve) => {
        let stdout = '';
        const child = spawn(process.execPath, [out, core.origin, PROFILE], {
          env: { ...process.env, ...env },
        });
        child.stdout.on('data', (d) => (stdout += d));
        child.on('close', () => resolve(stdout));
      });
    const results = (await Promise.all([1, 2, 3, 4, 5].map(run))).map((s) => JSON.parse(s));
    expect(results.every((r) => typeof r.token === 'string')).toBe(true);
    expect(new Set(results.map((r) => r.token)).size).toBe(1);
    expect(core.refreshCount()).toBe(1);
    expect(core.grantAlive(t.grant)).toBe(true);
  }, 30_000);
});

describe('a refresh whose outcome is unknown', () => {
  it('dropped response: exit 1, marker set, a second process refuses and the grant is not reused', async () => {
    const t = await seedExpired();
    core.mode = 'drop';
    await expect(session().getAccessToken()).rejects.toMatchObject({
      exitCode: 1,
      code: 'refresh_unknown',
    });
    expect((await store.get(PROFILE))?.refreshing?.refreshTokenHash).toBe(
      sha256Hex(t.refreshToken),
    );
    core.mode = 'ok';
    await expect(session().getAccessToken()).rejects.toMatchObject({
      exitCode: 3,
      code: 'refresh_unknown',
    });
    expect(core.refreshCount()).toBe(1);
    expect(core.grantAlive(t.grant)).toBe(true);
  });

  it.each(['empty200', 'short200'] as const)(
    'a %s answer keeps the marker and is never retried',
    async (mode) => {
      const t = await seedExpired();
      core.mode = mode;
      await expect(session().getAccessToken()).rejects.toMatchObject({
        exitCode: 1,
        code: 'refresh_unknown',
      });
      core.mode = 'ok';
      await expect(session().getAccessToken()).rejects.toMatchObject({ exitCode: 3 });
      expect(core.refreshCount()).toBe(1);
      expect(core.grantAlive(t.grant)).toBe(true);
    },
  );

  it('returns the old access token while it is still valid', async () => {
    const t = core.issue();
    await store.set(PROFILE, {
      accessToken: t.accessToken,
      refreshToken: t.refreshToken,
      accessExpiresAt: Date.now() + 60_000,
      refreshing: { startedAt: Date.now(), refreshTokenHash: sha256Hex(t.refreshToken) },
    });
    expect(await session().getAccessToken()).toBe(t.accessToken);
    expect(core.seen).toEqual([]);
  });

  it('a lock broken after a stall still does not refresh: the breaker sees the marker', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'Date'] });
    const t = core.issue();
    await store.set(PROFILE, {
      accessToken: t.accessToken,
      refreshToken: t.refreshToken,
      accessExpiresAt: Date.now() - 1000,
    });
    let refreshes = 0;
    let release!: () => void;
    const stalled = new Promise<never>(
      (_, reject) => (release = () => reject(new RefreshOutcomeUnknown())),
    );
    const stubOAuth = {
      refresh: () => {
        refreshes += 1;
        return stalled;
      },
    };
    const lock =
      (heartbeat: boolean) =>
      <T>(name: string, fn: Parameters<typeof withLock<T>>[1]) =>
        withLock(name, fn, { dir, heartbeat, waitMs: 120_000 });
    const mk = (heartbeat: boolean) =>
      new TokenSession(PROFILE, store, stubOAuth as never, {
        lock: lock(heartbeat),
        errors: cliErrors,
      });
    const first = mk(false).getAccessToken();
    first.catch(() => {});
    await vi.advanceTimersByTimeAsync(100);
    expect(refreshes).toBe(1);
    const second = mk(true).getAccessToken();
    const secondResult = second.catch((e) => e);
    await vi.advanceTimersByTimeAsync(35_000);
    expect(await secondResult).toMatchObject({ exitCode: 3, code: 'refresh_unknown' });
    expect(refreshes).toBe(1);
    release();
    await vi.advanceTimersByTimeAsync(1000);
  });
});

describe('a holder that stalls and loses the lock', () => {
  /** A store whose nth call of `op` blocks until released; the stalled holder runs no heartbeat. */
  function stallable(op: 'get' | 'cas', nth: number) {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const wrapped = {
      get: async (id: string) => {
        const value = await store.get(id);
        // The read finishes, then the process stalls before it can use the value.
        if (op === 'get' && ++calls === nth) await gate;
        return value;
      },
      set: (id: string, v: StoredTokens) => store.set(id, v),
      delete: (id: string) => store.delete(id),
      // The process stalls on its way into the write; the comparison happens on resume.
      compareAndSet: async (...args: Parameters<CredentialStore['compareAndSet']>) => {
        if (op === 'cas' && ++calls === nth) await gate;
        return store.compareAndSet(...args);
      },
    };
    return { wrapped, release };
  }
  const mk = (st: unknown, heartbeat: boolean) =>
    createTokenSession({
      profileId: PROFILE,
      apiUrl: core.origin,
      env,
      store: st as CredentialStore,
      fetchImpl: fetch,
      lockOptions: { staleMs: 300, pollMs: 20, heartbeat },
    });

  it('stalling before the marker write: the other process refreshes, the first sends nothing', async () => {
    const t = await seedExpired();
    // Call 1 is the unlocked read; call 2 is the read under the lock.
    const { wrapped, release } = stallable('get', 2);
    const first = mk(wrapped, false)
      .getAccessToken()
      .then(
        () => 'ok',
        (e) => e.code as string,
      );
    await new Promise((r) => setTimeout(r, 50));
    const second = await mk(store, true)
      .getAccessToken()
      .then(
        () => 'ok',
        (e) => e.code as string,
      );
    release();
    expect(second).toBe('ok');
    expect(await first).toBe('lock_lost');
    expect(core.refreshCount()).toBe(1);
    expect(core.grantAlive(t.grant)).toBe(true);
    const stored = (await store.get(PROFILE)) as StoredTokens;
    expect(stored.refreshToken).not.toBe(t.refreshToken);
    expect(stored.refreshing).toBeUndefined();
  });

  it('stalling inside the marker write: the first still never sends the consumed token', async () => {
    const t = await seedExpired();
    const { wrapped, release } = stallable('cas', 1);
    const first = mk(wrapped, false)
      .getAccessToken()
      .then(
        () => 'ok',
        (e) => e.code as string,
      );
    await new Promise((r) => setTimeout(r, 50));
    const second = await mk(store, true)
      .getAccessToken()
      .then(
        () => 'ok',
        (e) => e.code as string,
      );
    release();
    expect(second).toBe('ok');
    expect(await first).toBe('lock_lost');
    expect(core.refreshCount()).toBe(1);
    expect(core.grantAlive(t.grant)).toBe(true);
    // The resumed write found a different entry and wrote nothing: what is stored is the pair
    // the second process rotated to, with no marker.
    const stored = (await store.get(PROFILE)) as StoredTokens;
    const rotated = [...core.refreshTokens.entries()].find(
      ([tok, v]) => v.grant === t.grant && tok !== t.refreshToken,
    )![0];
    expect(stored.refreshToken).toBe(rotated);
    expect(stored.refreshing).toBeUndefined();
  });
});

describe('a refresh whose result cannot be saved', () => {
  it('keeps the marker but hands this run the new access token', async () => {
    const t = await seedExpired();
    let writes = 0;
    const failing = {
      get: (id: string) => store.get(id),
      delete: (id: string) => store.delete(id),
      set: (id: string, v: StoredTokens) => store.set(id, v),
      compareAndSet: async (...args: Parameters<CredentialStore['compareAndSet']>) => {
        writes += 1;
        if (writes === 2) throw new Error('disk full');
        return store.compareAndSet(...args);
      },
    };
    const token = await session({ store: failing as never }).getAccessToken();
    expect(token).not.toBe(t.accessToken);
    expect(core.accessTokens.has(token)).toBe(true);
    expect(((await store.get(PROFILE)) as StoredTokens).refreshing).toBeDefined();
    // The next run refuses to send the consumed refresh token again.
    await expect(session().getAccessToken()).rejects.toMatchObject({ code: 'refresh_unknown' });
    expect(core.refreshCount()).toBe(1);
  });
});

describe('losing the lock while a refresh is in flight', () => {
  /** Another process (a fresh login) stores its own credentials while this refresh runs. */
  async function replacedDuringRefresh(prepare: () => void) {
    const t = await seedExpired();
    prepare();
    core.refreshDelayMs = 300;
    const other = core.issue();
    const outcome = session()
      .getAccessToken()
      .then(
        (token) => ({ token }),
        (e: { code: string }) => ({ code: e.code }),
      );
    while (core.refreshCount() === 0) await new Promise((r) => setTimeout(r, 5));
    await store.set(PROFILE, {
      accessToken: other.accessToken,
      refreshToken: other.refreshToken,
      accessExpiresAt: Date.now() + 3_600_000,
    });
    return { t, other, result: await outcome };
  }

  it('a successful refresh does not overwrite the new credentials, and still serves its token', async () => {
    const { other, result } = await replacedDuringRefresh(() => {});
    expect(result).toHaveProperty('token');
    expect((await store.get(PROFILE))?.refreshToken).toBe(other.refreshToken);
  });

  it('a rejected refresh does not delete the new credentials', async () => {
    const { other, result } = await replacedDuringRefresh(() => core.revokedGrants.add('g1'));
    expect(result).toEqual({ code: 'lock_lost' });
    expect((await store.get(PROFILE))?.refreshToken).toBe(other.refreshToken);
  });

  it('a refused refresh does not clear a marker that is no longer there', async () => {
    const { other, result } = await replacedDuringRefresh(() => (core.mode = 'slow_down'));
    expect(result).toEqual({ code: 'lock_lost' });
    expect((await store.get(PROFILE))?.refreshToken).toBe(other.refreshToken);
  });
});

describe('a keychain that fails mid-session', () => {
  async function keychainLogin() {
    const kc = fakeKeyring();
    const kcStore = openStore({ keyring: kc.keyring, warn: () => {}, env });
    const t = core.issue();
    await kcStore.set(PROFILE, {
      accessToken: t.accessToken,
      refreshToken: t.refreshToken,
      accessExpiresAt: Date.now() - 1000,
    });
    return { kc, kcStore, t };
  }

  it('a failing marker write stops the refresh before any request, and recovery refreshes once', async () => {
    const { kc, kcStore, t } = await keychainLogin();
    kc.controls.failSet = true;
    await expect(session({ store: kcStore }).getAccessToken()).rejects.toMatchObject({
      code: 'keychain_unavailable',
    });
    expect(core.refreshCount()).toBe(0);
    expect(existsSync(join(dir, 'credentials.json'))).toBe(false);
    kc.controls.failSet = false;
    const token = await session({ store: kcStore }).getAccessToken();
    expect(token).not.toBe(t.accessToken);
    expect(core.refreshCount()).toBe(1);
    expect(core.grantAlive(t.grant)).toBe(true);
  });

  it('after a dropped response, a keychain outage and recovery never lead to a second refresh', async () => {
    const { kc, kcStore, t } = await keychainLogin();
    core.mode = 'drop';
    await expect(session({ store: kcStore }).getAccessToken()).rejects.toMatchObject({
      code: 'refresh_unknown',
    });
    core.mode = 'ok';
    kc.controls.failSet = true;
    kc.controls.failGet = true;
    await expect(session({ store: kcStore }).getAccessToken()).rejects.toBeDefined();
    kc.controls.failSet = false;
    kc.controls.failGet = false;
    await expect(session({ store: kcStore }).getAccessToken()).rejects.toMatchObject({
      exitCode: 3,
      code: 'refresh_unknown',
    });
    expect(core.refreshCount()).toBe(1);
    expect(core.grantAlive(t.grant)).toBe(true);
    expect(existsSync(join(dir, 'credentials.json'))).toBe(false);
  });
});

describe('a keychain module that cannot be loaded', () => {
  it('a keychain profile stops before the refresh request and writes no file', async () => {
    const t = core.issue();
    const kc = fakeKeyring();
    const withKeychain = openStore({ keyring: kc.keyring, warn: () => {}, env });
    await withKeychain.set(PROFILE, {
      accessToken: t.accessToken,
      refreshToken: t.refreshToken,
      accessExpiresAt: Date.now() - 1000,
    });
    await updateConfig(
      (c) => ({
        ...c,
        profiles: {
          [PROFILE]: {
            apiUrl: core.origin,
            org: 'org',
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
    const noModule = openStore({ keyring: null, warn: () => {}, env });
    await expect(session({ store: noModule }).getAccessToken()).rejects.toMatchObject({
      code: 'keychain_unavailable',
    });
    expect(core.refreshCount()).toBe(0);
    expect(existsSync(join(dir, 'credentials.json'))).toBe(false);
  });
});

describe('other refresh outcomes', () => {
  it('429 slow_down clears the marker, exits 7, and a later call refreshes', async () => {
    const t = await seedExpired();
    core.mode = 'slow_down';
    await expect(session().getAccessToken()).rejects.toMatchObject({ exitCode: 7 });
    expect((await store.get(PROFILE))?.refreshing).toBeUndefined();
    core.mode = 'ok';
    const token = await session().getAccessToken();
    expect(token).not.toBe(t.accessToken);
    expect(core.grantAlive(t.grant)).toBe(true);
  });

  it('invalid_grant exits 3 and deletes the tokens', async () => {
    await store.set(PROFILE, {
      accessToken: 'fxm_old',
      refreshToken: 'fxmr_' + 'q'.repeat(43),
      accessExpiresAt: Date.now() - 1000,
    });
    await expect(session().getAccessToken()).rejects.toMatchObject({ exitCode: 3 });
    expect(await store.get(PROFILE)).toBeNull();
  });
});

describe('forceRefresh', () => {
  it('returns the stored token when it is not the rejected one', async () => {
    const t = core.issue();
    await store.set(PROFILE, {
      accessToken: t.accessToken,
      refreshToken: t.refreshToken,
      accessExpiresAt: Date.now() + 3_000_000,
    });
    expect(await session().forceRefresh('fxm_other')).toBe(t.accessToken);
    expect(core.seen).toEqual([]);
  });

  it('refreshes when the stored token is the rejected one', async () => {
    const t = core.issue();
    await store.set(PROFILE, {
      accessToken: t.accessToken,
      refreshToken: t.refreshToken,
      accessExpiresAt: Date.now() + 3_000_000,
    });
    expect(await session().forceRefresh(t.accessToken)).not.toBe(t.accessToken);
  });

  it('with a marker set and the rejected token stored: exit 3, nothing sent', async () => {
    const t = core.issue();
    await store.set(PROFILE, {
      accessToken: t.accessToken,
      refreshToken: t.refreshToken,
      accessExpiresAt: Date.now() + 3_000_000,
      refreshing: { startedAt: Date.now(), refreshTokenHash: sha256Hex(t.refreshToken) },
    });
    await expect(session().forceRefresh(t.accessToken)).rejects.toMatchObject({
      exitCode: 3,
      code: 'refresh_unknown',
    });
    expect(core.seen).toEqual([]);
  });
});

describe('dry run', () => {
  it('refreshes through core with an expired token and records nothing', async () => {
    const t = await seedExpired();
    const guard = installFetchGuard({ apiOrigin: core.origin, dryRun: true });
    try {
      const s = session({ fetchImpl: guard.internalFetch });
      const token = await s.getAccessToken();
      expect(token).not.toBe(t.accessToken);
      expect(core.refreshCount()).toBe(1);
      expect(guard.recorded).toEqual([]);
    } finally {
      guard.uninstall();
    }
  });
});

describe('withAuthRetry', () => {
  const err401 = () => new FoxnoseAPIError({ message: 'no', statusCode: 401 });

  it('retries once after a 401 with a refreshed token', async () => {
    const t = core.issue();
    await store.set(PROFILE, {
      accessToken: t.accessToken,
      refreshToken: t.refreshToken,
      accessExpiresAt: Date.now() + 3_000_000,
    });
    const s = session();
    const seen: string[] = [];
    const out = await withAuthRetry(s, async () => {
      seen.push(s.currentToken as string);
      if (seen.length === 1) throw err401();
      return 'done';
    });
    expect(out).toBe('done');
    expect(seen).toHaveLength(2);
    expect(seen[1]).not.toBe(seen[0]);
    expect(core.refreshCount()).toBe(1);
  });

  it('never retries twice', async () => {
    const t = core.issue();
    await store.set(PROFILE, {
      accessToken: t.accessToken,
      refreshToken: t.refreshToken,
      accessExpiresAt: Date.now() + 3_000_000,
    });
    let calls = 0;
    await expect(
      withAuthRetry(session(), async () => {
        calls += 1;
        throw err401();
      }),
    ).rejects.toBeInstanceOf(FoxnoseAPIError);
    expect(calls).toBe(2);
    expect(core.refreshCount()).toBe(1);
  });

  it('does not retry other errors or sessionless auth', async () => {
    let calls = 0;
    await expect(
      withAuthRetry(undefined, async () => {
        calls += 1;
        throw err401();
      }),
    ).rejects.toBeInstanceOf(FoxnoseAPIError);
    expect(calls).toBe(1);
  });
});

describe('resolveAuth', () => {
  const ctx = () => ({ apiUrl: core.origin, profileId: PROFILE });
  const keys = () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    return privateKey.export({ type: 'sec1', format: 'der' }).toString('base64');
  };
  const deps = (e: Record<string, string>) => ({ env: { ...env, ...e }, store, fetchImpl: fetch });

  it('FOXNOSE_TOKEN wins over keys and a stored login', async () => {
    await seedExpired();
    const r = await resolveAuth(
      ctx(),
      deps({
        FOXNOSE_TOKEN: 'fxm_t',
        FOXNOSE_MGMT_PUBLIC_KEY: 'p',
        FOXNOSE_MGMT_PRIVATE_KEY: keys(),
      }),
    );
    expect(r.kind).toBe('token');
    expect(r.auth).toBeInstanceOf(JWTAuth);
    expect(r.session).toBeUndefined();
  });

  it('both management key variables give SecureKeyAuth', async () => {
    const r = await resolveAuth(
      ctx(),
      deps({ FOXNOSE_MGMT_PUBLIC_KEY: 'pub', FOXNOSE_MGMT_PRIVATE_KEY: keys() }),
    );
    expect(r.kind).toBe('key');
    expect(r.auth).toBeInstanceOf(SecureKeyAuth);
  });

  it.each([['FOXNOSE_MGMT_PUBLIC_KEY'], ['FOXNOSE_MGMT_PRIVATE_KEY']])(
    'only %s set exits 2',
    async (name) => {
      await expect(resolveAuth(ctx(), deps({ [name]: 'x' }))).rejects.toMatchObject({
        exitCode: 2,
      });
    },
  );

  it('uses the stored login as an OAuth session, and the provider serves the primed token', async () => {
    const t = await seedExpired();
    const r = await resolveAuth(ctx(), deps({}));
    expect(r.kind).toBe('oauth');
    expect(r.session).toBeInstanceOf(TokenSession);
    await withAuthRetry(r.session, async () => {
      const header = r.auth.buildHeaders({
        method: 'GET',
        url: core.origin,
        path: '/',
        body: new Uint8Array(),
      });
      expect(header.Authorization).toMatch(/^Bearer fxm_/);
      expect(header.Authorization).not.toContain(t.accessToken);
    });
  });

  it('exits 3 with no credentials at all', async () => {
    await expect(resolveAuth(ctx(), deps({}))).rejects.toMatchObject({
      exitCode: 3,
      message: 'Not logged in. Run foxnose login.',
    });
  });
});
