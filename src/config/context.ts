import { findLinkFile } from './files.js';
import { DEFAULT_API_ORIGIN, normalizeOrigin } from './paths.js';
import { profileId, readConfig, type Config, type Profile } from './store.js';
import { usageError } from '../output/errors.js';

export interface ContextFlags {
  org?: string;
  project?: string;
  env?: string;
  apiUrl?: string;
}

export interface Context {
  apiUrl: string;
  profileId?: string;
  profile?: Profile;
  org?: string;
  project?: string;
  env?: string;
}

export interface ResolveOptions {
  cwd?: string;
  warn?: (msg: string) => void;
  config?: Config;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
}

/**
 * Org, project and env: flags, then FOXNOSE_* variables, then the nearest link file, then the
 * profile's defaults. The API origin never comes from the link file.
 */
export function resolveContext(
  flags: ContextFlags,
  env: Record<string, string | undefined>,
  opts: ResolveOptions = {},
): Context {
  const config = opts.config ?? readConfig(env);
  const link = findLinkFile(opts.cwd ?? process.cwd(), opts.warn);

  const explicit = nonEmpty(flags.apiUrl) ?? nonEmpty(env.FOXNOSE_API_URL);
  let apiUrl: string;
  if (explicit) {
    apiUrl = normalizeOrigin(explicit);
  } else {
    // Without an explicit origin, use the default origin's profile, or the only one there is.
    const origins = Object.keys(config.defaultProfiles);
    apiUrl =
      !(DEFAULT_API_ORIGIN in config.defaultProfiles) && origins.length === 1
        ? (origins[0] as string)
        : DEFAULT_API_ORIGIN;
  }

  const wantedOrg = nonEmpty(flags.org) ?? nonEmpty(env.FOXNOSE_ORG) ?? link?.org;
  // An organization that was asked for never falls back to the default profile: a typo must
  // not act on another organization's sign-in.
  let id: string | undefined;
  if (wantedOrg) {
    const wanted = profileId(apiUrl, wantedOrg);
    id = config.profiles[wanted] ? wanted : undefined;
  } else {
    id = config.defaultProfiles[apiUrl];
  }
  const profile = id ? config.profiles[id] : undefined;

  const org = wantedOrg ?? profile?.org;
  // Defaults belong to the profile's own organization.
  const own = profile && profile.org === org ? profile : undefined;
  return {
    apiUrl,
    profileId: profile ? id : undefined,
    profile,
    org,
    project:
      nonEmpty(flags.project) ??
      nonEmpty(env.FOXNOSE_PROJECT) ??
      link?.project ??
      own?.defaultProject,
    env: nonEmpty(flags.env) ?? nonEmpty(env.FOXNOSE_ENV) ?? link?.env ?? own?.defaultEnv,
  };
}

export function requireEnv(ctx: Pick<Context, 'env'>): string {
  if (!ctx.env) {
    throw usageError('No environment. Pass --env, set FOXNOSE_ENV, or run foxnose link.');
  }
  return ctx.env;
}
