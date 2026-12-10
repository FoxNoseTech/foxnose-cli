import type { Command } from 'commander';
import { resolveContext } from '../config/context.js';
import { readConfig, updateConfig, type Config } from '../config/store.js';
import type { Io } from '../io.js';
import { CliError } from '../output/errors.js';
import { wantsJson, writeResult } from '../output/render.js';
import { fingerprint, type StoredTokens } from '../sdk/types.js';
import type { OAuthClient } from '../sdk/oauthClient.js';
import { refreshLockName } from '../sdk/tokenSession.js';
import type { CommandRegistrar } from './index.js';
import { declareMeta } from './meta.js';
import {
  lockRunner,
  oauthClient,
  openCredentialStore,
  warnTo,
  withGuardedFetch,
  withoutProfile,
  type SessionCommandDeps,
} from './shared.js';

export interface LogoutFlags {
  all?: boolean;
  force?: boolean;
  json?: boolean;
  apiUrl?: string;
  org?: string;
}

/** Revokes a profile's grant at core, then removes the tokens and the profile. */
export async function runLogout(
  flags: LogoutFlags,
  io: Io,
  deps: SessionCommandDeps = {},
): Promise<void> {
  const json = wantsJson({ json: flags.json }, io.env);
  const warn = warnTo(io);
  const ctx = resolveContext({ apiUrl: flags.apiUrl, org: flags.org }, io.env, {
    cwd: deps.cwd,
    warn,
  });
  const config = readConfig(io.env);
  const own = ctx.profile && (!ctx.org || ctx.profile.org === ctx.org);
  if (!flags.all && !own && ctx.org) warn(`No sign-in for org ${ctx.org}`);
  const ids = flags.all
    ? Object.entries(config.profiles)
        .filter(([, profile]) => profile.apiUrl === ctx.apiUrl)
        .map(([id]) => id)
    : ctx.profileId && own
      ? [ctx.profileId]
      : [];

  const store = openCredentialStore(io, deps);
  const lock = lockRunner(io, deps);
  const done: string[] = [];

  await withGuardedFetch(ctx.apiUrl, deps, async (fetchImpl) => {
    const oauth = oauthClient(ctx.apiUrl, fetchImpl);
    for (const id of ids) {
      await lock(refreshLockName(id), async (held) => {
        let tokens: StoredTokens | null = null;
        let readable = true;
        try {
          tokens = await store.get(id);
        } catch (err) {
          if (!flags.force) throw err;
          readable = false;
          warn(
            'The stored sign-in could not be read, so it was not revoked and may stay valid until it expires; revoke it in the dashboard.',
          );
        }
        if (tokens) {
          if (tokens.refreshing) {
            // The refresh outcome is unknown, so the pair that is live is not known either.
            const retired = [
              await bestEffort(oauth, tokens.refreshToken),
              await bestEffort(oauth, tokens.accessToken),
            ];
            if (!retired.includes(true)) {
              warn(
                'The sign-in could not be revoked and may stay valid until it expires or you revoke it in the dashboard.',
              );
            }
          } else {
            try {
              await oauth.revoke(tokens.refreshToken);
            } catch (err) {
              if (!flags.force) {
                const cause = err instanceof CliError ? err.message : 'the request failed';
                throw new CliError(
                  `Could not revoke the sign-in (${cause}). It was kept; try again, or use --force to remove it locally.`,
                  { exitCode: 1, code: 'revoke_failed' },
                );
              }
              warn(
                'The sign-in could not be revoked and stays valid until it expires or you revoke it in the dashboard.',
              );
            }
          }
        }
        if (readable) {
          // Remove only the entry that was revoked: one stored since is someone else's.
          let removed: boolean;
          try {
            removed =
              held.stillHeld() && (await store.compareAndSet(id, fingerprint(tokens), null));
          } catch (err) {
            if (!flags.force) throw err;
            warn(
              'The stored sign-in could not be removed from the OS keychain; remove it by hand.',
            );
            removed = true;
          }
          if (!removed) {
            throw new CliError('The sign-in changed while logging out; run foxnose logout again', {
              exitCode: 1,
              code: 'lock_lost',
            });
          }
        } else {
          try {
            await store.delete(id);
          } catch {
            warn(
              'The stored sign-in could not be removed from the OS keychain; remove it by hand.',
            );
          }
        }
        await updateConfig((cfg: Config) => withoutProfile(cfg, id), io.env);
      });
      done.push(id);
    }
  });

  writeResult(
    { logged_out: done.map((id) => id.slice(id.lastIndexOf('|') + 1)) },
    { json, stdout: io.stdout },
  );
}

async function bestEffort(oauth: OAuthClient, token: string): Promise<boolean> {
  try {
    await oauth.revoke(token);
    return true;
  } catch {
    return false; // the local copy is removed regardless
  }
}

export function logoutCommand(deps: SessionCommandDeps = {}): CommandRegistrar {
  return (program: Command, io: Io) => {
    declareMeta(program.command('logout'), {
      writes: true,
      destructive: true,
      notes: 'Revokes the sign-in and removes it from this machine.',
    })
      .description('revoke the sign-in and remove it from this machine')
      .option('--all', 'sign out of every organization on this API origin')
      .option('--force', 'remove the local sign-in even if it could not be revoked')
      .option('--api-url <url>', 'API origin')
      .option('--org <key>', 'organization to sign out of')
      .action(async (flags: LogoutFlags, cmd: Command) => {
        await runLogout({ ...flags, json: cmd.optsWithGlobals().json === true }, io, deps);
      });
  };
}
