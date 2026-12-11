import { createConnection } from 'node:net';
import { networkInterfaces } from 'node:os';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openStore } from '../src/auth/storage.js';
import { refreshLockName } from '../src/sdk/tokenSession.js';
import { hostname } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loginCommand, loginDefaults, deviceLabel, type LoginDeps } from '../src/commands/login.js';
import { readConfig, updateConfig } from '../src/config/store.js';
import { CliError } from '../src/output/errors.js';
import { createTokenSession } from '../src/auth/credentials.js';
import { main } from '../src/main.js';
import { fakeKeyring } from './helpers/fakeKeyring.js';
import { harness, rawRequest, type Harness } from './helpers/sessionHarness.js';
import { startLoopback } from '../src/auth/loopback.js';
import { signedInPageUrl } from '../src/config/dashboard.js';

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(() => h.cleanup());

type Scenario = (url: URL) => Promise<void>;

/** Runs `foxnose login`; the injected browser plays the user and the redirect. */
async function login(
  scenario: Scenario,
  args: string[] = [],
  over: LoginDeps = {},
  extraEnv: Record<string, string> = {},
  insecure = true,
) {
  const io = h.io(extraEnv);
  let scenarioDone: Promise<void> = Promise.resolve();
  let scenarioError: unknown;
  const command = loginCommand({
    cwd: h.dir,
    hostname: () => 'test-host',
    openBrowser: async (url) => {
      scenarioDone = scenario(new URL(url)).catch((err) => {
        scenarioError = err;
      });
      return true;
    },
    lockOptions: { pollMs: 10 },
    ...over,
  });
  const code = await main(['login', ...(insecure ? ['--insecure-storage'] : []), ...args], io, {
    commands: [command],
  });
  await scenarioDone;
  if (scenarioError) throw scenarioError;
  return { code, io };
}

const param = (u: URL, name: string) => u.searchParams.get(name) as string;

/** The redirect core would send for an approved request. */
async function approve(u: URL, extra: [string, string][] = [], drop: string[] = []) {
  const code = h.core.issueCode(param(u, 'code_challenge'));
  const query: [string, string][] = [
    ['code', code],
    ['state', param(u, 'state')],
    ['iss', h.core.origin],
    ...extra,
  ];
  return rawRequest(param(u, 'redirect_uri'), { query: query.filter(([k]) => !drop.includes(k)) });
}

const callbackWith = (u: URL, query: [string, string][]) =>
  rawRequest(param(u, 'redirect_uri'), { query });

/** The JSON error document is the last line on stderr; the URL and progress come before it. */
function errorOf(io: { err(): string }) {
  const lines = io.err().trim().split('\n');
  return JSON.parse(lines[lines.length - 1]!);
}

function allOutput(io: { out(): string; err(): string }) {
  return io.out() + io.err();
}

describe('foxnose login', () => {
  it('signs in, makes the profile the default and prints no secret', async () => {
    const { code, io } = await login(async (u) => void (await approve(u)));
    expect(code).toBe(0);
    const grant = h.core.exchanged[0]!;
    const config = readConfig(h.env);
    expect(config.defaultProfiles[h.core.origin]).toBe(h.id);
    expect(config.profiles[h.id]).toMatchObject({
      org: 'org',
      orgName: 'Org',
      user: 'u@example.test',
      scope: 'organization',
      storage: 'file',
    });
    const stored = await h.store.get(h.id);
    expect(stored?.refreshToken).toBe(grant.refreshToken);
    expect(stored?.refreshing).toBeUndefined();
    const out = allOutput(io);
    expect(out).toContain('u@example.test');
    for (const secret of [grant.accessToken, grant.refreshToken]) expect(out).not.toContain(secret);
    const usedCode = [...h.core.codes.keys()][0]!;
    expect(out).not.toContain(usedCode);
    expect(h.core.grantAlive(grant.grant)).toBe(true);
  });

  it('prints NDJSON with the authorize URL first', async () => {
    let seen: URL | undefined;
    const { code, io } = await login(
      async (u) => {
        seen = u;
        await approve(u);
      },
      ['--json'],
      {},
      { FOXNOSE_ENV: 'dev' },
    );
    expect(code).toBe(0);
    const lines = io.out().trim().split('\n');
    expect(lines).toHaveLength(2);
    const first = new URL(JSON.parse(lines[0]!).url);
    expect(first.href).toBe(seen!.href);
    expect(first.origin + first.pathname).toBe(`${h.core.origin}/oauth/authorize`);
    expect(Object.fromEntries(first.searchParams)).toMatchObject({
      response_type: 'code',
      client_id: 'foxnose-cli',
      code_challenge_method: 'S256',
      resource: h.core.origin,
      env: 'dev',
      device_label: 'test-host',
    });
    expect(param(first, 'redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(param(first, 'state').length).toBeGreaterThanOrEqual(43);
    expect(param(first, 'code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const result = JSON.parse(lines[1]!);
    expect(result).toMatchObject({ user: 'u@example.test', organization: 'org', level: 'admin' });
    expect(Object.keys(result).sort()).toEqual(
      ['expires_at', 'level', 'organization', 'scope', 'user'].sort(),
    );
    expect(io.err()).toBe('');
  });

  it('keeps waiting for stray requests, then completes on the right callback', async () => {
    const statuses: number[] = [];
    const { code } = await login(async (u) => {
      const redirect = param(u, 'redirect_uri');
      const state = param(u, 'state');
      statuses.push((await rawRequest(redirect, { path: '/favicon.ico' })).status);
      statuses.push(
        (await rawRequest(redirect, { method: 'POST', query: [['state', state]] })).status,
      );
      statuses.push(
        (
          await callbackWith(u, [
            ['state', 'wrong'],
            ['code', 'x'],
            ['iss', h.core.origin],
          ])
        ).status,
      );
      statuses.push(
        (
          await callbackWith(u, [
            ['state', state],
            ['state', state],
            ['code', 'x'],
            ['iss', h.core.origin],
          ])
        ).status,
      );
      statuses.push(
        (
          await callbackWith(u, [
            ['code', 'x'],
            ['iss', h.core.origin],
          ])
        ).status,
      );
      statuses.push((await rawRequest(redirect, { path: '//evil.test/callback' })).status);
      expect(h.core.count('/oauth/token')).toBe(0);
      statuses.push((await approve(u)).status);
    });
    expect(code).toBe(0);
    expect(statuses).toEqual([404, 404, 400, 400, 400, 404, 200]);
  });

  describe('a callback with the right state', () => {
    const cases: [string, (u: URL) => Promise<unknown>, string][] = [
      ['a missing iss', (u) => approve(u, [], ['iss']), 'not valid'],
      [
        'a wrong iss',
        (u) =>
          callbackWith(u, [
            ['code', 'c'],
            ['state', param(u, 'state')],
            ['iss', 'https://evil.test'],
          ]),
        'Issuer mismatch',
      ],
      [
        'a duplicate code',
        (u) =>
          callbackWith(u, [
            ['code', 'c'],
            ['code', 'd'],
            ['state', param(u, 'state')],
            ['iss', h.core.origin],
          ]),
        'not valid',
      ],
      [
        'code and error together',
        (u) =>
          callbackWith(u, [
            ['code', 'c'],
            ['error', 'access_denied'],
            ['state', param(u, 'state')],
            ['iss', h.core.origin],
          ]),
        'not valid',
      ],
      [
        'neither code nor error',
        (u) =>
          callbackWith(u, [
            ['state', param(u, 'state')],
            ['iss', h.core.origin],
          ]),
        'not valid',
      ],
    ];
    it.each(cases)('%s ends the login without an exchange', async (_name, play, message) => {
      const { code, io } = await login(async (u) => void (await play(u)));
      expect(code).toBe(1);
      expect(errorOf(io).error.message).toContain(message);
      expect(h.core.count('/oauth/token')).toBe(0);
      expect(h.file('config.json')).toBeNull();
    });

    it('access_denied exits 1', async () => {
      const { code, io } = await login(
        async (u) =>
          void (await callbackWith(u, [
            ['error', 'access_denied'],
            ['state', param(u, 'state')],
            ['iss', h.core.origin],
          ])),
      );
      expect(code).toBe(1);
      expect(errorOf(io).error.message).toBe('Sign-in was denied');
      expect(h.core.count('/oauth/token')).toBe(0);
    });

    it('any other error is reported by its code', async () => {
      const { code, io } = await login(
        async (u) =>
          void (await callbackWith(u, [
            ['error', 'invalid_target'],
            ['state', param(u, 'state')],
            ['iss', h.core.origin],
          ])),
      );
      expect(code).toBe(1);
      expect(errorOf(io).error.code).toBe('invalid_target');
    });
  });

  it('times out with exit 1 and closes the port', async () => {
    let redirect = '';
    const { code, io } = await login(
      async (u) => {
        redirect = param(u, 'redirect_uri');
      },
      [],
      { timeoutMs: 80 },
    );
    expect(code).toBe(1);
    expect(errorOf(io).error.message).toBe('Sign-in timed out');
    const port = Number(new URL(redirect).port);
    const refused = await new Promise<boolean>((resolve) => {
      const socket = createConnection({ host: '127.0.0.1', port });
      socket.once('connect', () => {
        socket.destroy();
        resolve(false);
      });
      socket.once('error', () => resolve(true));
    });
    expect(refused).toBe(true);
  });

  it('fails on a metadata issuer mismatch before listening or opening a browser', async () => {
    h.core.issuerOverride = 'https://other.example';
    let opened = false;
    const { code, io } = await login(async () => {}, [], {
      openBrowser: async () => {
        opened = true;
        return true;
      },
    });
    expect(code).toBe(1);
    expect(errorOf(io).error.code).toBe('issuer_mismatch');
    expect(opened).toBe(false);
  });

  it('answers with the hardening headers', async () => {
    const headers: Record<string, unknown>[] = [];
    await login(async (u) => {
      headers.push((await rawRequest(param(u, 'redirect_uri'), { path: '/nope' })).headers);
      headers.push((await callbackWith(u, [['state', 'bad']])).headers);
      headers.push((await approve(u)).headers);
    });
    expect(headers).toHaveLength(3);
    for (const h of headers) {
      expect(h['cache-control']).toBe('no-store');
      expect(h['referrer-policy']).toBe('no-referrer');
      expect(h['x-frame-options']).toBe('DENY');
      expect(h['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'");
    }
  });

  it('answers the browser only once the sign-in is stored', async () => {
    let answer: { status: number; body: string } | undefined;
    let storedFirst = false;
    await login(async (u) => {
      answer = await approve(u);
      storedFirst = (await h.store.get(h.id)) !== null;
    });
    // an API origin with no known dashboard: a local page
    expect(answer!.status).toBe(200);
    expect(answer!.body).toContain(
      'Signed in to FoxNose CLI. You can return to your terminal and close this tab.',
    );
    expect(storedFirst).toBe(true);
  });

  it('tells the browser the sign-in failed when it could not be stored', async () => {
    h.core.meStatus = 500;
    let answer: { status: number; body: string } | undefined;
    const { code } = await login(async (u) => {
      answer = await approve(u);
    });
    expect(code).toBe(1);
    expect(answer!.body).toContain('Sign-in failed. Your terminal says why.');
    expect(answer!.body).not.toContain('Signed in');
  });

  describe('storing the result', () => {
    it('revokes the new grant and stores nothing when /oauth/me fails', async () => {
      h.core.meStatus = 500;
      const { code } = await login(async (u) => void (await approve(u)));
      expect(code).toBe(1);
      const grant = h.core.exchanged[0]!;
      expect(h.core.revokeCalls).toEqual([grant.refreshToken]);
      expect(h.core.grantAlive(grant.grant)).toBe(false);
      expect(await h.store.get(h.id)).toBeNull();
      expect(h.file('config.json')).toBeNull();
    });

    it('revokes the old refresh token after the new login is stored (re-login)', async () => {
      const old = await h.seed();
      const seenAtRevoke: (string | undefined)[] = [];
      h.core.onRevoke = (token) => {
        if (token === old.refreshToken) {
          void h.store.get(h.id).then((t) => seenAtRevoke.push(t?.refreshToken));
        }
      };
      const { code } = await login(async (u) => void (await approve(u)));
      expect(code).toBe(0);
      const fresh = h.core.exchanged[0]!;
      expect((await h.store.get(h.id))?.refreshToken).toBe(fresh.refreshToken);
      expect(h.core.revokeCalls).toEqual([old.refreshToken]);
      expect(h.core.grantAlive(old.grant)).toBe(false);
      expect(h.core.grantAlive(fresh.grant)).toBe(true);
      expect(seenAtRevoke).toEqual([fresh.refreshToken]);
      expect(readConfig(h.env).profiles[h.id]?.user).toBe('u@example.test');
    });

    it('warns and keeps the new login when the old grant cannot be revoked', async () => {
      await h.seed();
      h.core.revokeStatus = 503;
      const { code, io } = await login(async (u) => void (await approve(u)));
      expect(code).toBe(0);
      expect(io.err()).toContain('Could not revoke your previous sign-in');
      expect((await h.store.get(h.id))?.refreshToken).toBe(h.core.exchanged[0]!.refreshToken);
    });

    it('waits for a refresh of the same profile, then retires the grant that refresh produced', async () => {
      const old = await h.seed({ expired: true });
      h.core.refreshDelayMs = 400;
      const session = createTokenSession({
        profileId: h.id,
        apiUrl: h.core.origin,
        env: h.env,
        store: h.store,
        fetchImpl: fetch,
      });
      const refreshing = session.getAccessToken();
      while (h.core.refreshCount() === 0) await new Promise((r) => setTimeout(r, 5));
      const { code } = await login(async (u) => void (await approve(u)));
      await refreshing;
      expect(code).toBe(0);
      const fresh = h.core.exchanged[0]!;
      expect((await h.store.get(h.id))?.refreshToken).toBe(fresh.refreshToken);
      expect(h.core.grantAlive(old.grant)).toBe(false);
      expect(h.core.grantAlive(fresh.grant)).toBe(true);
      // The token the refresh minted is the one login captured and revoked.
      const rotated = [...h.core.refreshTokens.entries()].find(
        ([t, v]) => v.grant === old.grant && t !== old.refreshToken,
      )![0];
      expect(h.core.revokeCalls).toEqual([rotated]);
      expect(h.core.refreshCount()).toBe(1);
    });

    describe('a failed config write', () => {
      const failing: LoginDeps = {
        updateConfig: async () => {
          throw new CliError('disk full', { exitCode: 1 });
        },
      };

      it('on a re-login revokes the new grant and leaves the old state byte-identical', async () => {
        const old = await h.seed();
        const before = { creds: h.file('credentials.json'), config: h.file('config.json') };
        const { code, io } = await login(async (u) => void (await approve(u)), [], failing);
        expect(code).toBe(1);
        const message = errorOf(io).error.message as string;
        expect(message).toContain('disk full');
        expect(message).toContain('previous sign-in is unchanged');
        expect(h.file('credentials.json')).toBe(before.creds);
        expect(h.file('config.json')).toBe(before.config);
        const fresh = h.core.exchanged[0]!;
        expect(h.core.grantAlive(fresh.grant)).toBe(false);
        expect(h.core.grantAlive(old.grant)).toBe(true);
        expect(h.core.revokeCalls).toEqual([fresh.refreshToken]);
      });

      it('on a first login leaves no tokens and no profile', async () => {
        const { code } = await login(async (u) => void (await approve(u)), [], failing);
        expect(code).toBe(1);
        expect(await h.store.get(h.id)).toBeNull();
        expect(readConfig(h.env)).toEqual({ defaultProfiles: {}, profiles: {} });
        expect(h.core.grantAlive(h.core.exchanged[0]!.grant)).toBe(false);
      });

      it('restores the config even when the write failed after it was committed', async () => {
        const old = await h.seed();
        const before = h.file('config.json');
        const afterCommit: LoginDeps = {
          updateConfig: async (fn, env) => {
            const { updateConfig } = await import('../src/config/store.js');
            await updateConfig(fn, env);
            throw new CliError('directory sync failed', { exitCode: 1 });
          },
        };
        const { code } = await login(async (u) => void (await approve(u)), [], afterCommit);
        expect(code).toBe(1);
        expect(h.file('config.json')).toBe(before);
        expect((await h.store.get(h.id))?.refreshToken).toBe(old.refreshToken);
      });
    });
  });

  it('stores in the keychain when one is available', async () => {
    const fake = fakeKeyring();
    const io = h.io();
    const command = loginCommand({
      cwd: h.dir,
      keyring: fake.keyring,
      openBrowser: async (url) => {
        void approve(new URL(url));
        return true;
      },
    });
    expect(await main(['login'], io, { commands: [command] })).toBe(0);
    expect(fake.data.size).toBe(1);
    expect(readConfig(h.env).profiles[h.id]?.storage).toBe('keychain');
    expect(h.file('credentials.json')).toBeNull();
  });

  describe('defaults', () => {
    it('--env sets the default environment and its project', async () => {
      h.core.meExtra = {
        environments: [{ key: 'dev', project_key: 'proj', name: 'Dev', project_name: 'P' }],
      };
      await login(async (u) => void (await approve(u)), ['--env', 'dev']);
      expect(readConfig(h.env).profiles[h.id]).toMatchObject({
        defaultEnv: 'dev',
        defaultProject: 'proj',
      });
    });

    it('a grant on exactly one environment sets both defaults', async () => {
      h.core.meExtra = {
        scope: 'environments',
        environments: [{ key: 'only', project_key: 'proj' }],
      };
      await login(async (u) => void (await approve(u)));
      expect(readConfig(h.env).profiles[h.id]).toMatchObject({
        defaultEnv: 'only',
        defaultProject: 'proj',
      });
    });

    it('a project grant that can use exactly one environment sets both defaults', async () => {
      h.core.meExtra = {
        scope: 'projects',
        projects: [{ key: 'proj' }, { key: 'other' }],
        environments: [{ key: 'only', project_key: 'other' }],
      };
      await login(async (u) => void (await approve(u)));
      expect(readConfig(h.env).profiles[h.id]).toMatchObject({
        defaultEnv: 'only',
        defaultProject: 'other',
      });
    });

    it('a project grant that can use several environments sets no environment', async () => {
      h.core.meExtra = {
        scope: 'projects',
        projects: [{ key: 'proj' }],
        environments: [
          { key: 'a', project_key: 'proj' },
          { key: 'b', project_key: 'proj' },
        ],
      };
      await login(async (u) => void (await approve(u)));
      const profile = readConfig(h.env).profiles[h.id]!;
      expect(profile.defaultEnv).toBeUndefined();
      expect(profile.defaultProject).toBe('proj');
    });

    it('an organization-wide grant sets no defaults', async () => {
      await login(async (u) => void (await approve(u)));
      const profile = readConfig(h.env).profiles[h.id]!;
      expect(profile.defaultEnv).toBeUndefined();
      expect(profile.defaultProject).toBeUndefined();
    });

    it('rejects a malformed --env before contacting the server', async () => {
      const { code } = await login(async () => {}, ['--env', 'not a key']);
      expect(code).toBe(2);
      expect(h.core.seen).toEqual([]);
    });
  });
});

describe('a failure after the exchange', () => {
  it('a malformed /oauth/me revokes the new grant and stores nothing', async () => {
    h.core.meExtra = { organization: null };
    const { code } = await login(async (u) => void (await approve(u)));
    expect(code).toBe(1);
    const grant = h.core.exchanged[0]!;
    expect(h.core.revokeCalls).toEqual([grant.refreshToken]);
    expect(h.core.grantAlive(grant.grant)).toBe(false);
    expect(h.file('credentials.json')).toBeNull();
    expect(h.file('config.json')).toBeNull();
  });

  it('failing to take the profile lock revokes the new grant', async () => {
    // A live holder: this process, with a fresh mtime.
    writeFileSync(
      join(h.dir, `${refreshLockName(h.id)}.lock`),
      JSON.stringify({ token: 'live', pid: process.pid, host: hostname(), startedAt: Date.now() }),
    );
    const { code, io } = await login(async (u) => void (await approve(u)), [], {
      lockOptions: { pollMs: 10, waitMs: 100 },
    });
    expect(code).toBe(1);
    expect(errorOf(io).error.message).toContain('busy');
    const grant = h.core.exchanged[0]!;
    expect(h.core.grantAlive(grant.grant)).toBe(false);
    expect(await h.store.get(h.id)).toBeNull();
  });
});

describe('rollback across storage backends', () => {
  const failing: LoginDeps = {
    updateConfig: async () => {
      throw new CliError('disk full', { exitCode: 1 });
    },
  };

  it('a keychain profile re-logged in with --insecure-storage is put back in the keychain', async () => {
    const fake = fakeKeyring();
    const kcStore = openStore({ keyring: fake.keyring, warn: () => {}, env: h.env });
    const old = h.core.issue();
    await kcStore.set(h.id, {
      accessToken: old.accessToken,
      refreshToken: old.refreshToken,
      accessExpiresAt: Date.now() + 3_600_000,
    });
    await h.seed({ profile: { storage: 'keychain' } }).catch(() => {});
    // `seed` stored a file entry too; start from keychain only.
    await h.store.deleteFrom('file', h.id);
    const before = {
      keychain: [...fake.data.entries()],
      creds: h.file('credentials.json'),
      config: h.file('config.json'),
    };
    const { code, io } = await login(
      async (u) => void (await approve(u)),
      ['--insecure-storage'],
      { ...failing, keyring: fake.keyring },
      {},
      false,
    );
    expect(code).toBe(1);
    expect(errorOf(io).error.message).toContain('previous sign-in is unchanged');
    expect([...fake.data.entries()]).toEqual(before.keychain);
    expect(h.file('credentials.json')).toBe(before.creds);
    expect(h.file('config.json')).toBe(before.config);
    expect(readConfig(h.env).profiles[h.id]?.storage).toBe('keychain');
    expect(h.core.grantAlive(h.core.exchanged[0]!.grant)).toBe(false);
  });

  it('a file profile re-logged in with a keychain available is put back in the file', async () => {
    const fake = fakeKeyring();
    await h.seed();
    const before = { creds: h.file('credentials.json'), config: h.file('config.json') };
    const { code } = await login(
      async (u) => void (await approve(u)),
      [],
      { ...failing, keyring: fake.keyring },
      {},
      false,
    );
    expect(code).toBe(1);
    expect(h.file('credentials.json')).toBe(before.creds);
    expect(h.file('config.json')).toBe(before.config);
    expect(fake.data.size).toBe(0);
  });

  it('a first login that fails leaves no credentials file behind', async () => {
    const { code } = await login(async (u) => void (await approve(u)), [], failing);
    expect(code).toBe(1);
    expect(existsSync(join(h.dir, 'credentials.json'))).toBe(false);
  });

  it('does not claim the new grant was revoked when revoking it failed', async () => {
    h.core.revokeStatus = 503;
    const { code, io } = await login(async (u) => void (await approve(u)), [], failing);
    expect(code).toBe(1);
    const message = errorOf(io).error.message as string;
    expect(message).toContain('could not be revoked');
    expect(message).not.toContain('The new sign-in was revoked');
    expect(h.core.grantAlive(h.core.exchanged[0]!.grant)).toBe(true);
  });

  it('--insecure-storage works when the keychain a profile was recorded in is unreachable', async () => {
    await h.seed({ profile: { storage: 'keychain' } });
    await h.store.deleteFrom('file', h.id);
    const { code } = await login(async (u) => void (await approve(u)), [], { keyring: null });
    expect(code).toBe(0);
    expect(readConfig(h.env).profiles[h.id]?.storage).toBe('file');
    const reader = openStore({ keyring: null, warn: () => {}, env: h.env });
    expect((await reader.get(h.id))?.refreshToken).toBe(h.core.exchanged[0]!.refreshToken);
  });
});

describe('a corrupt config.json', () => {
  it('is moved aside and login continues with an empty config', async () => {
    writeFileSync(join(h.dir, 'config.json'), '{not json');
    const { code, io } = await login(async (u) => void (await approve(u)));
    expect(code).toBe(0);
    expect(io.err()).toContain('was unreadable and was moved');
    expect(readdirSync(h.dir).filter((f) => f.startsWith('config.json.corrupt-'))).toHaveLength(1);
    expect(readConfig(h.env).profiles[h.id]?.user).toBe('u@example.test');
  });
});

describe('the loopback listener', () => {
  const rawSocket = (port: number, data: string) =>
    new Promise<string>((resolve) => {
      let out = '';
      const socket = createConnection({ host: '127.0.0.1', port }, () => socket.write(data));
      socket.on('data', (d) => (out += d));
      socket.on('close', () => resolve(out));
      socket.on('error', () => resolve(out));
    });

  it('answers malformed escapes with 400 and keeps waiting', async () => {
    const statuses: number[] = [];
    const { code } = await login(async (u) => {
      const redirect = param(u, 'redirect_uri');
      const state = param(u, 'state');
      for (const rawQuery of [
        `state=${state}&code=%ZZ&iss=${encodeURIComponent(h.core.origin)}`,
        `state=%ZZ`,
        `x=%E0%A4%A&state=${state}&code=c&iss=${encodeURIComponent(h.core.origin)}`,
      ]) {
        statuses.push((await rawRequest(redirect, { rawQuery })).status);
      }
      expect(h.core.count('/oauth/token')).toBe(0);
      statuses.push((await approve(u)).status);
    });
    expect(code).toBe(0);
    expect(statuses).toEqual([400, 400, 400, 200]);
  });

  it('ignores a request with another Host header, even with the right state', async () => {
    const statuses: number[] = [];
    const { code } = await login(async (u) => {
      const redirect = param(u, 'redirect_uri');
      const good = h.core.issueCode(param(u, 'code_challenge'));
      const query: [string, string][] = [
        ['code', good],
        ['state', param(u, 'state')],
        ['iss', h.core.origin],
      ];
      statuses.push((await rawRequest(redirect, { query, headers: { host: 'evil.test' } })).status);
      statuses.push(
        (await rawRequest(redirect, { query, headers: { host: 'localhost:1' } })).status,
      );
      statuses.push((await approve(u)).status);
    });
    expect(code).toBe(0);
    expect(statuses).toEqual([404, 404, 200]);
  });

  it('puts the security headers on every response, including parser errors', async () => {
    const heads: string[] = [];
    await login(async (u) => {
      const port = Number(new URL(param(u, 'redirect_uri')).port);
      heads.push(await rawSocket(port, 'NOT HTTP AT ALL\r\n\r\n'));
      heads.push(
        await rawSocket(port, `GET /callback?x=%ZZ HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`),
      );
      heads.push(
        await rawSocket(
          port,
          `GET /other HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
        ),
      );
      await approve(u);
    });
    expect(heads).toHaveLength(3);
    for (const head of heads) {
      expect(head).toMatch(/^HTTP\/1\.1 (400|404)/);
      const lower = head.toLowerCase();
      expect(lower).toContain('cache-control: no-store');
      expect(lower).toContain('referrer-policy: no-referrer');
      expect(lower).toContain('x-frame-options: deny');
      expect(lower).toContain(
        "content-security-policy: default-src 'none'; frame-ancestors 'none'",
      );
    }
  });

  it('listens on 127.0.0.1 only', async () => {
    const refused: boolean[] = [];
    const connectable = (host: string, port: number) =>
      new Promise<boolean>((resolve) => {
        const socket = createConnection({ host, port });
        socket.once('connect', () => {
          socket.destroy();
          resolve(true);
        });
        socket.once('error', () => resolve(false));
      });
    await login(async (u) => {
      const port = Number(new URL(param(u, 'redirect_uri')).port);
      expect(await connectable('127.0.0.1', port)).toBe(true);
      expect(await connectable('::1', port)).toBe(false);
      const external = Object.values(networkInterfaces())
        .flat()
        .find((i) => i && i.family === 'IPv4' && !i.internal);
      if (external) refused.push(await connectable(external.address, port));
      await approve(u);
    });
    expect(refused.every((c) => c === false)).toBe(true);
  });
});

describe('a login that loses its turn', () => {
  it('stalled past the lock threshold while another process refreshes: neither side clobbers the other', async () => {
    const old = await h.seed({ expired: true });
    const dir = h.dir;
    const { createTokenSession } = await import('../src/auth/credentials.js');
    const { code, io } = await login(async (u) => void (await approve(u)), [], {
      // This holder never heartbeats, so its lock goes stale while it is stalled.
      lockOptions: { pollMs: 10, heartbeat: false, staleMs: 250 },
      beforeWrite: async () => {
        await new Promise((r) => setTimeout(r, 400));
        // Meanwhile another process broke the lock, refreshed and stored the rotated pair.
        const other = createTokenSession({
          profileId: h.id,
          apiUrl: h.core.origin,
          env: { FOXNOSE_CONFIG_DIR: dir },
          store: h.store,
          fetchImpl: fetch,
          lockOptions: { pollMs: 10, staleMs: 250 },
        });
        await other.getAccessToken();
      },
    });
    expect(code).toBe(1);
    expect(errorOf(io).error.message).toContain('took over');
    expect(h.core.refreshCount()).toBe(1);
    const stored = await h.store.get(h.id);
    const rotated = [...h.core.refreshTokens.entries()].find(
      ([t, v]) => v.grant === old.grant && t !== old.refreshToken,
    )![0];
    expect(stored?.refreshToken).toBe(rotated);
    const fresh = h.core.exchanged[0]!;
    expect(h.core.grantAlive(fresh.grant)).toBe(false);
    expect(h.core.grantAlive(old.grant)).toBe(true);
  });

  it('an entry stored by someone else after the capture is left alone', async () => {
    await h.seed();
    const other = h.core.issue();
    const { code } = await login(async (u) => void (await approve(u)), [], {
      beforeWrite: async () => {
        await h.store.set(h.id, {
          accessToken: other.accessToken,
          refreshToken: other.refreshToken,
          accessExpiresAt: Date.now() + 3_600_000,
        });
      },
    });
    expect(code).toBe(1);
    expect((await h.store.get(h.id))?.refreshToken).toBe(other.refreshToken);
    expect(h.core.grantAlive(h.core.exchanged[0]!.grant)).toBe(false);
    expect(h.core.grantAlive(other.grant)).toBe(true);
  });
});

describe('a login that fails while another sign-in replaces the profile', () => {
  const installNewer = async () => {
    const newer = h.core.issue();
    await h.store.set(h.id, {
      accessToken: newer.accessToken,
      refreshToken: newer.refreshToken,
      accessExpiresAt: Date.now() + 3_600_000,
    });
    await updateConfig(
      (c) => ({
        ...c,
        profiles: { ...c.profiles, [h.id]: { ...c.profiles[h.id]!, user: 'newer@example.test' } },
      }),
      h.env,
    );
    return newer;
  };

  it('replacement before our write: both its credentials and its profile are untouched', async () => {
    await h.seed();
    let newer!: Awaited<ReturnType<typeof installNewer>>;
    const { code } = await login(async (u) => void (await approve(u)), [], {
      beforeWrite: async () => {
        newer = await installNewer();
      },
    });
    expect(code).toBe(1);
    expect((await h.store.get(h.id))?.refreshToken).toBe(newer.refreshToken);
    expect(readConfig(h.env).profiles[h.id]?.user).toBe('newer@example.test');
    expect(readConfig(h.env).defaultProfiles[h.core.origin]).toBe(h.id);
  });

  it('replacement between our write and our failing config commit: it survives the rollback', async () => {
    await h.seed();
    let newer!: Awaited<ReturnType<typeof installNewer>>;
    const { code, io } = await login(async (u) => void (await approve(u)), [], {
      updateConfig: async () => {
        newer = await installNewer();
        throw new CliError('disk full', { exitCode: 1 });
      },
    });
    expect(code).toBe(1);
    expect(errorOf(io).error.message).toContain('A newer sign-in was kept');
    expect((await h.store.get(h.id))?.refreshToken).toBe(newer.refreshToken);
    expect(readConfig(h.env).profiles[h.id]?.user).toBe('newer@example.test');
    expect(h.core.grantAlive(newer.grant)).toBe(true);
    expect(h.core.grantAlive(h.core.exchanged[0]!.grant)).toBe(false);
  });
});

describe('a login that stalls right after its credentials were written', () => {
  /** Stalls past the lock threshold; a complete second login runs in the gap. */
  async function stalled(over: LoginDeps) {
    await h.seed();
    const rival = { done: false };
    const result = await login(async (u) => void (await approve(u)), [], {
      fetchImpl: fetch,
      lockOptions: { pollMs: 10, heartbeat: false, staleMs: 250 },
      afterTokenWrite: async () => {
        h.core.meExtra = { level: 'viewer' };
        const second = await login(async (u) => void (await approve(u)), [], {
          fetchImpl: fetch,
          lockOptions: { pollMs: 10, staleMs: 250 },
        });
        rival.done = second.code === 0;
      },
      ...over,
    });
    return { ...result, rival };
  }

  const expectReplacementSurvives = async () => {
    const [first, second] = h.core.exchanged;
    expect((await h.store.get(h.id))?.refreshToken).toBe(second!.refreshToken);
    expect(readConfig(h.env).profiles[h.id]?.level).toBe('viewer');
    expect(h.core.grantAlive(second!.grant)).toBe(true);
    expect(h.core.grantAlive(first!.grant)).toBe(false);
  };

  it('with a config commit that would succeed, the replacement keeps its credentials and profile', async () => {
    const { code, io, rival } = await stalled({});
    expect(rival.done).toBe(true);
    expect(code).toBe(1);
    expect(errorOf(io).error.message).toContain('took over');
    await expectReplacementSurvives();
  });

  it('with a failing config commit, the rollback leaves the replacement alone', async () => {
    const { code, rival } = await stalled({
      updateConfig: async () => {
        throw new CliError('disk full', { exitCode: 1 });
      },
    });
    expect(rival.done).toBe(true);
    expect(code).toBe(1);
    await expectReplacementSurvives();
  });
});

describe('--insecure-storage over a keychain profile whose old entry cannot be removed', () => {
  async function setup(onDelete: () => void) {
    const fake = fakeKeyring();
    const kcStore = openStore({ keyring: fake.keyring, warn: () => {}, env: h.env });
    const old = h.core.issue();
    await kcStore.set(h.id, {
      accessToken: old.accessToken,
      refreshToken: old.refreshToken,
      accessExpiresAt: Date.now() + 3_600_000,
    });
    await h.seed({ profile: { storage: 'keychain' } });
    await h.store.deleteFrom('file', h.id);
    rmSync(join(h.dir, 'credentials.json'), { force: true });
    const Entry = fake.keyring.Entry;
    const stuck = {
      Entry: class extends Entry {
        deletePassword(): boolean {
          onDelete();
          throw new Error('locked');
        }
      },
    };
    return { fake, old, stuck };
  }

  it('undoes the file write: both backends and config are as before, the new grant is revoked', async () => {
    const { fake, stuck } = await setup(() => {});
    const before = { keychain: [...fake.data.entries()], config: h.file('config.json') };
    const { code } = await login(
      async (u) => void (await approve(u)),
      ['--insecure-storage'],
      { keyring: stuck },
      {},
      false,
    );
    expect(code).toBe(1);
    expect([...fake.data.entries()]).toEqual(before.keychain);
    expect(existsSync(join(h.dir, 'credentials.json'))).toBe(false);
    expect(h.file('config.json')).toBe(before.config);
    expect(h.core.grantAlive(h.core.exchanged[0]!.grant)).toBe(false);
  });

  it('when the undo fails too, the rollback still goes by the partial receipt', async () => {
    // The undo cannot work on a credentials file that has turned into a directory.
    const { stuck } = await setup(() => {
      rmSync(join(h.dir, 'credentials.json'), { force: true });
      mkdirSync(join(h.dir, 'credentials.json'));
    });
    {
      try {
        const { code, io } = await login(
          async (u) => void (await approve(u)),
          ['--insecure-storage'],
          { keyring: stuck },
          {},
          false,
        );
        expect(code).toBe(1);
        expect(errorOf(io).error.message).toContain('could not be restored');
        expect(h.core.grantAlive(h.core.exchanged[0]!.grant)).toBe(false);
      } finally {
        rmSync(join(h.dir, 'credentials.json'), { recursive: true, force: true });
      }
    }
  });
});

describe('--insecure-storage with different entries in both backends and no profile', () => {
  it('compares against the entry the write replaces, so the login succeeds', async () => {
    const fake = fakeKeyring();
    const kcStore = openStore({ keyring: fake.keyring, warn: () => {}, env: h.env });
    const inKeychain = h.core.issue();
    await kcStore.set(h.id, {
      accessToken: inKeychain.accessToken,
      refreshToken: inKeychain.refreshToken,
      accessExpiresAt: Date.now() + 3_600_000,
    });
    const inFile = h.core.issue();
    await h.store.setIn('file', h.id, {
      accessToken: inFile.accessToken,
      refreshToken: inFile.refreshToken,
      accessExpiresAt: Date.now() + 3_600_000,
    });
    expect(readConfig(h.env).profiles[h.id]).toBeUndefined();

    const { code } = await login(
      async (u) => void (await approve(u)),
      ['--insecure-storage'],
      { keyring: fake.keyring },
      {},
      false,
    );
    expect(code).toBe(0);
    const fresh = h.core.exchanged[0]!;
    expect((await h.store.getFrom('file', h.id))?.refreshToken).toBe(fresh.refreshToken);
    expect(fake.data.size).toBe(0);
    expect(readConfig(h.env).profiles[h.id]?.storage).toBe('file');
    // The entry the write replaced is the one that is retired.
    expect(h.core.revokeCalls).toContain(inFile.refreshToken);
  });
});

describe('deviceLabel', () => {
  it('keeps printable text and cuts to 64 characters', () => {
    expect(deviceLabel('host\n\u0007name')).toBe('host name');
    expect(deviceLabel('x'.repeat(100))).toHaveLength(64);
    expect(deviceLabel('\u0000\u0001')).toBe('');
  });
});

describe('loginDefaults', () => {
  const me = (over: object) => ({
    user: { email: 'u@example.test' },
    organization: { key: 'org', name: 'Org' },
    ...over,
  });
  const previous = (over: object) => ({
    apiUrl: 'https://api.example.test',
    org: 'org',
    orgName: 'Org',
    user: 'u',
    level: 'admin',
    scope: 'projects',
    expiresAt: '',
    storage: 'file' as const,
    ...over,
  });
  const env = (key: string, project_key: string, deleted = false) => ({
    key,
    project_key,
    deleted,
  });

  it('a re-login keeps a default environment the project grant still lists', () => {
    const grant = me({
      scope: 'projects',
      projects: [{ key: 'p' }],
      environments: [env('a', 'p'), env('b', 'p')],
    });
    expect(
      loginDefaults(grant, undefined, previous({ defaultEnv: 'b', defaultProject: 'p' })),
    ).toEqual({
      defaultEnv: 'b',
      defaultProject: 'p',
    });
    // no longer listed: dropped, and the one project is the default
    expect(loginDefaults(grant, undefined, previous({ defaultEnv: 'c' }))).toEqual({
      defaultProject: 'p',
    });
  });

  it('a server that lists no environments for a project grant keeps the previous one', () => {
    const grant = me({ scope: 'projects', projects: [{ key: 'p' }], environments: [] });
    expect(
      loginDefaults(grant, undefined, previous({ defaultEnv: 'a', defaultProject: 'p' })),
    ).toEqual({
      defaultEnv: 'a',
      defaultProject: 'p',
    });
  });

  it('deleted environments are never chosen or kept', () => {
    const one = me({
      scope: 'projects',
      projects: [{ key: 'p' }, { key: 'q' }],
      environments: [env('live', 'q'), env('gone', 'p', true)],
    });
    expect(loginDefaults(one, undefined, undefined)).toEqual({
      defaultEnv: 'live',
      defaultProject: 'q',
    });
    const onlyDeleted = me({
      scope: 'environments',
      environments: [env('gone', 'p', true)],
    });
    expect(loginDefaults(onlyDeleted, undefined, undefined)).toEqual({});
    expect(
      loginDefaults(
        onlyDeleted,
        undefined,
        previous({ scope: 'environments', defaultEnv: 'gone' }),
      ),
    ).toEqual({});
  });

  it('--env always wins', () => {
    const grant = me({
      scope: 'projects',
      projects: [{ key: 'p' }],
      environments: [env('a', 'p')],
    });
    expect(loginDefaults(grant, 'z', previous({ defaultEnv: 'a' }))).toEqual({
      defaultEnv: 'z',
      defaultProject: 'p',
    });
  });
});

describe('the signed-in redirect', () => {
  it('maps each FoxNose API origin to its dashboard page, and nothing else', () => {
    expect(signedInPageUrl('https://api.foxnose.net')).toBe(
      'https://app.foxnose.net/cli/signed-in',
    );
    expect(signedInPageUrl('https://api.foxnose.net/')).toBe(
      'https://app.foxnose.net/cli/signed-in',
    );
    expect(signedInPageUrl('https://staging.api.foxnose.net')).toBe(
      'https://staging.app.foxnose.net/cli/signed-in',
    );
    for (const other of [
      'http://api.foxnose.net',
      'https://api.foxnose.net.evil.test',
      'http://127.0.0.1:8000',
      'nope',
    ]) {
      expect(signedInPageUrl(other)).toBeUndefined();
    }
  });

  const deliver = async (signedInUrl: string | undefined, outcome?: 'signed-in' | 'failed') => {
    const loopback = await startLoopback({
      state: 's',
      issuer: 'https://api.foxnose.net',
      timeoutMs: 5000,
      signedInUrl,
    });
    const answer = rawRequest(loopback.redirectUri, {
      query: [
        ['code', 'the-code'],
        ['state', 's'],
        ['iss', 'https://api.foxnose.net'],
      ],
    });
    expect(await loopback.result).toEqual({ code: 'the-code' });
    if (outcome) loopback.finish(outcome);
    await loopback.close();
    return answer;
  };

  it('redirects to the dashboard page once signed in, with nothing of the sign-in in it', async () => {
    const answer = await deliver('https://app.foxnose.net/cli/signed-in', 'signed-in');
    expect(answer.status).toBe(302);
    expect(answer.headers.location).toBe('https://app.foxnose.net/cli/signed-in');
    expect(answer.headers['referrer-policy']).toBe('no-referrer');
    expect(answer.headers['cache-control']).toBe('no-store');
  });

  it('a failed sign-in stays on a local page', async () => {
    const answer = await deliver('https://app.foxnose.net/cli/signed-in', 'failed');
    expect(answer.status).toBe(200);
    expect(answer.headers.location).toBeUndefined();
    expect(answer.body).toContain('Sign-in failed');
  });

  it('the sign-in timeout stops once the code has arrived', async () => {
    const loopback = await startLoopback({
      state: 's',
      issuer: 'https://api.foxnose.net',
      timeoutMs: 50,
      signedInUrl: 'https://app.foxnose.net/cli/signed-in',
    });
    const answer = rawRequest(loopback.redirectUri, {
      query: [
        ['code', 'c'],
        ['state', 's'],
        ['iss', 'https://api.foxnose.net'],
      ],
    });
    await loopback.result;
    await new Promise((r) => setTimeout(r, 150)); // a slow exchange, past the timeout
    loopback.finish('signed-in');
    await loopback.close();
    expect((await answer).status).toBe(302);
  });

  it('closing without an outcome answers failed, and only the first outcome counts', async () => {
    expect((await deliver('https://app.foxnose.net/cli/signed-in')).body).toContain(
      'Sign-in failed',
    );
    const loopback = await startLoopback({ state: 's', issuer: 'i', timeoutMs: 5000 });
    loopback.finish('signed-in'); // nothing delivered yet: a no-op
    await loopback.close();
  });
});
