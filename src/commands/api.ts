import type { Command } from 'commander';
import type { Io } from '../io.js';
import { EXIT, CliError, usageError } from '../output/errors.js';
import { wantsJson, writeResult } from '../output/render.js';
import { confirmDestructive, readBody } from '../util/input.js';
import type { CommandRegistrar } from './index.js';
import { declareMeta } from './meta.js';
import { DRY_RUN_NOTE, withManagementClient } from './runner.js';
import { resolveCommandContext, type SessionCommandDeps } from './shared.js';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

function unsafe(reason: string): CliError {
  return new CliError(`Refusing the path: ${reason}`, { exitCode: EXIT.usage, code: 'unsafe_url' });
}

/**
 * The path must stay a plain path on the API origin: a single leading slash, no authority,
 * query, fragment, backslash, control character or space, and no segment that climbs out
 * once it is decoded. Anything else could send the bearer token somewhere else.
 */
export function assertSafePath(path: string): void {
  if (!path.startsWith('/') || path.startsWith('//')) {
    throw unsafe('it must start with a single /');
  }
  const control = [...path].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);
  if (control || /[\\#@? ]/.test(path)) {
    throw unsafe('it holds a backslash, #, @, ?, space or control character (use --query)');
  }
  for (const segment of path.split('/').slice(1)) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw unsafe('it holds a malformed escape');
    }
    if (decoded === '.' || decoded === '..' || /[/\\]/.test(decoded)) {
      throw unsafe('a segment is a dot segment or holds a slash');
    }
  }
}

function parseQuery(pairs: string[]): Record<string, string> {
  const params: Record<string, string> = {};
  for (const pair of pairs) {
    const at = pair.indexOf('=');
    if (at < 1) throw usageError('--query takes key=value');
    params[pair.slice(0, at)] = pair.slice(at + 1);
  }
  return params;
}

interface ApiFlags {
  data?: string;
  query: string[];
  dryRun?: boolean;
  yes?: boolean;
  org?: string;
  apiUrl?: string;
  json?: boolean;
}

export async function runApi(
  methodArg: string,
  path: string,
  flags: ApiFlags,
  io: Io,
  deps: SessionCommandDeps = {},
): Promise<void> {
  const method = methodArg.toUpperCase();
  if (!METHODS.includes(method))
    throw usageError(`The method must be one of ${METHODS.join(', ')}`);
  assertSafePath(path);
  const dryRun = flags.dryRun === true;
  if (dryRun && method === 'GET') {
    throw usageError('--dry-run applies to requests that write; GET only reads');
  }
  const params = parseQuery(flags.query);
  const body =
    flags.data === undefined
      ? undefined
      : await readBody(flags.data, { readStdin: io.stdin.readAll, cwd: deps.cwd });
  if (method === 'DELETE') {
    await confirmDestructive(io, `api DELETE ${path}`, flags.yes === true);
  }
  const json = wantsJson(flags, io.env);
  const ctx = resolveCommandContext({ org: flags.org, apiUrl: flags.apiUrl }, io, deps);
  // The URL is built the way the transport builds it: it must still be on the API origin.
  if (new URL(path, ctx.apiUrl).origin !== new URL(ctx.apiUrl).origin) {
    throw unsafe('it leaves the API origin');
  }

  await withManagementClient(
    io,
    deps,
    { apiUrl: ctx.apiUrl, profileId: ctx.profileId, environmentKey: '_', dryRun },
    async (client, recorded, retry, responses) => {
      const sent = responses.length;
      const answer = await retry(() =>
        client.request(method, path, {
          params: Object.keys(params).length > 0 ? params : undefined,
          jsonBody: body,
        }),
      );
      if (dryRun) {
        writeResult(
          { dry_run: true, requests: recorded, note: DRY_RUN_NOTE },
          { json, stdout: io.stdout },
        );
        return;
      }
      // Structured and textual redaction apply: a secret in an answer is masked here.
      // An empty answer says nothing by itself: the status does (202 means queued, not done).
      const status = responses.slice(sent).at(-1)?.status;
      writeResult(
        answer ??
          (status === undefined
            ? { ok: true }
            : { ok: true, status, ...(status === 202 ? { pending: true } : {}) }),
        { json, stdout: io.stdout },
      );
    },
  );
}

export function apiCommand(deps: SessionCommandDeps = {}): CommandRegistrar {
  return (program: Command, io: Io) => {
    declareMeta(program.command('api'), {
      writes: true,
      destructive: true,
      notes:
        'Depends on METHOD: GET only reads, DELETE is destructive and needs --yes without a terminal.',
    })
      .description('send a request to the management API')
      .argument('<method>', METHODS.join(', '))
      .argument('<path>', 'a path on the API origin, for example /v1/<env>/locales/')
      .option('--data <data>', 'request body: JSON or YAML, @file, or @- for stdin')
      .option(
        '--query <k=v>',
        'a query parameter; repeat for more',
        (v, all: string[]) => [...all, v],
        [],
      )
      .option('--yes', 'do not ask for confirmation of a DELETE')
      .option('--dry-run', 'show a write without sending it')
      .option('--org <key>', 'organization')
      .option('--api-url <url>', 'API origin')
      .addHelpText(
        'after',
        '\nThe answer is printed with secrets masked. To create an API key and see its secret, use keys create or flux-keys create.\n\nExamples:\n  foxnose api GET /v1/my-env/locales/\n  foxnose api POST /v1/my-env/locales/ --data \'{"code": "de"}\' --dry-run',
      )
      .action(async (method: string, path: string, flags: ApiFlags, cmd: Command) => {
        await runApi(
          method,
          path,
          { ...flags, json: cmd.optsWithGlobals().json === true },
          io,
          deps,
        );
      });
  };
}
