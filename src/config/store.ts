import { join } from 'node:path';
import { renameSync } from 'node:fs';
import { CorruptFileError, readJsonFile, updateJsonFile } from './files.js';
import { withLock } from '../util/lock.js';
import { configDir, normalizeOrigin } from './paths.js';

export interface Profile {
  apiUrl: string;
  org: string;
  orgName: string;
  user: string;
  level: string;
  scope: string;
  expiresAt: string;
  storage: 'keychain' | 'file';
  defaultProject?: string;
  defaultEnv?: string;
}

export interface Config {
  defaultProfiles: Record<string, string>;
  profiles: Record<string, Profile>;
}

type Env = Record<string, string | undefined>;

/** Profiles are keyed by API origin and organization, so http://x and https://x differ. */
export function profileId(apiUrl: string, org: string): string {
  return `${normalizeOrigin(apiUrl)}|${org}`;
}

function normalize(raw: Partial<Config> | undefined): Config {
  return { defaultProfiles: raw?.defaultProfiles ?? {}, profiles: raw?.profiles ?? {} };
}

export function configFilePath(env: Env = process.env): string {
  return join(configDir(env), 'config.json');
}

export function readConfig(env: Env = process.env): Config {
  return normalize(readJsonFile<Partial<Config>>(configFilePath(env)));
}

export async function updateConfig(
  fn: (config: Config) => Config,
  env: Env = process.env,
): Promise<Config> {
  return updateJsonFile<Config>(configFilePath(env), 0o600, (current) => fn(normalize(current)));
}

/**
 * Moves an unparseable `config.json` aside so a fresh login can start from an empty config.
 * Returns the new path, or null when the file is fine or absent.
 */
export async function quarantineCorruptConfig(env: Env = process.env): Promise<string | null> {
  const path = configFilePath(env);
  return withLock(
    'config.json',
    async () => {
      try {
        readJsonFile(path);
        return null;
      } catch (err) {
        if (!(err instanceof CorruptFileError)) throw err;
        const moved = `${path}.corrupt-${Math.floor(Date.now() / 1000)}`;
        renameSync(path, moved);
        return moved;
      }
    },
    { dir: configDir(env) },
  );
}
