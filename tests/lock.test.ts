import {
  mkdtempSync,
  existsSync,
  readFileSync,
  writeFileSync,
  rmSync,
  readdirSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withLock } from '../src/util/lock.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fx-lock-'));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const lockFile = () => join(dir, 'x.lock');
const info = (over: object) =>
  JSON.stringify({ token: 'other', pid: 1, host: 'h', startedAt: 0, ...over });

describe('withLock', () => {
  it('runs the function and removes the lock', async () => {
    const result = await withLock(
      'x',
      async () => {
        expect(existsSync(lockFile())).toBe(true);
        return 7;
      },
      { dir },
    );
    expect(result).toBe(7);
    expect(existsSync(lockFile())).toBe(false);
  });

  it('serialises concurrent holders', async () => {
    let active = 0;
    let max = 0;
    const run = () =>
      withLock(
        'x',
        async () => {
          active += 1;
          max = Math.max(max, active);
          await new Promise((r) => setTimeout(r, 20));
          active -= 1;
        },
        { dir, pollMs: 5 },
      );
    await Promise.all([run(), run(), run()]);
    expect(max).toBe(1);
  });

  it('breaks a lock held by a dead pid on this host', async () => {
    writeFileSync(lockFile(), info({ host: 'me', pid: 999999 }));
    const ran = await withLock('x', async () => true, {
      dir,
      hostname: 'me',
      isPidAlive: () => false,
    });
    expect(ran).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('does not trust a pid from another host', async () => {
    writeFileSync(lockFile(), info({ host: 'elsewhere', pid: 999999 }));
    await expect(
      withLock('x', async () => true, {
        dir,
        hostname: 'me',
        isPidAlive: () => false,
        waitMs: 150,
        pollMs: 20,
      }),
    ).rejects.toMatchObject({ exitCode: 1, message: expect.stringContaining('busy') });
  });

  it('breaks a lock whose mtime is older than 30 s', async () => {
    writeFileSync(lockFile(), info({ host: 'elsewhere' }));
    const future = Date.now() + 31_000;
    expect(await withLock('x', async () => true, { dir, now: () => future })).toBe(true);
  });

  it('does not break a live lock whose heartbeat keeps running, however long it is held', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'Date'] });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const holder = withLock('x', () => gate, { dir });
    const holderToken = JSON.parse(readFileSync(lockFile(), 'utf8')).token;

    let waiterRan = false;
    const waiter = withLock(
      'x',
      async () => {
        waiterRan = true;
      },
      { dir, waitMs: 120_000 },
    );
    await vi.advanceTimersByTimeAsync(45_000);
    expect(waiterRan).toBe(false);
    expect(JSON.parse(readFileSync(lockFile(), 'utf8')).token).toBe(holderToken);

    release();
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all([holder, waiter]);
    expect(waiterRan).toBe(true);
  });

  it('breaks the lock of a holder whose heartbeat stopped', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'Date'] });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const holder = withLock('x', () => gate, { dir, heartbeat: false });
    let waiterRan = false;
    const waiter = withLock('x', async () => void (waiterRan = true), { dir, waitMs: 120_000 });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(waiterRan).toBe(false);
    await vi.advanceTimersByTimeAsync(3_000);
    await waiter;
    expect(waiterRan).toBe(true);
    release();
    await holder;
  });

  it('recreates a lock directory that was removed, without spinning', async () => {
    const nested = join(dir, 'gone');
    expect(await withLock('x', async () => 'ran', { dir: nested, pollMs: 5 })).toBe('ran');
    expect(existsSync(join(nested, 'x.lock'))).toBe(false);
  });

  it('gives up with exit 1 if the directory can never be created', async () => {
    writeFileSync(join(dir, 'file'), '');
    await expect(
      withLock('x', async () => 1, { dir: join(dir, 'file', 'sub'), waitMs: 100, pollMs: 5 }),
    ).rejects.toThrow();
  });

  it('removes an abandoned break file, then breaks the stale lock', async () => {
    writeFileSync(lockFile(), info({ host: 'elsewhere' }));
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockFile(), old, old);
    writeFileSync(`${lockFile()}.break`, 'dead-breaker');
    utimesSync(`${lockFile()}.break`, old, old);
    expect(await withLock('x', async () => true, { dir, pollMs: 5 })).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('leaves a fresh break file of a live breaker alone', async () => {
    writeFileSync(lockFile(), info({ host: 'elsewhere' }));
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockFile(), old, old);
    writeFileSync(`${lockFile()}.break`, 'live-breaker');
    await expect(
      withLock('x', async () => true, { dir, pollMs: 5, waitMs: 100 }),
    ).rejects.toMatchObject({ exitCode: 1 });
    expect(readFileSync(`${lockFile()}.break`, 'utf8')).toBe('live-breaker');
  });

  it('never unlinks a lock that carries another token', async () => {
    await withLock(
      'x',
      async () => {
        writeFileSync(lockFile(), info({ token: 'someone-else' }));
      },
      { dir },
    );
    expect(JSON.parse(readFileSync(lockFile(), 'utf8')).token).toBe('someone-else');
  });

  it('releases the lock when the function throws', async () => {
    await expect(
      withLock(
        'x',
        async () => {
          throw new Error('boom');
        },
        { dir },
      ),
    ).rejects.toThrow('boom');
    expect(existsSync(lockFile())).toBe(false);
  });

  it('gives up with exit 1 after the wait budget', async () => {
    let release!: () => void;
    const holder = withLock('x', () => new Promise<void>((r) => (release = r)), { dir });
    await expect(
      withLock('x', async () => 1, { dir, waitMs: 100, pollMs: 10 }),
    ).rejects.toMatchObject({ exitCode: 1, message: 'Another foxnose process is busy; try again' });
    release();
    await holder;
  });
});
