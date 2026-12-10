import { ManagementClient } from '@foxnose/sdk';
import { cliErrors, resolveAuth } from '../auth/credentials.js';
import type { Io } from '../io.js';
import type { ObservedResponse, RecordedRequest } from '../net/fetchGuard.js';
import { EXIT, usageError } from '../output/errors.js';
import { wantsJson, writeResult } from '../output/render.js';
import { collect } from '../sdk/paginate.js';
import { withAuthRetry } from '../sdk/tokenSession.js';
import { confirmDestructive, readBody } from '../util/input.js';
import {
  openCredentialStore,
  resolveCommandContext,
  withGuardedFetch,
  type SessionCommandDeps,
} from './shared.js';
import { findVerb, type Ctx, type ResourceSpec } from './table.js';

export const DEFAULT_LIMIT = 1000;

/** The flags the generic runner reads; a verb's own flags travel in the same object. */
export interface ResourceFlags {
  org?: string;
  project?: string;
  env?: string;
  apiUrl?: string;
  data?: string;
  limit?: string | number;
  yes?: boolean;
  dryRun?: boolean;
  json?: boolean;
  [flag: string]: unknown;
}

function parseLimit(value: string | number | undefined): number {
  if (value === undefined) return DEFAULT_LIMIT;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < 1) throw usageError('--limit must be a positive whole number');
  return n;
}

/** The context a scope needs, or a usage error that names the flag that sets the missing part. */
function scoped(spec: ResourceSpec, base: ReturnType<typeof resolveCommandContext>): Ctx {
  const missing = (what: string, flag: string, envVar: string) =>
    usageError(`No ${what}. Pass --${flag}, set ${envVar}, or run foxnose link.`);
  if (spec.scope === 'env') {
    if (!base.env) throw missing('environment', 'env', 'FOXNOSE_ENV');
    return { apiUrl: base.apiUrl, org: base.org ?? '', project: base.project ?? '', env: base.env };
  }
  if (!base.org) throw missing('organization', 'org', 'FOXNOSE_ORG');
  if (spec.scope === 'project' && !base.project)
    throw missing('project', 'project', 'FOXNOSE_PROJECT');
  return { apiUrl: base.apiUrl, org: base.org, project: base.project ?? '', env: '' };
}

export const DRY_RUN_NOTE =
  'Nothing was sent. Keys shown as dry-run-<n> would be assigned by the server.';

export interface ClientTarget {
  apiUrl: string;
  profileId?: string;
  /** Workspace routes (organizations, projects) ignore it; the client still requires one. */
  environmentKey: string;
  dryRun: boolean;
}

/**
 * Runs `fn` with the fetch guard installed, the credentials resolved and a management client.
 * `retry` wraps each use of the client so a 401 refreshes the token once. In dry-run mode
 * `recorded` holds the writes that were not sent.
 */
export async function withManagementClient<T>(
  io: Io,
  deps: SessionCommandDeps,
  target: ClientTarget,
  fn: (
    client: ManagementClient,
    recorded: RecordedRequest[],
    retry: <R>(run: () => Promise<R>) => Promise<R>,
    responses: ObservedResponse[],
  ) => Promise<T>,
): Promise<T> {
  const store = openCredentialStore(io, deps);
  // The management SDK uses the global fetch, so the guard is always installed here: an
  // injected fetch would leave its requests unchecked, dry runs unrecorded and statuses unseen.
  return withGuardedFetch(
    target.apiUrl,
    { ...deps, fetchImpl: undefined },
    async (fetchImpl, recorded, responses) => {
      const resolved = await resolveAuth(
        { apiUrl: target.apiUrl, profileId: target.profileId },
        { env: io.env, store, fetchImpl, lockOptions: deps.lockOptions },
      );
      const client = new ManagementClient({
        baseUrl: target.apiUrl,
        environmentKey: target.environmentKey,
        auth: resolved.auth,
      });
      try {
        return await fn(client, recorded, (run) => withAuthRetry(resolved.session, run), responses);
      } finally {
        client.close();
      }
    },
    { dryRun: target.dryRun },
  );
}

/** Runs one verb of a resource: context, confirmation, auth, the call, then the output. */
export async function runResource(
  spec: ResourceSpec,
  verbName: string,
  positional: string[],
  flags: ResourceFlags,
  io: Io,
  deps: SessionCommandDeps = {},
): Promise<number> {
  const found = findVerb(spec, verbName);
  if (!found) throw usageError(`${spec.name} has no command ${verbName}`);
  const { name, verb } = found;
  const json = wantsJson(flags, io.env);
  const dryRun = flags.dryRun === true;
  if (dryRun && !verb.writes) {
    throw usageError(`--dry-run applies to commands that write; ${spec.name} ${name} only reads`);
  }
  const limit = name === 'list' ? parseLimit(flags.limit) : DEFAULT_LIMIT;

  const expected = spec.args.length + (verb.keys?.length ?? 0);
  if (positional.length !== expected) {
    throw usageError(
      `${spec.name} ${name} takes ${expected} argument${expected === 1 ? '' : 's'}: ${[
        ...spec.args,
        ...(verb.keys ?? []),
      ]
        .map((a) => `<${a}>`)
        .join(' ')}`,
    );
  }

  const base = resolveCommandContext(
    { org: flags.org, project: flags.project, env: flags.env, apiUrl: flags.apiUrl },
    io,
    deps,
  );
  const ctx = scoped(spec, base);

  let body: unknown;
  if (verb.body) {
    if (flags.data === undefined) {
      throw usageError(`${spec.name} ${name} needs --data: JSON or YAML, @file, or @- for stdin`);
    }
    body = await readBody(flags.data, { readStdin: io.stdin.readAll, cwd: deps.cwd });
  }

  if (verb.destructive) {
    await confirmDestructive(
      io,
      `${spec.name} ${name} ${positional[positional.length - 1] ?? ''}`.trim(),
      flags.yes === true,
    );
  }

  await withManagementClient(
    io,
    deps,
    {
      apiUrl: ctx.apiUrl,
      profileId: base.profileId,
      environmentKey: spec.scope === 'env' ? ctx.env : '_',
      dryRun,
    },
    async (client, recorded, retry, responses) => {
      const sent = responses.length;
      const result = await retry(async () => {
        const answer = await verb.run(client, ctx, positional, body, flags);
        return name === 'list'
          ? collect(client, answer as unknown[], limit, {
              apiOrigin: ctx.apiUrl,
              errors: cliErrors,
            })
          : answer;
      });
      if (dryRun) {
        writeResult(
          { dry_run: true, requests: recorded, note: DRY_RUN_NOTE },
          { json, stdout: io.stdout },
        );
        return;
      }
      output(
        markPending(result, responses.slice(sent)),
        name === 'list',
        verb.oneTimeSecret === true,
        spec,
        json,
        io,
      );
    },
  );
  return EXIT.ok;
}

/**
 * A delete the API answered with 202 Accepted is queued, not done: the resource can still be read
 * for a while. The status decides, so a route that turns asynchronous is reported as it answers.
 */
export function markPending(result: unknown, responses: ObservedResponse[]): unknown {
  if (result === null || typeof result !== 'object' || !('deleted' in result)) return result;
  const deletes = responses.filter((r) => r.method === 'DELETE');
  return deletes[deletes.length - 1]?.status === 202 ? { ...result, pending: true } : result;
}

function output(
  result: unknown,
  isList: boolean,
  secret: boolean,
  spec: ResourceSpec,
  json: boolean,
  io: Io,
): void {
  if (isList) {
    const { results, truncated } = result as { results: unknown[]; truncated: boolean };
    if (json) {
      writeResult({ results, truncated }, { json, stdout: io.stdout });
      return;
    }
    writeResult(results, { json, columns: spec.columns, stdout: io.stdout });
    if (truncated) {
      io.stderr.write('The list was cut at --limit; pass a larger --limit to see more.\n');
    }
    return;
  }
  const value = result === undefined ? { ok: true } : result;
  writeResult(value, { json, columns: spec.columns, stdout: io.stdout, redact: !secret });
  if (secret && !json) io.stdout.write('Shown once; store it now.\n');
}
