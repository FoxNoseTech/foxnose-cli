import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, type CredentialStore } from '../../src/auth/storage.js';
import { profileId, updateConfig, type Profile } from '../../src/config/store.js';
import { testIo, type TestIo } from '../helpers.js';
import { MockCore } from './mockCore.js';

export interface Harness {
  core: MockCore;
  dir: string;
  env: Record<string, string>;
  store: CredentialStore;
  id: string;
  io(extra?: Record<string, string>): TestIo;
  seed(over?: { expired?: boolean; profile?: Partial<Profile> }): Promise<{
    grant: string;
    accessToken: string;
    refreshToken: string;
  }>;
  file(name: string): string | null;
  cleanup(): Promise<void>;
}

export async function harness(): Promise<Harness> {
  const core = await new MockCore().start();
  const dir = mkdtempSync(join(tmpdir(), 'fx-login-'));
  const env = { FOXNOSE_CONFIG_DIR: dir, FOXNOSE_API_URL: core.origin };
  const store = openStore({ keyring: null, insecureStorage: true, warn: () => {}, env });
  const id = profileId(core.origin, 'org');
  return {
    core,
    dir,
    env,
    store,
    id,
    io: (extra = {}) => testIo({ env: { ...env, ...extra } }),
    async seed(over = {}) {
      const t = core.issue();
      await store.set(id, {
        accessToken: t.accessToken,
        refreshToken: t.refreshToken,
        accessExpiresAt: Date.now() + (over.expired ? -1000 : 3_600_000),
      });
      await updateConfig(
        (c) => ({
          defaultProfiles: { ...c.defaultProfiles, [core.origin]: id },
          profiles: {
            ...c.profiles,
            [id]: {
              apiUrl: core.origin,
              org: 'org',
              orgName: 'Org',
              user: 'old@example.test',
              level: 'admin',
              scope: 'organization',
              expiresAt: '2026-01-01T00:00:00Z',
              storage: 'file',
              ...over.profile,
            },
          },
        }),
        env,
      );
      return t;
    },
    file(name) {
      const path = join(dir, name);
      return existsSync(path) ? readFileSync(path, 'utf8') : null;
    },
    async cleanup() {
      await core.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A raw GET to the login listener: it is reached directly, never through the fetch guard. */
export function rawRequest(
  url: string,
  opts: {
    method?: string;
    query?: [string, string][];
    path?: string;
    rawQuery?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}> {
  const base = new URL(url);
  const query =
    opts.rawQuery ??
    (opts.query ?? [])
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
  const path = `${opts.path ?? base.pathname}${query ? `?${query}` : ''}`;
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: base.hostname,
        port: base.port,
        path,
        method: opts.method ?? 'GET',
        headers: opts.headers,
      },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}
