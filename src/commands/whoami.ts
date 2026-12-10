import type { Command } from 'commander';
import { resolveAuth } from '../auth/credentials.js';
import { resolveContext } from '../config/context.js';
import type { Io } from '../io.js';
import { CliError } from '../output/errors.js';
import { wantsJson, writeResult } from '../output/render.js';
import type { OAuthClient } from '../sdk/oauthClient.js';
import type { TokenSession } from '../sdk/tokenSession.js';
import type { CommandRegistrar } from './index.js';
import {
  oauthClient,
  openCredentialStore,
  warnTo,
  withGuardedFetch,
  type SessionCommandDeps,
} from './shared.js';

export interface WhoamiFlags {
  json?: boolean;
  apiUrl?: string;
  org?: string;
}

interface Named {
  key: string;
  name?: string;
  project_key?: string;
  project_name?: string;
  deleted?: boolean;
}

export interface GrantInfo {
  user: { email: string };
  organization: { key: string; name: string };
  level?: unknown;
  scope?: unknown;
  projects?: Named[];
  environments?: Named[];
  expires_at?: unknown;
  client_id?: unknown;
}

function label(item: Named): string {
  const name = item.name && item.name !== item.key ? `${item.name} (${item.key})` : item.key;
  return item.deleted ? `${name} (deleted)` : name;
}

/** Reads `/oauth/me` with the session's token, refreshing and retrying once on a 401. */
export async function fetchGrant(oauth: OAuthClient, session: TokenSession): Promise<GrantInfo> {
  const used = await session.getAccessToken();
  try {
    return (await oauth.me(used)) as GrantInfo;
  } catch (err) {
    if (!(err instanceof CliError) || err.status !== 401) throw err;
    return (await oauth.me(await session.forceRefresh(used))) as GrantInfo;
  }
}

/** The JSON form keeps the structure; the human form flattens it to readable lines. */
function describeGrant(info: GrantInfo, json: boolean) {
  const projects = info.projects ?? [];
  const environments = info.environments ?? [];
  if (json) {
    return {
      user: info.user.email,
      organization: info.organization,
      level: info.level,
      scope: info.scope,
      projects,
      environments,
      expires_at: info.expires_at,
    };
  }
  return {
    user: info.user.email,
    organization: `${info.organization.name} (${info.organization.key})`,
    level: info.level,
    scope: info.scope,
    projects: projects.map(label).join(', ') || '(all)',
    environments: environments.map(label).join(', ') || '(all)',
    expires_at: info.expires_at,
  };
}

export async function runWhoami(
  flags: WhoamiFlags,
  io: Io,
  deps: SessionCommandDeps = {},
): Promise<void> {
  const json = wantsJson({ json: flags.json }, io.env);
  const resolved0 = resolveContext({ apiUrl: flags.apiUrl, org: flags.org }, io.env, {
    cwd: deps.cwd,
    warn: warnTo(io),
  });
  // Never act on a profile of another organization than the one asked for.
  const ctx =
    resolved0.profile && resolved0.org && resolved0.profile.org !== resolved0.org
      ? { ...resolved0, profileId: undefined, profile: undefined }
      : resolved0;
  const store = openCredentialStore(io, deps);

  await withGuardedFetch(ctx.apiUrl, deps, async (fetchImpl) => {
    const resolved = await resolveAuth(ctx, {
      env: io.env,
      store,
      fetchImpl,
      lockOptions: deps.lockOptions,
    });
    if (resolved.kind === 'key') {
      writeResult(
        { auth: 'management_key', environment: ctx.env ?? null },
        { json, stdout: io.stdout },
      );
      return;
    }
    const oauth = oauthClient(ctx.apiUrl, fetchImpl);
    const info =
      resolved.kind === 'token'
        ? ((await oauth.me(io.env.FOXNOSE_TOKEN as string)) as GrantInfo)
        : await fetchGrant(oauth, resolved.session as TokenSession);
    writeResult(describeGrant(info, json), { json, stdout: io.stdout });
  });
}

export function whoamiCommand(deps: SessionCommandDeps = {}): CommandRegistrar {
  return (program: Command, io: Io) => {
    program
      .command('whoami')
      .description('show the current sign-in')
      .option('--api-url <url>', 'API origin')
      .option('--org <key>', 'organization')
      .action(async (flags: WhoamiFlags, cmd: Command) => {
        await runWhoami({ ...flags, json: cmd.optsWithGlobals().json === true }, io, deps);
      });
  };
}
