import type { Command } from 'commander';
import type { ManagementClient } from '@foxnose/sdk';
import type { Io } from '../io.js';
import type { CommandRegistrar } from './index.js';
import { runResource } from './runner.js';
import type { SessionCommandDeps } from './shared.js';

/** What a resource needs to be addressed: nothing, an organization, a project or an environment. */
export type Scope = 'none' | 'org' | 'project' | 'env';

/**
 * The resolved context a verb runs with. Only the parts its scope needs are filled in: the
 * runner has already refused the command when one was missing, so the others are empty.
 */
export interface Ctx {
  apiUrl: string;
  org: string;
  project: string;
  env: string;
}

export interface VerbSpec {
  /** `keys` is every positional argument: the resource's `args`, then this verb's own `keys`. */
  run: (
    c: ManagementClient,
    ctx: Ctx,
    keys: string[],
    body?: unknown,
    flags?: Record<string, unknown>,
  ) => Promise<unknown>;
  writes: boolean;
  destructive?: boolean;
  aliases?: string[];
  /** Commander flag declarations, for example `--version <key>`. */
  extraFlags?: string[];
  /** Positional arguments after the resource's `args`, for example `['key']`. */
  keys?: string[];
  /** The verb takes a request body from `--data`. */
  body?: boolean;
  /** The result carries a one-time secret that is printed as returned, with a notice. */
  oneTimeSecret?: boolean;
}

export interface ResourceSpec {
  name: string;
  scope: Scope;
  args: string[];
  verbs: Record<string, VerbSpec>;
  columns: string[];
  examples: string[];
}

export const PENDING_HELP =
  '\nWhen the API accepts the deletion and finishes it later (202), the result has "pending": true and the resource can still be read until it is gone.';

const PHRASES: Record<string, string> = {
  list: 'list',
  get: 'show',
  create: 'create',
  add: 'add',
  update: 'update',
  delete: 'delete',
  remove: 'remove',
  publish: 'publish the draft version of',
  upsert: 'create or update by external id',
};

/** The verb of a spec by its name or one of its aliases. */
export function findVerb(
  spec: ResourceSpec,
  name: string,
): { name: string; verb: VerbSpec } | undefined {
  const direct = spec.verbs[name];
  if (direct) return { name, verb: direct };
  for (const [canonical, verb] of Object.entries(spec.verbs)) {
    if (verb.aliases?.includes(name)) return { name: canonical, verb };
  }
  return undefined;
}

/** Registers each resource as a command with one subcommand per verb. */
export function resourceCommands(
  specs: ResourceSpec[],
  deps: SessionCommandDeps = {},
): CommandRegistrar {
  return (program: Command, io: Io) => {
    for (const spec of specs) {
      const resource = program
        .command(spec.name)
        .description(`manage ${spec.name} (${Object.keys(spec.verbs).join(', ')})`);
      if (spec.examples.length > 0) {
        resource.addHelpText(
          'after',
          `\nExamples:\n${spec.examples.map((e) => `  ${e}`).join('\n')}`,
        );
      }
      for (const [name, verb] of Object.entries(spec.verbs)) {
        const sub = resource.command(name).description(`${PHRASES[name] ?? name} ${spec.name}`);
        for (const alias of verb.aliases ?? []) sub.alias(alias);
        for (const arg of [...spec.args, ...(verb.keys ?? [])]) sub.argument(`<${arg}>`);
        sub
          .option('--org <key>', 'organization')
          .option('--project <key>', 'project')
          .option('--env <key>', 'environment')
          .option('--api-url <url>', 'API origin');
        if (verb.body)
          sub.option('--data <data>', 'request body: JSON or YAML, @file, or @- for stdin');
        if (name === 'list') sub.option('--limit <n>', 'most items to return', '1000');
        if (verb.destructive) {
          sub.option('--yes', 'do not ask for confirmation');
          sub.addHelpText('after', PENDING_HELP);
        }
        if (verb.writes) sub.option('--dry-run', 'show the requests without sending them');
        for (const flag of verb.extraFlags ?? []) {
          const [decl, ...description] = flag.split('  ');
          sub.option(decl as string, description.join('  ') || undefined);
        }
        sub.action(async (...args: unknown[]) => {
          const cmd = args[args.length - 1] as Command;
          const flags = { ...cmd.opts(), json: cmd.optsWithGlobals().json === true };
          await runResource(spec, name, cmd.args, flags, io, deps);
        });
      }
    }
  };
}
