import {
  chmodSync,
  closeSync,
  constants,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { CliError } from '../output/errors.js';
import { withLock, type LockOptions } from '../util/lock.js';
import { ensureDir } from './paths.js';

export type FileMode = 0o600 | 0o644;

function isErrno(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException)?.code === code;
}

function fsyncDir(dir: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(dir, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The file exists but is not valid JSON. Other read failures are not corruption. */
export class CorruptFileError extends CliError {
  constructor(readonly path: string) {
    super(`${path} is unreadable; run foxnose login again`, { exitCode: 1 });
    this.name = 'CorruptFileError';
  }
}

/** Reads a JSON file. Returns undefined if it does not exist; throws CliError exit 1 if it does not parse. */
export function readJsonFile<T>(path: string): T | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    if (isErrno(err, 'ENOENT')) return undefined;
    const code = (err as NodeJS.ErrnoException)?.code ?? 'unknown error';
    throw new CliError(`${path} could not be read (${code})`, { exitCode: 1 });
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new CorruptFileError(path);
  }
}

/**
 * Read-modify-write under a per-file lock. The new content replaces the file atomically and is
 * flushed to disk, including the directory entry, before the call returns.
 */
export async function updateJsonFile<T>(
  path: string,
  mode: FileMode,
  fn: (current: T | undefined) => T,
  lockOpts: LockOptions = {},
): Promise<T> {
  const dir = dirname(path);
  ensureDir(dir);
  return withLock(
    basename(path),
    async () => {
      let current: T | undefined;
      try {
        current = readJsonFile<T>(path);
      } catch (err) {
        if (!(err instanceof CorruptFileError)) throw err;
        const moved = `${path}.corrupt-${Math.floor(Date.now() / 1000)}`;
        renameSync(path, moved);
        throw new CliError(
          `${path} was unreadable and was moved to ${moved}; run foxnose login again`,
          { exitCode: 1 },
        );
      }
      const next = fn(current);
      const tmp = join(
        dir,
        `.${basename(path)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
      );
      const fd = openSync(tmp, 'wx', mode);
      try {
        writeSync(fd, `${JSON.stringify(next, null, 2)}\n`);
        fsyncSync(fd);
      } catch (err) {
        closeSync(fd);
        unlinkSync(tmp);
        throw err;
      }
      closeSync(fd);
      try {
        // The open mode is reduced by the umask, and a wider existing file must be tightened.
        if (process.platform !== 'win32') chmodSync(tmp, mode);
        renameSync(tmp, path);
      } catch (err) {
        try {
          unlinkSync(tmp);
        } catch {
          /* already gone */
        }
        throw err;
      }
      fsyncDir(dir);
      return next;
    },
    { dir, ...lockOpts },
  );
}

export interface LinkFile {
  path: string;
  org?: string;
  project?: string;
  env?: string;
}

const LINK_KEYS = new Set(['org', 'project', 'env']);

/**
 * Finds the nearest `.foxnose/config.json` from `cwd` upward. Only org, project and env are
 * read; any other key is ignored with a warning, so a checkout cannot change the API origin.
 */
export function findLinkFile(cwd: string, warn: (msg: string) => void = () => {}): LinkFile | null {
  let dir = cwd;
  for (;;) {
    const path = join(dir, '.foxnose', 'config.json');
    if (isFile(path)) return readLink(path, warn);
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function readLink(path: string, warn: (msg: string) => void): LinkFile | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    warn(`Ignoring ${path}: it is not valid JSON`);
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    warn(`Ignoring ${path}: expected a JSON object`);
    return null;
  }
  const out: LinkFile = { path };
  for (const [key, value] of Object.entries(parsed)) {
    if (!LINK_KEYS.has(key)) {
      warn(`Ignoring key "${key}" in ${path}; only org, project and env are read from it`);
    } else if (typeof value !== 'string' || value === '') {
      warn(`Ignoring key "${key}" in ${path}: expected a non-empty string`);
    } else {
      out[key as 'org' | 'project' | 'env'] = value;
    }
  }
  return out;
}
