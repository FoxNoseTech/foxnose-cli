import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { normalizeOrigin } from '../src/config/paths.js';
import { requireEnv, resolveContext } from '../src/config/context.js';
import {
  profileId,
  readConfig,
  updateConfig,
  type Config,
  type Profile,
} from '../src/config/store.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fx-ctx-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const API = 'https://api.foxnose.net';
const profile = (over: Partial<Profile> = {}): Profile => ({
  apiUrl: API,
  org: 'org1',
  orgName: 'Org One',
  user: 'a@b.c',
  level: 'org',
  scope: 'x',
  expiresAt: '2030-01-01T00:00:00Z',
  storage: 'file',
  defaultProject: 'pp',
  defaultEnv: 'pe',
  ...over,
});
const config = (p: Profile = profile()): Config => ({
  defaultProfiles: { [p.apiUrl]: profileId(p.apiUrl, p.org) },
  profiles: { [profileId(p.apiUrl, p.org)]: p },
});
const link = (obj: object) => {
  mkdirSync(join(dir, '.foxnose'), { recursive: true });
  writeFileSync(join(dir, '.foxnose', 'config.json'), JSON.stringify(obj));
};

describe('an organization that was asked for but has no profile', () => {
  const base = () => ({ cwd: dir, config: config() });

  it('never falls back to the default profile (flag)', () => {
    const ctx = resolveContext({ org: 'typo' }, {}, base());
    expect(ctx.profileId).toBeUndefined();
    expect(ctx.profile).toBeUndefined();
    expect(ctx).toMatchObject({ org: 'typo', project: undefined, env: undefined });
  });

  it('never falls back to the default profile (FOXNOSE_ORG)', () => {
    const ctx = resolveContext({}, { FOXNOSE_ORG: 'typo' }, base());
    expect(ctx.profileId).toBeUndefined();
    expect(ctx.org).toBe('typo');
  });

  it('never falls back to the default profile (link file)', () => {
    link({ org: 'typo' });
    const ctx = resolveContext({}, {}, base());
    expect(ctx.profileId).toBeUndefined();
    expect(ctx.org).toBe('typo');
  });

  it('still selects an existing profile by name', () => {
    expect(resolveContext({ org: 'org1' }, {}, base()).profileId).toBe(profileId(API, 'org1'));
  });
});

describe('resolveContext', () => {
  it('resolves org, project and env in order: flags, env vars, link file, profile', () => {
    const cfg = config();
    const base = { cwd: dir, config: cfg };
    expect(resolveContext({}, {}, base)).toMatchObject({ org: 'org1', project: 'pp', env: 'pe' });

    link({ project: 'lp', env: 'le' });
    expect(resolveContext({}, {}, base)).toMatchObject({ project: 'lp', env: 'le' });

    const vars = { FOXNOSE_PROJECT: 'vp', FOXNOSE_ENV: 've' };
    expect(resolveContext({}, vars, base)).toMatchObject({ project: 'vp', env: 've' });

    const flags = { project: 'fp', env: 'fe' };
    expect(resolveContext(flags, vars, base)).toMatchObject({ project: 'fp', env: 'fe' });
  });

  it('prefers a flag or variable org to the profile org and drops the other org defaults', () => {
    const cfg = config();
    const ctx = resolveContext({ org: 'other' }, {}, { cwd: dir, config: cfg });
    expect(ctx.org).toBe('other');
    expect(ctx.project).toBeUndefined();
    expect(resolveContext({}, { FOXNOSE_ORG: 'o2' }, { cwd: dir, config: cfg }).org).toBe('o2');
  });

  it('selects the profile matching the requested org', () => {
    const cfg = config();
    const second = profile({ org: 'org2', defaultEnv: 'e2' });
    cfg.profiles[profileId(API, 'org2')] = second;
    const ctx = resolveContext({ org: 'org2' }, {}, { cwd: dir, config: cfg });
    expect(ctx).toMatchObject({ profileId: `${API}|org2`, env: 'e2' });
  });

  it('never lets a link file set the API origin', () => {
    link({ apiUrl: 'https://evil.example', env: 'e' });
    const warnings: string[] = [];
    const ctx = resolveContext(
      {},
      {},
      { cwd: dir, config: config(), warn: (m) => warnings.push(m) },
    );
    expect(ctx.apiUrl).toBe(API);
    expect(warnings).toHaveLength(1);
  });

  it('resolves the origin from the flag, then the variable, then the profile, then the default', () => {
    const cfg = config(profile({ apiUrl: 'https://staging.example' }));
    const opts = { cwd: dir, config: cfg };
    expect(
      resolveContext(
        { apiUrl: 'https://flag.example/path' },
        { FOXNOSE_API_URL: 'https://v.example' },
        opts,
      ).apiUrl,
    ).toBe('https://flag.example');
    expect(resolveContext({}, { FOXNOSE_API_URL: 'https://v.example' }, opts).apiUrl).toBe(
      'https://v.example',
    );
    expect(resolveContext({}, {}, opts).apiUrl).toBe('https://staging.example');
    expect(
      resolveContext({}, {}, { cwd: dir, config: { defaultProfiles: {}, profiles: {} } }).apiUrl,
    ).toBe(API);
  });
});

describe('profileId', () => {
  it('keys by origin, so http and https differ and paths are dropped', () => {
    expect(profileId('http://localhost:3000', 'o')).not.toBe(
      profileId('https://localhost:3000', 'o'),
    );
    expect(profileId('https://x.test/some/path', 'o')).toBe('https://x.test|o');
  });
});

describe('API origins', () => {
  it('accepts http only for loopback hosts', () => {
    for (const ok of [
      'http://127.0.0.1:8000',
      'http://localhost',
      'http://[::1]:9',
      'https://api.x.test',
    ]) {
      expect(() => normalizeOrigin(ok)).not.toThrow();
    }
    for (const bad of ['http://api.example.com', 'http://10.0.0.5', 'ftp://localhost']) {
      expect(() => normalizeOrigin(bad)).toThrowError(expect.objectContaining({ exitCode: 2 }));
    }
  });
});

describe('requireEnv', () => {
  it('exits 2 and names --env', () => {
    expect(() => requireEnv({})).toThrowError(/--env/);
    try {
      requireEnv({});
    } catch (e) {
      expect(e).toMatchObject({ exitCode: 2, code: 'usage' });
    }
    expect(requireEnv({ env: 'e' })).toBe('e');
  });
});

describe('config store', () => {
  it('keeps both profiles when two updates run concurrently', async () => {
    const env = { FOXNOSE_CONFIG_DIR: dir };
    const a = profile({ org: 'a' });
    const b = profile({ org: 'b' });
    await Promise.all([
      updateConfig((c) => ({ ...c, profiles: { ...c.profiles, [profileId(API, 'a')]: a } }), env),
      updateConfig((c) => ({ ...c, profiles: { ...c.profiles, [profileId(API, 'b')]: b } }), env),
    ]);
    expect(Object.keys(readConfig(env).profiles).sort()).toEqual([`${API}|a`, `${API}|b`]);
  });
});
