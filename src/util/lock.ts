import { randomBytes } from 'node:crypto';
import {
  closeSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeSync,
} from 'node:fs';
import { hostname as osHostname } from 'node:os';
import { join } from 'node:path';
import { configDir } from '../config/paths.js';
import { CliError } from '../output/errors.js';

export interface LockOptions {
  /** Directory holding the lock file. Defaults to the config directory. */
  dir?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  isPidAlive?: (pid: number) => boolean;
  hostname?: string;
  /** A lock whose mtime is older than this is stale. */
  staleMs?: number;
  /** How long a waiter polls before giving up. */
  waitMs?: number;
  pollMs?: number;
  heartbeatMs?: number;
  /** Tests turn the heartbeat off to model a holder that stalled. */
  heartbeat?: boolean;
}

interface LockInfo {
  token: string;
  pid: number;
  host: string;
  startedAt: number;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readInfo(path: string): LockInfo | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<LockInfo>;
    if (typeof parsed.token === 'string') return parsed as LockInfo;
  } catch {
    /* missing, empty or half-written */
  }
  return null;
}

function isErrno(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException)?.code === code;
}

/**
 * Cross-process mutual exclusion on a lock file. The holder keeps the mtime fresh with a
 * heartbeat, so only a dead or stalled holder is ever displaced.
 */
export async function withLock<T>(
  name: string,
  fn: () => Promise<T>,
  opts: LockOptions = {},
): Promise<T> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const alive = opts.isPidAlive ?? pidAlive;
  const host = opts.hostname ?? osHostname();
  const staleMs = opts.staleMs ?? 30_000;
  const waitMs = opts.waitMs ?? 20_000;
  const pollMs = opts.pollMs ?? 100;
  const lockPath = join(opts.dir ?? configDir(), `${name}.lock`);
  const token = randomBytes(16).toString('hex');
  const info: LockInfo = { token, pid: process.pid, host, startedAt: now() };

  const tryAcquire = (): boolean => {
    let fd: number;
    try {
      fd = openSync(lockPath, 'wx', 0o600);
    } catch (err) {
      if (isErrno(err, 'EEXIST')) return false;
      throw err;
    }
    try {
      writeSync(fd, JSON.stringify(info));
    } finally {
      closeSync(fd);
    }
    const stamp = new Date(now());
    utimesSync(lockPath, stamp, stamp);
    return true;
  };

  /** Returns the token of a stale lock, or null when the lock is live. */
  const staleToken = (): string | null | undefined => {
    let mtimeMs: number;
    try {
      mtimeMs = statSync(lockPath).mtimeMs;
    } catch {
      return undefined; // vanished: just try again
    }
    const held = readInfo(lockPath);
    const deadHolder = held !== null && held.host === host && !alive(held.pid);
    if (deadHolder || now() - mtimeMs > staleMs) return held?.token ?? '';
    return null;
  };

  const breakStale = (observed: string): void => {
    const moved = `${lockPath}.${token}.stale`;
    try {
      renameSync(lockPath, moved);
    } catch {
      return; // someone else broke it first
    }
    const taken = readInfo(moved);
    if (taken && taken.token !== observed && observed !== '') {
      // A fresh lock was swapped in between the check and the rename: put it back.
      try {
        linkSync(moved, lockPath);
      } catch {
        /* the lock was re-created meanwhile; the displaced holder will notice at release */
      }
    }
    try {
      unlinkSync(moved);
    } catch {
      /* already gone */
    }
  };

  const deadline = now() + waitMs;
  while (!tryAcquire()) {
    const stale = staleToken();
    if (typeof stale === 'string') {
      breakStale(stale);
      continue;
    }
    if (stale === undefined) continue;
    if (now() >= deadline) {
      throw new CliError('Another foxnose process is busy; try again', {
        exitCode: 1,
        code: 'api_error',
      });
    }
    await sleep(pollMs);
  }

  const timer =
    opts.heartbeat === false
      ? undefined
      : setInterval(() => {
          try {
            const stamp = new Date(now());
            utimesSync(lockPath, stamp, stamp);
          } catch {
            /* the lock was taken from us; release will notice */
          }
        }, opts.heartbeatMs ?? 2000);
  timer?.unref();

  try {
    return await fn();
  } finally {
    if (timer) clearInterval(timer);
    if (readInfo(lockPath)?.token === token) {
      try {
        unlinkSync(lockPath);
      } catch {
        /* already gone */
      }
    }
  }
}
