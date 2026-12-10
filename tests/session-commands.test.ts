import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTokenSession } from '../src/auth/credentials.js';
import { linkCommand } from '../src/commands/link.js';
import { logoutCommand } from '../src/commands/logout.js';
import { whoamiCommand } from '../src/commands/whoami.js';
import { resolveContext } from '../src/config/context.js';
import { readConfig } from '../src/config/store.js';
import { main } from '../src/main.js';
import { openStore } from '../src/auth/storage.js';
import { fakeKeyring } from './helpers/fakeKeyring.js';
import { harness, type Harness } from './helpers/sessionHarness.js';

let h: Harness;
let cwd: string;
beforeEach(async () => {
  h = await harness();
  cwd = mkdtempSync(join(tmpdir(), 'fx-link-'));
});
afterEach(async () => {
  await h.cleanup();
  rmSync(cwd, { recursive: true, force: true });
});

const deps = (over: object = {}) => ({ cwd, lockOptions: { pollMs: 10 }, ...over });
const run = (args: string[], extraEnv: Record<string, string> = {}, over: object = {}) => {
  const io = h.io(extraEnv);
  return main(args, io, {
    commands: [logoutCommand(deps(over)), whoamiCommand(deps(over)), linkCommand(deps(over))],
  }).then((code) => ({ code, io }));
};
const lastError = (io: { err(): string }) => {
  const lines = io.err().trim().split('\n');
  return JSON.parse(lines[lines.length - 1]!);
};

const ecKey = () =>
  generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    .privateKey.export({ type: 'sec1', format: 'der' })
    .toString('base64');

describe('foxnose logout', () => {
  it('revokes the grant and removes the local copy', async () => {
    const t = await h.seed();
    const { code, io } = await run(['logout', '--json']);
    expect(code).toBe(0);
    expect(JSON.parse(io.out())).toEqual({ logged_out: ['org'] });
    expect(h.core.revokeCalls).toEqual([t.refreshToken]);
    expect(h.core.grantAlive(t.grant)).toBe(false);
    expect(await h.store.get(h.id)).toBeNull();
    expect(readConfig(h.env)).toEqual({ defaultProfiles: {}, profiles: {} });
    expect(io.out() + io.err()).not.toContain(t.refreshToken);
  });

  it('keeps the local copy when the revoke fails, and --force removes it', async () => {
    const t = await h.seed();
    h.core.revokeStatus = 503;
    const failed = await run(['logout']);
    expect(failed.code).toBe(1);
    expect(lastError(failed.io).error.code).toBe('revoke_failed');
    expect((await h.store.get(h.id))?.refreshToken).toBe(t.refreshToken);
    expect(readConfig(h.env).profiles[h.id]).toBeDefined();

    const forced = await run(['logout', '--force']);
    expect(forced.code).toBe(0);
    expect(forced.io.err()).toContain('stays valid');
    expect(await h.store.get(h.id)).toBeNull();
    expect(readConfig(h.env).profiles[h.id]).toBeUndefined();
  });

  it('retires both tokens of a profile whose refresh outcome is unknown', async () => {
    const t = await h.seed();
    await h.store.set(h.id, {
      accessToken: t.accessToken,
      refreshToken: t.refreshToken,
      accessExpiresAt: Date.now() - 1000,
      refreshing: { startedAt: Date.now(), refreshTokenHash: 'x' },
    });
    h.core.revokeStatus = 503; // best effort: the local copy goes anyway
    const { code } = await run(['logout']);
    expect(code).toBe(0);
    expect(h.core.revokeCalls).toEqual([t.refreshToken, t.accessToken]);
    expect(await h.store.get(h.id)).toBeNull();
  });

  it('racing a refresh ends with no tokens and the revoke last', async () => {
    const old = await h.seed({ expired: true });
    h.core.refreshDelayMs = 300;
    const session = createTokenSession({
      profileId: h.id,
      apiUrl: h.core.origin,
      env: h.env,
      store: h.store,
      fetchImpl: fetch,
    });
    const refreshing = session.getAccessToken();
    while (h.core.refreshCount() === 0) await new Promise((r) => setTimeout(r, 5));
    const { code } = await run(['logout']);
    await refreshing;
    expect(code).toBe(0);
    expect(await h.store.get(h.id)).toBeNull();
    const rotated = [...h.core.refreshTokens.entries()].find(
      ([t, v]) => v.grant === old.grant && t !== old.refreshToken,
    )![0];
    expect(h.core.revokeCalls).toEqual([rotated]);
    expect(h.core.grantAlive(old.grant)).toBe(false);
    expect(h.core.refreshCount()).toBe(1);
  });

  it('--all signs out of every profile on the origin', async () => {
    const a = await h.seed();
    const other = core2Profile();
    await other();
    const { code, io } = await run(['logout', '--all', '--json']);
    expect(code).toBe(0);
    expect(JSON.parse(io.out()).logged_out.sort()).toEqual(['org', 'org2']);
    expect(h.core.grantAlive(a.grant)).toBe(false);
    expect(readConfig(h.env).profiles).toEqual({});
  });

  function core2Profile() {
    return async () => {
      const { profileId, updateConfig } = await import('../src/config/store.js');
      const id2 = profileId(h.core.origin, 'org2');
      const t = h.core.issue();
      await h.store.set(id2, {
        accessToken: t.accessToken,
        refreshToken: t.refreshToken,
        accessExpiresAt: Date.now() + 3_600_000,
      });
      await updateConfig(
        (c) => ({
          ...c,
          profiles: {
            ...c.profiles,
            [id2]: {
              apiUrl: h.core.origin,
              org: 'org2',
              orgName: 'Org 2',
              user: 'u',
              level: 'admin',
              scope: 'organization',
              expiresAt: '',
              storage: 'file',
            },
          },
        }),
        h.env,
      );
    };
  }

  it('is a no-op when nothing is signed in', async () => {
    const { code, io } = await run(['logout', '--json']);
    expect(code).toBe(0);
    expect(JSON.parse(io.out())).toEqual({ logged_out: [] });
    expect(h.core.seen).toEqual([]);
  });
});

describe('foxnose whoami', () => {
  it('exits 3 when not logged in', async () => {
    const { code, io } = await run(['whoami']);
    expect(code).toBe(3);
    expect(lastError(io).error.code).toBe('not_authenticated');
  });

  it('prints the grant as JSON', async () => {
    await h.seed();
    h.core.meExtra = {
      scope: 'environments',
      projects: [],
      environments: [
        { key: 'dev', name: 'Dev', project_key: 'p', project_name: 'P', deleted: false },
        { key: 'old', name: 'Old', project_key: 'p', project_name: 'P', deleted: true },
      ],
    };
    const { code, io } = await run(['whoami', '--json']);
    expect(code).toBe(0);
    const doc = JSON.parse(io.out());
    expect(Object.keys(doc).sort()).toEqual(
      ['environments', 'expires_at', 'level', 'organization', 'projects', 'scope', 'user'].sort(),
    );
    expect(doc).toMatchObject({
      user: 'u@example.test',
      organization: { key: 'org', name: 'Org' },
      level: 'admin',
      scope: 'environments',
      expires_at: '2027-01-01T00:00:00Z',
    });
    expect(doc.environments).toHaveLength(2);
  });

  it('marks deleted environments in the human output', async () => {
    await h.seed();
    h.core.meExtra = {
      environments: [
        { key: 'dev', name: 'Dev', project_key: 'p', deleted: false },
        { key: 'old', name: 'Old', project_key: 'p', deleted: true },
      ],
    };
    const { io } = await run(['whoami']);
    expect(io.out()).toContain('Dev (dev), Old (old) (deleted)');
    expect(io.out()).toContain('Org (org)');
  });

  it('tells an organization-wide sign-in from one that can use no environment', async () => {
    await h.seed();
    const all = await run(['whoami']);
    expect(all.io.out()).toMatch(/environments\W+\(all\)/);
    h.core.meExtra = { scope: 'projects', projects: [{ key: 'p' }], environments: [] };
    const none = await run(['whoami']);
    expect(none.io.out()).toMatch(/environments\W+\(none\)/);
  });

  it('refreshes an expired token before asking', async () => {
    await h.seed({ expired: true });
    const { code } = await run(['whoami', '--json']);
    expect(code).toBe(0);
    expect(h.core.refreshCount()).toBe(1);
  });

  it('with management keys prints the auth kind and environment', async () => {
    const { code, io } = await run(['whoami', '--json'], {
      FOXNOSE_MGMT_PUBLIC_KEY: 'pub',
      FOXNOSE_MGMT_PRIVATE_KEY: ecKey(),
      FOXNOSE_ENV: 'dev',
    });
    expect(code).toBe(0);
    expect(JSON.parse(io.out())).toEqual({ auth: 'management_key', environment: 'dev' });
    expect(h.core.seen).toEqual([]);
  });

  it('with management keys and no environment prints null', async () => {
    const { io } = await run(['whoami', '--json'], {
      FOXNOSE_MGMT_PUBLIC_KEY: 'pub',
      FOXNOSE_MGMT_PRIVATE_KEY: ecKey(),
    });
    expect(JSON.parse(io.out())).toEqual({ auth: 'management_key', environment: null });
  });
});

describe('foxnose link', () => {
  const linkFile = () => JSON.parse(readFileSync(join(cwd, '.foxnose', 'config.json'), 'utf8'));

  it('writes only the given keys, and resolveContext reads them back', async () => {
    const { code } = await run(['link', '--project', 'proj', '--env', 'dev']);
    expect(code).toBe(0);
    expect(linkFile()).toEqual({ project: 'proj', env: 'dev' });
    const ctx = resolveContext({}, h.env, { cwd, config: { defaultProfiles: {}, profiles: {} } });
    expect(ctx.project).toBe('proj');
    expect(ctx.env).toBe('dev');
    expect(ctx.org).toBeUndefined();
  });

  it('replaces an existing link file rather than merging it', async () => {
    mkdirSync(join(cwd, '.foxnose'));
    await run(['link', '--org', 'o', '--project', 'p', '--env', 'e']);
    await run(['link', '--env', 'e2']);
    expect(linkFile()).toEqual({ env: 'e2' });
  });

  it('never touches the profile', async () => {
    await h.seed();
    const before = h.file('config.json');
    await run(['link', '--env', 'dev']);
    expect(h.file('config.json')).toBe(before);
  });

  it('exits 2 when nothing is given', async () => {
    const { code } = await run(['link']);
    expect(code).toBe(2);
  });

  it('warns, and still writes, when the grant does not list the environment', async () => {
    await h.seed({ profile: { scope: 'environments' } });
    h.core.meExtra = { scope: 'environments', environments: [{ key: 'other', project_key: 'p' }] };
    const { code, io } = await run(['link', '--env', 'dev']);
    expect(code).toBe(0);
    expect(io.err()).toContain('does not list environment dev');
    expect(linkFile()).toEqual({ env: 'dev' });
  });

  it('warns for a project sign-in that does not list the environment', async () => {
    await h.seed({ profile: { scope: 'projects' } });
    h.core.meExtra = { scope: 'projects', environments: [{ key: 'prod', project_key: 'p' }] };
    const { code, io } = await run(['link', '--env', 'dev']);
    expect(code).toBe(0);
    expect(io.err()).toContain('does not list environment dev');
  });

  describe('without flags', () => {
    const projectGrant = (environments: object[]) => {
      h.core.meExtra = { scope: 'projects', projects: [{ key: 'p', name: 'P' }], environments };
    };

    it('links the one environment a project sign-in can use', async () => {
      await h.seed({ profile: { scope: 'projects' } });
      projectGrant([
        { key: 'dev', name: 'Dev', project_key: 'p', project_name: 'P', deleted: false },
        { key: 'gone', name: 'Gone', project_key: 'p', project_name: 'P', deleted: true },
      ]);
      const { code, io } = await run(['link', '--json']);
      expect(code).toBe(0);
      expect(linkFile()).toEqual({ org: 'org', project: 'p', env: 'dev' });
      expect(JSON.parse(io.out())).toMatchObject({ org: 'org', project: 'p', env: 'dev' });
      expect(io.err()).toBe('');
    });

    it('lists the choices and writes nothing when there are several', async () => {
      await h.seed({ profile: { scope: 'projects' } });
      projectGrant([
        { key: 'dev', project_key: 'p' },
        { key: 'prod', project_key: 'q' },
      ]);
      const { code, io } = await run(['link']);
      expect(code).toBe(2);
      const err = lastError(io).error;
      expect(err.code).toBe('environment_choice');
      expect(err.message).toContain('dev (project p), prod (project q)');
      expect(existsSync(join(cwd, '.foxnose', 'config.json'))).toBe(false);
    });

    it('exits 2 when the sign-in can use no environment', async () => {
      await h.seed({ profile: { scope: 'projects' } });
      projectGrant([]);
      const { code, io } = await run(['link']);
      expect(code).toBe(2);
      expect(lastError(io).error.message).toContain('no environment');
      expect(existsSync(join(cwd, '.foxnose', 'config.json'))).toBe(false);
    });

    it('exits 2 for an organization-wide sign-in and points at envs list', async () => {
      await h.seed();
      const { code, io } = await run(['link']);
      expect(code).toBe(2);
      expect(lastError(io).error.message).toContain('foxnose envs list');
      expect(existsSync(join(cwd, '.foxnose', 'config.json'))).toBe(false);
    });
  });

  it('does not warn when the grant lists it', async () => {
    await h.seed({ profile: { scope: 'environments' } });
    h.core.meExtra = { scope: 'environments', environments: [{ key: 'dev', project_key: 'p' }] };
    const { io } = await run(['link', '--env', 'dev']);
    expect(io.err()).toBe('');
  });
});

describe('logout racing a new sign-in', () => {
  it('does not delete credentials stored after it read the entry', async () => {
    const t = await h.seed();
    const other = h.core.issue();
    h.core.onRevoke = async (token) => {
      if (token !== t.refreshToken) return;
      await h.store.set(h.id, {
        accessToken: other.accessToken,
        refreshToken: other.refreshToken,
        accessExpiresAt: Date.now() + 3_600_000,
      });
    };
    const { code, io } = await run(['logout']);
    expect(code).toBe(1);
    expect(lastError(io).error.code).toBe('lock_lost');
    expect((await h.store.get(h.id))?.refreshToken).toBe(other.refreshToken);
  });
});

describe('an unknown --org', () => {
  it('logout leaves the default profile alone and sends no revoke', async () => {
    const t = await h.seed();
    const { code, io } = await run(['logout', '--org', 'typo', '--json']);
    expect(code).toBe(0);
    expect(JSON.parse(io.out())).toEqual({ logged_out: [] });
    expect(io.err()).toContain('No sign-in for org typo');
    expect(h.core.revokeCalls).toEqual([]);
    expect((await h.store.get(h.id))?.refreshToken).toBe(t.refreshToken);
    expect(readConfig(h.env).profiles[h.id]).toBeDefined();
  });

  it('whoami exits 3 and does not report the default profile', async () => {
    await h.seed();
    const { code, io } = await run(['whoami', '--org', 'typo']);
    expect(code).toBe(3);
    expect(io.out()).toBe('');
    expect(h.core.seen.some((r) => r.path === '/oauth/me')).toBe(false);
  });
});

describe('foxnose whoami with FOXNOSE_TOKEN', () => {
  it('asks /oauth/me with that bearer token and prints the identity', async () => {
    const t = h.core.issue();
    const { code, io } = await run(['whoami', '--json'], { FOXNOSE_TOKEN: t.accessToken });
    expect(code).toBe(0);
    expect(JSON.parse(io.out())).toMatchObject({
      user: 'u@example.test',
      organization: { key: 'org', name: 'Org' },
    });
    const call = h.core.seen.find((r) => r.path === '/oauth/me');
    expect(call?.authorization).toBe(`Bearer ${t.accessToken}`);
    expect(io.out() + io.err()).not.toContain(t.accessToken);
  });

  it('exits 3 when core refuses the token', async () => {
    const { code } = await run(['whoami'], { FOXNOSE_TOKEN: 'fxm_unknown' });
    expect(code).toBe(3);
  });
});

describe('logout with a failing keychain', () => {
  const unreachable = async () => {
    const t = await h.seed({ profile: { storage: 'keychain' } });
    await h.store.deleteFrom('file', h.id);
    return t;
  };

  it('--force removes a keychain profile whose keychain cannot be reached', async () => {
    await unreachable();
    const failed = await run(['logout'], {}, { keyring: null });
    expect(failed.code).toBe(1);
    expect(readConfig(h.env).profiles[h.id]).toBeDefined();

    const forced = await run(['logout', '--force'], {}, { keyring: null });
    expect(forced.code).toBe(0);
    expect(forced.io.err()).toContain('may stay valid');
    expect(readConfig(h.env).profiles[h.id]).toBeUndefined();
  });

  it('reports a keychain entry that could not be deleted, and --force warns', async () => {
    const fake = fakeKeyring();
    const kc = openStore({ keyring: fake.keyring, warn: () => {}, env: h.env });
    const t = h.core.issue();
    await kc.set(h.id, {
      accessToken: t.accessToken,
      refreshToken: t.refreshToken,
      accessExpiresAt: Date.now() + 3_600_000,
    });
    await h.seed({ profile: { storage: 'keychain' } });
    await h.store.deleteFrom('file', h.id);
    const Entry = fake.keyring.Entry;
    const stuck = {
      Entry: class extends Entry {
        deletePassword(): boolean {
          throw new Error('locked');
        }
      },
    };
    const failed = await run(['logout'], {}, { keyring: stuck });
    expect(failed.code).toBe(1);
    expect(lastError(failed.io).error.code).toBe('keychain_unavailable');
    expect(readConfig(h.env).profiles[h.id]).toBeDefined();

    const forced = await run(['logout', '--force'], {}, { keyring: stuck });
    expect(forced.code).toBe(0);
    expect(forced.io.err()).toContain('could not be removed from the OS keychain');
    expect(readConfig(h.env).profiles[h.id]).toBeUndefined();
  });

  it('warns when both halves of an unknown-outcome sign-in fail to revoke', async () => {
    const t = await h.seed();
    await h.store.set(h.id, {
      accessToken: t.accessToken,
      refreshToken: t.refreshToken,
      accessExpiresAt: Date.now() - 1000,
      refreshing: { startedAt: Date.now(), refreshTokenHash: 'x' },
    });
    h.core.revokeStatus = 503;
    const { code, io } = await run(['logout']);
    expect(code).toBe(0);
    expect(io.err()).toContain('may stay valid');
    expect(await h.store.get(h.id)).toBeNull();
  });
});

describe('foxnose link and symbolic links', () => {
  it('refuses to write through a symlinked config file, leaving its target alone', async () => {
    await h.seed();
    const target = join(h.dir, 'config.json');
    const before = readFileSync(target, 'utf8');
    mkdirSync(join(cwd, '.foxnose'));
    symlinkSync(target, join(cwd, '.foxnose', 'config.json'));
    const { code, io } = await run(['link', '--env', 'dev']);
    expect(code).toBe(1);
    expect(lastError(io).error.code).toBe('unsafe_path');
    expect(readFileSync(target, 'utf8')).toBe(before);
  });

  it('refuses a symlinked .foxnose directory', async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'fx-else-'));
    try {
      symlinkSync(elsewhere, join(cwd, '.foxnose'));
      const { code } = await run(['link', '--env', 'dev']);
      expect(code).toBe(1);
      expect(existsSync(join(elsewhere, 'config.json'))).toBe(false);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});
