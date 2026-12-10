import { chmodSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { usageError } from '../output/errors.js';

export const DEFAULT_API_ORIGIN = 'https://api.foxnose.net';

type Env = Record<string, string | undefined>;

/** The per-user directory for config and credentials. It is created or chmodded to 0700 on POSIX. */
export function configDir(
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  let dir: string;
  if (env.FOXNOSE_CONFIG_DIR) dir = env.FOXNOSE_CONFIG_DIR;
  else if (platform === 'win32')
    dir = join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'foxnose');
  else dir = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'foxnose');
  ensureDir(dir, platform);
  return dir;
}

export function ensureDir(dir: string, platform: NodeJS.Platform = process.platform): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (platform !== 'win32') chmodSync(dir, 0o700);
}

export function configPath(name: string, env: Env = process.env): string {
  return join(configDir(env), name);
}

/** Normalises an API URL to its origin; anything that is not an http(s) URL is a usage error. */
export function normalizeOrigin(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw usageError(`Not a valid API URL: ${url}`);
  }
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw usageError(`Not a valid API URL: ${url}. Use https, or http for a loopback host.`);
  }
  return parsed.origin;
}
