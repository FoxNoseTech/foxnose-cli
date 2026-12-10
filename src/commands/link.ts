import { lstatSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Command } from 'commander';
import { resolveAuth } from '../auth/credentials.js';
import { resolveContext } from '../config/context.js';
import type { Io } from '../io.js';
import { CliError, usageError } from '../output/errors.js';
import { wantsJson, writeResult } from '../output/render.js';
import { fetchGrant } from './whoami.js';
import type { CommandRegistrar } from './index.js';
import { declareMeta } from './meta.js';
import {
  oauthClient,
  openCredentialStore,
  warnTo,
  withGuardedFetch,
  type SessionCommandDeps,
} from './shared.js';

export interface LinkFlags {
  org?: string;
  project?: string;
  env?: string;
  json?: boolean;
}

/** Warns when a sign-in limited to some environments does not list `env`. Never fails. */
async function warnIfOutsideGrant(
  env: string,
  io: Io,
  deps: SessionCommandDeps,
  cwd: string,
): Promise<void> {
  try {
    const warn = warnTo(io);
    const ctx = resolveContext({}, io.env, { cwd, warn: () => {} });
    if (ctx.profile?.scope !== 'environments') return;
    const store = openCredentialStore(io, deps);
    await withGuardedFetch(ctx.apiUrl, deps, async (fetchImpl) => {
      const resolved = await resolveAuth(ctx, { env: io.env, store, fetchImpl });
      if (resolved.kind !== 'oauth' || !resolved.session) return;
      const grant = await fetchGrant(oauthClient(ctx.apiUrl, fetchImpl), resolved.session);
      if (!(grant.environments ?? []).some((e) => e.key === env)) {
        warn(`Your sign-in does not list environment ${env}; commands for it will be refused.`);
      }
    });
  } catch {
    /* the link is written regardless */
  }
}

/** A checkout can ship `.foxnose` or its config as a symlink to a file the CLI owns. */
function refuseSymlink(path: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) {
      throw new CliError(`${path} is a symbolic link; remove it and run foxnose link again`, {
        exitCode: 1,
        code: 'unsafe_path',
      });
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

export async function runLink(flags: LinkFlags, io: Io, deps: SessionCommandDeps = {}) {
  const link: Record<string, string> = {};
  for (const key of ['org', 'project', 'env'] as const) {
    const value = flags[key];
    if (value !== undefined && value !== '') link[key] = value;
  }
  if (Object.keys(link).length === 0) {
    throw usageError('Nothing to link. Pass --org, --project or --env.');
  }
  const cwd = deps.cwd ?? process.cwd();
  const dir = join(cwd, '.foxnose');
  refuseSymlink(dir);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'config.json');
  refuseSymlink(path);
  // Write beside the target and rename, so nothing the path points at is ever written through.
  const temp = join(dir, `.config.json.${process.pid}.tmp`);
  try {
    writeFileSync(temp, `${JSON.stringify(link, null, 2)}\n`, { flag: 'wx' });
    renameSync(temp, path);
  } catch (err) {
    try {
      unlinkSync(temp);
    } catch {
      /* nothing was written */
    }
    throw err;
  }
  if (link.env) await warnIfOutsideGrant(link.env, io, deps, cwd);
  writeResult(
    { path, ...link },
    { json: wantsJson({ json: flags.json }, io.env), stdout: io.stdout },
  );
}

export function linkCommand(deps: SessionCommandDeps = {}): CommandRegistrar {
  return (program: Command, io: Io) => {
    declareMeta(program.command('link'), {
      writes: true,
      destructive: false,
      notes: 'Writes .foxnose/config.json in the current directory.',
    })
      .description('write .foxnose/config.json for this directory')
      .option('--org <key>', 'organization key')
      .option('--project <key>', 'project key')
      .option('--env <key>', 'environment key')
      .action(async (flags: LinkFlags, cmd: Command) => {
        await runLink({ ...flags, json: cmd.optsWithGlobals().json === true }, io, deps);
      });
  };
}
