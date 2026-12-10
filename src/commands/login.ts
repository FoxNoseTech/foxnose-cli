import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { hostname as osHostname } from 'node:os';
import { join } from 'node:path';
import type { Command } from 'commander';
import { startLoopback } from '../auth/loopback.js';
import { newState, pkcePair } from '../auth/pkce.js';
import type { CredentialStore, StoreKind } from '../auth/storage.js';
import { resolveContext } from '../config/context.js';
import {
  profileId,
  quarantineCorruptConfig,
  readConfig,
  type Config,
  type Profile,
} from '../config/store.js';
import { configDir } from '../config/paths.js';
import type { Io } from '../io.js';
import { CliError, usageError } from '../output/errors.js';
import { wantsJson, writeResult } from '../output/render.js';
import type { OAuthClient } from '../sdk/oauthClient.js';
import { refreshLockName } from '../sdk/tokenSession.js';
import { fingerprint, type LockHandle, type StoredTokens } from '../sdk/types.js';
import { openBrowser as defaultOpenBrowser } from '../util/openBrowser.js';
import type { CommandRegistrar } from './index.js';
import {
  lockRunner,
  oauthClient,
  openCredentialStore,
  updateConfig as realUpdateConfig,
  warnTo,
  withGuardedFetch,
  type SessionCommandDeps,
} from './shared.js';

const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const DEVICE_LABEL_MAX = 64;
const ENV_KEY = /^[A-Za-z0-9_-]{1,64}$/;

export interface LoginDeps extends SessionCommandDeps {
  openBrowser?: (url: string) => Promise<boolean>;
  timeoutMs?: number;
  hostname?: () => string;
  /** Runs after the old state is captured and before anything is written; a test seam. */
  beforeWrite?: () => Promise<void>;
  /** Writes the profile and the origin's default. Tests inject failures here. */
  updateConfig?: typeof realUpdateConfig;
}

export interface LoginFlags {
  browser?: boolean;
  json?: boolean;
  apiUrl?: string;
  env?: string;
  insecureStorage?: boolean;
}

/** A label core accepts: printable, at most 64 characters. */
export function deviceLabel(raw: string): string {
  const printable = Array.from(
    raw
      .replace(/[^\p{L}\p{M}\p{N}\p{P}\p{S} ]/gu, ' ')
      .replace(/ {2,}/g, ' ')
      .trim(),
  );
  return printable.slice(0, DEVICE_LABEL_MAX).join('').trim();
}

interface Me {
  user: { email: string };
  organization: { key: string; name: string };
  level?: unknown;
  scope?: unknown;
  projects?: unknown;
  environments?: unknown;
  expires_at?: unknown;
}

/** What one backend held before the login: a copy, nothing, or unknown (unreachable). */
type Held = StoredTokens | null | 'unknown';

interface Captured {
  /** The entry the login replaces, as a reader would have found it. */
  tokens: StoredTokens | null;
  backends: Record<StoreKind, Held>;
  credentialsFileExisted: boolean;
  profile: Profile | undefined;
  defaultProfile: string | undefined;
}

function entries(value: unknown): { key: string; project_key?: string }[] {
  return Array.isArray(value)
    ? value.filter(
        (item): item is { key: string; project_key?: string } =>
          item !== null &&
          typeof item === 'object' &&
          typeof (item as { key?: unknown }).key === 'string',
      )
    : [];
}

/** The profile's default project and environment that this login implies. */
export function loginDefaults(
  me: Me,
  envFlag: string | undefined,
  previous: Profile | undefined,
): { defaultProject?: string; defaultEnv?: string } {
  const projects = entries(me.projects);
  const environments = entries(me.environments);
  let defaultEnv: string | undefined;
  let defaultProject: string | undefined;
  if (envFlag) {
    defaultEnv = envFlag;
  } else if (me.scope === 'environments' && environments.length === 1) {
    defaultEnv = (environments[0] as { key: string }).key;
  }
  if (defaultEnv) {
    defaultProject = environments.find((e) => e.key === defaultEnv)?.project_key;
    if (!defaultProject && projects.length === 1)
      defaultProject = (projects[0] as { key: string }).key;
  } else if (me.scope === 'projects' && projects.length === 1) {
    defaultProject = (projects[0] as { key: string }).key;
  }
  // A re-login keeps the defaults it was not asked to change, while they are still reachable.
  if (previous && !defaultEnv && !defaultProject) {
    const reachable = (key: string | undefined, list: { key: string }[], scoped: boolean) =>
      key !== undefined && (!scoped || list.some((i) => i.key === key));
    if (reachable(previous.defaultEnv, environments, me.scope === 'environments')) {
      defaultEnv = previous.defaultEnv;
    }
    if (reachable(previous.defaultProject, projects, me.scope === 'projects')) {
      defaultProject = previous.defaultProject;
    }
  }
  return {
    ...(defaultProject ? { defaultProject } : {}),
    ...(defaultEnv ? { defaultEnv } : {}),
  };
}

function entriesOf(config: Config, id: string, origin: string) {
  return { profile: config.profiles[id], defaultProfile: config.defaultProfiles[origin] };
}

export async function runLogin(flags: LoginFlags, io: Io, deps: LoginDeps = {}): Promise<void> {
  const json = wantsJson({ json: flags.json }, io.env);
  const warn = warnTo(io);
  if (flags.env !== undefined && !ENV_KEY.test(flags.env)) {
    throw usageError('--env must be an environment key (letters, digits, "-" and "_")');
  }
  // A config.json that does not parse would block every command, login included.
  const moved = await quarantineCorruptConfig(io.env);
  if (moved) warn(`config.json was unreadable and was moved to ${moved}; starting afresh`);
  const ctx = resolveContext({ apiUrl: flags.apiUrl, env: flags.env }, io.env, {
    cwd: deps.cwd,
    warn,
  });
  const apiUrl = ctx.apiUrl;
  const store = openCredentialStore(io, deps, flags.insecureStorage === true);

  await withGuardedFetch(apiUrl, deps, async (fetchImpl) => {
    const oauth = oauthClient(apiUrl, fetchImpl);
    await oauth.metadata();

    const { verifier, challenge } = pkcePair();
    const state = newState();
    const loopback = await startLoopback({
      state,
      issuer: apiUrl,
      timeoutMs: deps.timeoutMs ?? LOGIN_TIMEOUT_MS,
    });
    let code: string;
    try {
      const url = new URL('/oauth/authorize', apiUrl);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('client_id', 'foxnose-cli');
      url.searchParams.set('redirect_uri', loopback.redirectUri);
      url.searchParams.set('state', state);
      url.searchParams.set('code_challenge', challenge);
      url.searchParams.set('code_challenge_method', 'S256');
      url.searchParams.set('resource', apiUrl);
      if (ctx.env && ENV_KEY.test(ctx.env)) url.searchParams.set('env', ctx.env);
      const label = deviceLabel((deps.hostname ?? osHostname)());
      if (label) url.searchParams.set('device_label', label);

      // The one place a state and a challenge are printed: the user needs them to sign in.
      if (json) io.stdout.write(`${JSON.stringify({ url: url.href })}\n`);
      else io.stderr.write(`Open this URL to sign in:\n${url.href}\n`);
      if (flags.browser !== false) {
        const opened = await (deps.openBrowser ?? ((u) => defaultOpenBrowser(u, io.env)))(url.href);
        if (!opened && !json) io.stderr.write('Could not open a browser; use the URL above.\n');
      }
      if (!json) io.stderr.write('Waiting for sign-in...\n');
      ({ code } = await loopback.result);
    } finally {
      await loopback.close();
    }

    const tokens = await oauth.exchangeCode({ code, verifier, redirectUri: loopback.redirectUri });
    const stored: StoredTokens = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      accessExpiresAt: Date.now() + tokens.expiresIn * 1000,
    };

    // From here the new grant is live: whatever fails must revoke it.
    const outcome = { revoked: false };
    let me: Me;
    try {
      me = (await oauth.me(tokens.accessToken)) as Me;
      const id = profileId(apiUrl, me.organization.key);
      await lockRunner(io, deps)(refreshLockName(id), (held) =>
        saveLogin({ id, apiUrl, me, stored, store, oauth, flags, deps, io, outcome, held }),
      );
    } catch (err) {
      if (!outcome.revoked) await revokeQuietly(oauth, stored.refreshToken, warn);
      throw err;
    }

    writeResult(
      {
        user: me.user.email,
        organization: me.organization.key,
        level: me.level,
        scope: me.scope,
        expires_at: me.expires_at,
      },
      { json, stdout: io.stdout },
    );
  });
}

async function revokeQuietly(
  oauth: OAuthClient,
  token: string,
  warn: (message: string) => void,
): Promise<boolean> {
  try {
    await oauth.revoke(token);
    return true;
  } catch {
    warn('Could not revoke the new sign-in; revoke it in the dashboard.');
    return false;
  }
}

interface SaveArgs {
  id: string;
  apiUrl: string;
  me: Me;
  stored: StoredTokens;
  store: CredentialStore;
  oauth: OAuthClient;
  flags: LoginFlags;
  deps: LoginDeps;
  io: Io;
  /** Set once the new grant's revocation has been attempted, so it is not attempted twice. */
  outcome: { revoked: boolean };
  held: LockHandle;
}

/**
 * Runs under the profile's refresh lock. Either the new sign-in is stored in full (tokens,
 * profile and default) or the previous state is back exactly and the new grant is revoked.
 */
async function saveLogin(a: SaveArgs): Promise<void> {
  const warn = warnTo(a.io);
  const commit = a.deps.updateConfig ?? realUpdateConfig;
  let old: Captured | undefined;
  let wroteTokens = false;
  try {
    const config = readConfig(a.io.env);
    old = await capture(a, config);
    await a.deps.beforeWrite?.();
    // A writer that stalled and lost the lock must not replace what another process stored.
    const lockLost = () =>
      new CliError('Another foxnose process took over; try again.', {
        exitCode: 1,
        code: 'lock_lost',
      });
    if (!a.held.stillHeld()) throw lockLost();
    if (!(await a.store.compareAndSet(a.id, fingerprint(old.tokens), a.stored))) throw lockLost();
    wroteTokens = true;
    const kind = await storedIn(a.store, a.id, a.stored);
    const profile: Profile = {
      apiUrl: a.apiUrl,
      org: a.me.organization.key,
      orgName: a.me.organization.name,
      user: a.me.user.email,
      level: String(a.me.level ?? ''),
      scope: String(a.me.scope ?? ''),
      expiresAt: String(a.me.expires_at ?? ''),
      storage: kind,
      ...loginDefaults(a.me, a.flags.env, old.profile),
    };
    await commit(
      (cfg) => ({
        defaultProfiles: { ...cfg.defaultProfiles, [a.apiUrl]: a.id },
        profiles: { ...cfg.profiles, [a.id]: profile },
      }),
      a.io.env,
    );
  } catch (err) {
    const restored = await restore(a, old, wroteTokens);
    const revoked = await revokeQuietly(a.oauth, a.stored.refreshToken, warn);
    a.outcome.revoked = true;
    const cause = err instanceof CliError ? err.message : 'the credentials could not be written';
    throw new CliError(
      `Sign-in could not be saved: ${cause}. ${
        revoked
          ? 'The new sign-in was revoked.'
          : 'The new sign-in could not be revoked; revoke it in the dashboard.'
      }${
        restored
          ? ' Your previous sign-in is unchanged.'
          : ' Your previous sign-in could not be restored; run foxnose login again.'
      }`,
      { exitCode: 1, code: 'storage_failed' },
    );
  }

  const previous = old?.tokens;
  if (previous) {
    try {
      await a.oauth.revoke(previous.refreshToken);
      // After an unknown refresh the live pair is not known, so retire both halves.
      if (previous.refreshing) await a.oauth.revoke(previous.accessToken);
    } catch {
      warn('Could not revoke your previous sign-in; it stays valid until it expires.');
    }
  }
}

/** Which backend now holds `tokens`. */
async function storedIn(
  store: CredentialStore,
  id: string,
  tokens: StoredTokens,
): Promise<StoreKind> {
  try {
    const inFile = await store.getFrom('file', id);
    return inFile?.refreshToken === tokens.refreshToken ? 'file' : 'keychain';
  } catch {
    return 'keychain';
  }
}

/** Reads every backend separately, so a rollback can put each one back exactly. */
async function capture(a: SaveArgs, config: Config): Promise<Captured> {
  const read = async (kind: StoreKind): Promise<Held> => {
    try {
      return await a.store.getFrom(kind, a.id);
    } catch {
      return 'unknown';
    }
  };
  const backends = { keychain: await read('keychain'), file: await read('file') };
  const profile = config.profiles[a.id];
  const order: StoreKind[] =
    profile?.storage === 'file' ? ['file', 'keychain'] : ['keychain', 'file'];
  const found = order
    .map((kind) => backends[kind])
    .find((v): v is StoredTokens => v !== null && v !== 'unknown');
  return {
    tokens: found ?? null,
    backends,
    credentialsFileExisted: existsSync(join(configDir(a.io.env), 'credentials.json')),
    ...entriesOf(config, a.id, a.apiUrl),
  };
}

/** Puts the captured backends and config entries back. Returns false if any step failed. */
async function restore(
  a: SaveArgs,
  old: Captured | undefined,
  wroteTokens: boolean,
): Promise<boolean> {
  if (!old) return true; // nothing was changed before the capture failed
  let ok = true;
  for (const kind of ['keychain', 'file'] as StoreKind[]) {
    const held = old.backends[kind];
    // Tokens this login never wrote may belong to someone else by now.
    if (held === 'unknown' || !wroteTokens) continue; // never readable, so never touched
    try {
      if (held) await a.store.setIn(kind, a.id, held);
      else await a.store.deleteFrom(kind, a.id);
    } catch {
      ok = false;
    }
  }
  if (wroteTokens && !old.credentialsFileExisted) {
    // Deleting the last entry leaves an empty file behind that was not there before.
    const path = join(configDir(a.io.env), 'credentials.json');
    try {
      if (existsSync(path) && Object.keys(JSON.parse(readFileSync(path, 'utf8'))).length === 0) {
        unlinkSync(path);
      }
    } catch {
      ok = false;
    }
  }
  try {
    const now = entriesOf(readConfig(a.io.env), a.id, a.apiUrl);
    const before = { profile: old.profile, defaultProfile: old.defaultProfile };
    if (JSON.stringify(now) !== JSON.stringify(before)) {
      await realUpdateConfig((cfg) => {
        const profiles = { ...cfg.profiles };
        const defaults = { ...cfg.defaultProfiles };
        if (old.profile) profiles[a.id] = old.profile;
        else delete profiles[a.id];
        if (old.defaultProfile !== undefined) defaults[a.apiUrl] = old.defaultProfile;
        else delete defaults[a.apiUrl];
        return { defaultProfiles: defaults, profiles };
      }, a.io.env);
    }
  } catch {
    ok = false;
  }
  return ok;
}

export function loginCommand(deps: LoginDeps = {}): CommandRegistrar {
  return (program: Command, io: Io) => {
    program
      .command('login')
      .description('sign in through the browser')
      .option('--no-browser', 'print the URL without opening a browser')
      .option('--api-url <url>', 'API origin to sign in to')
      .option('--env <key>', 'environment to use by default')
      .option('--insecure-storage', 'store credentials in a file instead of the OS keychain')
      .action(async (flags: LoginFlags, cmd: Command) => {
        await runLogin({ ...flags, json: cmd.optsWithGlobals().json === true }, io, deps);
      });
  };
}
