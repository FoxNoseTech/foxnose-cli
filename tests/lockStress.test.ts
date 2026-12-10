import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MockCore } from './helpers/mockCore.js';
import { refreshLockName } from '../src/sdk/tokenSession.js';
import { openStore } from '../src/auth/storage.js';

let work: string;
let lockWorker: string;
let refreshWorker: string;

const bundle = (entry: string, outfile: string) =>
  build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    logLevel: 'silent',
    external: ['@napi-rs/keyring'],
    banner: {
      js: "import { createRequire as c } from 'node:module'; const require = c(import.meta.url);",
    },
  });

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), 'fx-stress-'));
  lockWorker = join(work, 'lockWorker.mjs');
  refreshWorker = join(work, 'refreshWorker.mjs');
  await bundle('tests/fixtures/lockWorker.ts', lockWorker);
  await bundle('tests/fixtures/refreshWorker.ts', refreshWorker);
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

type Leftover = 'old mtime' | 'dead pid';

/** A lock left behind by a crashed holder. */
function leaveStaleLock(path: string, kind: Leftover): void {
  if (kind === 'old mtime') {
    // Another host: only the mtime says it is stale.
    writeFileSync(path, JSON.stringify({ token: 'dead', pid: 1, host: 'elsewhere', startedAt: 0 }));
    const old = new Date(Date.now() - 60_000);
    utimesSync(path, old, old);
  } else {
    writeFileSync(
      path,
      JSON.stringify({ token: 'dead', pid: 2 ** 22 + 12345, host: hostname(), startedAt: 0 }),
    );
  }
}

const run = (args: string[], env: NodeJS.ProcessEnv = {}) =>
  new Promise<string>((resolve) => {
    let stdout = '';
    const child = spawn(process.execPath, args, { env: { ...process.env, ...env } });
    child.stdout.on('data', (d) => (stdout += d));
    child.on('close', () => resolve(stdout));
  });

describe('breaking a stale lock under contention', () => {
  const ROUNDS = 30;
  for (const kind of ['old mtime', 'dead pid'] as Leftover[]) {
    it(`five processes never hold the lock together (${kind}, ${ROUNDS} rounds)`, async () => {
      let violations = 0;
      const errors: string[] = [];
      for (let i = 0; i < ROUNDS; i++) {
        const dir = mkdtempSync(join(tmpdir(), 'fx-lk-'));
        leaveStaleLock(join(dir, 'x.lock'), kind);
        await Promise.all([1, 2, 3, 4, 5].map(() => run([lockWorker, dir])));
        if (existsSync(join(dir, 'VIOLATION'))) violations += 1;
        if (existsSync(join(dir, 'ERR'))) errors.push(readFileSync(join(dir, 'ERR'), 'utf8'));
        rmSync(dir, { recursive: true, force: true });
      }
      expect({ violations, errors }).toEqual({ violations: 0, errors: [] });
    }, 120_000);
  }

  it(`five refreshing processes send the token once per round (${ROUNDS} rounds)`, async () => {
    const core = await new MockCore().start();
    try {
      const bad: string[] = [];
      for (let i = 0; i < ROUNDS; i++) {
        const dir = mkdtempSync(join(tmpdir(), 'fx-rf-'));
        const env = { FOXNOSE_CONFIG_DIR: dir };
        const profile = `p${i}|org`;
        const store = openStore({ keyring: null, insecureStorage: true, warn: () => {}, env });
        const t = core.issue();
        await store.set(profile, {
          accessToken: t.accessToken,
          refreshToken: t.refreshToken,
          accessExpiresAt: Date.now() - 1000,
        });
        leaveStaleLock(join(dir, `${refreshLockName(profile)}.lock`), 'old mtime');
        const before = core.refreshCount();
        const out = await Promise.all(
          [1, 2, 3, 4, 5].map(() => run([refreshWorker, core.origin, profile], env)),
        );
        const results = out.map((s) => JSON.parse(s || '{"error":"crash"}'));
        const ok =
          core.refreshCount() - before === 1 &&
          core.grantAlive(t.grant) &&
          results.every((r) => typeof r.token === 'string');
        if (!ok) bad.push(`round ${i}: ${JSON.stringify(results)}`);
        rmSync(dir, { recursive: true, force: true });
      }
      expect(bad).toEqual([]);
    } finally {
      await core.stop();
    }
  }, 180_000);
});
