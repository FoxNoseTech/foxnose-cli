import { randomBytes } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeSync,
} from 'node:fs';
import { hostname as osHostname } from 'node:os';
import { dirname, join } from 'node:path';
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

/** What a lock holder can ask of its own lock. */
export interface LockHandle {
  /** True while the lock file still carries this holder's token. */
  stillHeld(): boolean;
  /** Refreshes the lock's mtime, for use after a call that may have blocked. */
  touch(): void;
}

/** A break file older than this belongs to a breaker that died. */
const BREAK_ABANDONED_MS = 10_000;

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
  fn: (handle: LockHandle) => Promise<T>,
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
      if (isErrno(err, 'ENOENT')) {
        // The lock directory is gone: recreate it, and try again on the next turn.
        try {
          mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
        } catch {
          /* the retry reports it, or the deadline does */
        }
        return false;
      }
      throw err;
    }
    try {
      writeSync(fd, JSON.stringify(info));
    } finally {
      closeSync(fd);
    }
    try {
      const stamp = new Date(now());
      utimesSync(lockPath, stamp, stamp);
    } catch (err) {
      // The lock was taken from us before it was even stamped.
      if (isErrno(err, 'ENOENT')) return false;
      throw err;
    }
    return true;
  };

  /** Whether the lock at `lockPath` is dead: its holder's pid is gone, or its mtime is old. */
  const isStale = (held: LockInfo | null): boolean | undefined => {
    let mtimeMs: number;
    try {
      mtimeMs = statSync(lockPath).mtimeMs;
    } catch {
      return undefined; // vanished: just try again
    }
    const deadHolder = held !== null && held.host === host && !alive(held.pid);
    return deadHolder || now() - mtimeMs > staleMs;
  };

  /** Returns the token of a stale lock, '' if it carries none, or null when the lock is live. */
  const staleToken = (): string | null | undefined => {
    const held = readInfo(lockPath);
    const stale = isStale(held);
    if (stale === undefined) return undefined;
    return stale ? (held?.token ?? '') : null;
  };

  const breakPath = `${lockPath}.break`;

  /**
   * Removes the lock only if it still carries `observed` and is still stale. Breakers take
   * turns on a second file, so a lock that a waiter has just acquired is never removed by a
   * breaker that looked at the old one. Returns false when another breaker is at work.
   */
  const breakStale = (observed: string): boolean => {
    let fd: number;
    try {
      fd = openSync(breakPath, 'wx', 0o600);
    } catch (err) {
      if (isErrno(err, 'EEXIST')) {
        // A breaker that died mid-way leaves this file behind; it is abandoned when old. It is
        // removed only if it still carries the content that was seen to be old.
        try {
          const seen = readFileSync(breakPath, 'utf8');
          if (
            now() - statSync(breakPath).mtimeMs > BREAK_ABANDONED_MS &&
            readFileSync(breakPath, 'utf8') === seen
          ) {
            unlinkSync(breakPath);
          }
        } catch {
          /* gone already */
        }
      }
      return false;
    }
    try {
      writeSync(fd, token);
      const stamp = new Date(now());
      try {
        utimesSync(breakPath, stamp, stamp);
      } catch {
        /* a stale break file was removed under us: the checks below still hold */
      }
      const held = readInfo(lockPath);
      if ((held?.token ?? '') === observed && isStale(held) === true) {
        // Read again after the stat: a lock replaced in between carries another token.
        if ((readInfo(lockPath)?.token ?? '') === observed) unlinkSync(lockPath);
      }
    } catch (err) {
      if (!isErrno(err, 'ENOENT')) throw err;
    } finally {
      closeSync(fd);
      try {
        // Another breaker may have judged this file abandoned and replaced it: leave theirs.
        if (readFileSync(breakPath, 'utf8') === token) unlinkSync(breakPath);
      } catch {
        /* already gone */
      }
    }
    return true;
  };

  const deadline = now() + waitMs;
  while (!tryAcquire()) {
    const stale = staleToken();
    if (typeof stale === 'string' && now() < deadline) {
      if (!breakStale(stale)) await sleep(Math.min(pollMs, 20));
      continue;
    }
    if (stale === undefined && now() < deadline) {
      // The lock vanished, or its directory did: retry soon, without spinning.
      await sleep(Math.min(pollMs, 10));
      continue;
    }
    if (now() >= deadline) {
      throw new CliError('Another foxnose process is busy; try again', {
        exitCode: 1,
        code: 'api_error',
      });
    }
    await sleep(pollMs);
  }

  const touch = (): void => {
    try {
      const stamp = new Date(now());
      utimesSync(lockPath, stamp, stamp);
    } catch {
      /* the lock was taken from us; stillHeld() reports it */
    }
  };
  const stillHeld = (): boolean => readInfo(lockPath)?.token === token;

  const timer = opts.heartbeat === false ? undefined : setInterval(touch, opts.heartbeatMs ?? 2000);
  timer?.unref();

  try {
    return await fn({ stillHeld, touch });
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
