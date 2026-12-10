import { createConnection } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loginCommand, deviceLabel, type LoginDeps } from '../src/commands/login.js';
import { readConfig } from '../src/config/store.js';
import { CliError } from '../src/output/errors.js';
import { createTokenSession } from '../src/auth/credentials.js';
import { main } from '../src/main.js';
import { fakeKeyring } from './helpers/fakeKeyring.js';
import { harness, rawRequest, type Harness } from './helpers/sessionHarness.js';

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
  const code = await main(['login', '--insecure-storage', ...args], io, { commands: [command] });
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

  it('serves the success page', async () => {
    let body = '';
    await login(async (u) => {
      body = (await approve(u)).body;
    });
    expect(body).toContain('Signed in. You can close this tab.');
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

describe('deviceLabel', () => {
  it('keeps printable text and cuts to 64 characters', () => {
    expect(deviceLabel('host\n\u0007name')).toBe('host name');
    expect(deviceLabel('x'.repeat(100))).toHaveLength(64);
    expect(deviceLabel('\u0000\u0001')).toBe('');
  });
});
