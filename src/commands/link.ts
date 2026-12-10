import { lstatSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Command } from 'commander';
import { resolveAuth } from '../auth/credentials.js';
import { resolveContext } from '../config/context.js';
import type { Io } from '../io.js';
import { CliError, EXIT, usageError } from '../output/errors.js';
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

/** A sign-in that lists the environments it can use: one for some environments or projects. */
function listsEnvironments(scope: unknown): boolean {
  return scope === 'environments' || scope === 'projects';
}

/** Warns when a sign-in limited to some environments or projects does not list `env`. Never fails. */
async function warnIfOutsideGrant(
  env: string,
  io: Io,
  deps: SessionCommandDeps,
  cwd: string,
): Promise<void> {
  try {
    const warn = warnTo(io);
    const ctx = resolveContext({}, io.env, { cwd, warn: () => {} });
    if (!listsEnvironments(ctx.profile?.scope)) return;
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

const NOTHING_TO_LINK = 'Nothing to link. Pass --org, --project or --env.';

/**
 * The link for `foxnose link` without flags: the one environment the sign-in can use. A sign-in
 * that can use several lists them in the error, to pick one with --env.
 */
async function pickFromSignIn(
  io: Io,
  deps: SessionCommandDeps,
  cwd: string,
): Promise<Record<string, string>> {
  const ctx = resolveContext({}, io.env, { cwd, warn: () => {} });
  if (!ctx.profile) throw usageError(NOTHING_TO_LINK);
  const store = openCredentialStore(io, deps);
  return withGuardedFetch(ctx.apiUrl, deps, async (fetchImpl) => {
    const resolved = await resolveAuth(ctx, { env: io.env, store, fetchImpl });
    if (resolved.kind !== 'oauth' || !resolved.session) throw usageError(NOTHING_TO_LINK);
    const grant = await fetchGrant(oauthClient(ctx.apiUrl, fetchImpl), resolved.session);
    if (!listsEnvironments(grant.scope)) {
      throw usageError(
        'Your sign-in covers the whole organization. Pass --env; foxnose envs list --project <key> lists the environments.',
      );
    }
    const usable = (grant.environments ?? []).filter((e) => !e.deleted);
    if (usable.length === 1) {
      const env = usable[0]!;
      return {
        org: grant.organization.key,
        ...(env.project_key ? { project: env.project_key } : {}),
        env: env.key,
      };
    }
    if (usable.length === 0) {
      throw usageError('Your sign-in lists no environment you can use. Pass --env.');
    }
    const choices = usable
      .map((e) => (e.project_key ? `${e.key} (project ${e.project_key})` : e.key))
      .join(', ');
    throw new CliError(
      `Your sign-in can use ${usable.length} environments: ${choices}. Pick one with foxnose link --env <key>.`,
      { exitCode: EXIT.usage, code: 'environment_choice' },
    );
  });
}

export async function runLink(flags: LinkFlags, io: Io, deps: SessionCommandDeps = {}) {
  const cwd = deps.cwd ?? process.cwd();
  let link: Record<string, string> = {};
  for (const key of ['org', 'project', 'env'] as const) {
    const value = flags[key];
    if (value !== undefined && value !== '') link[key] = value;
  }
  const picked = Object.keys(link).length === 0;
  if (picked) link = await pickFromSignIn(io, deps, cwd);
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
  if (link.env && !picked) await warnIfOutsideGrant(link.env, io, deps, cwd);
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
      .description(
        'write .foxnose/config.json for this directory; without flags, link the one environment your sign-in can use',
      )
      .option('--org <key>', 'organization key')
      .option('--project <key>', 'project key')
      .option('--env <key>', 'environment key')
      .action(async (flags: LinkFlags, cmd: Command) => {
        await runLink({ ...flags, json: cmd.optsWithGlobals().json === true }, io, deps);
      });
  };
}
