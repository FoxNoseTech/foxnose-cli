import type { Command } from 'commander';
import pkg from '../../package.json' with { type: 'json' };
import type { Io } from '../io.js';
import { writeResult } from '../output/render.js';
import type { CommandRegistrar } from './index.js';
import { declareMeta } from './meta.js';
import { metaOf } from './meta.js';
import { resourceSpecs } from './resources.js';
import { findVerb } from './table.js';

const EXIT_CODES = [
  'success',
  'API or operational error',
  'usage error',
  'not authenticated or token expired',
  'permission denied',
  'not found',
  'conflict',
  'rate, plan or spend limit',
  'reserved',
].map((meaning, code) => ({ code, meaning }));

/** Flags the program takes that commander does not register. */
const GLOBAL_OPTIONS = [
  { flags: '--json', description: 'print one JSON document instead of a table', default: null },
  { flags: '--version', description: 'print the version', default: null },
];

/** Examples of the commands that are not resources. */
const EXAMPLES: Record<string, string[]> = {
  login: ['foxnose login --json', 'foxnose login --no-browser'],
  whoami: ['foxnose whoami --json'],
  link: ['foxnose link --project my-project --env my-env'],
  logout: ['foxnose logout'],
  api: ['foxnose api GET /v1/my-env/locales/'],
  export: ['foxnose export --env my-env -o schema.yaml'],
  'skill install': ['foxnose skill install --target claude', 'foxnose skill install --print'],
  describe: ['foxnose describe --json'],
};

function leaves(command: Command, prefix: string[] = []): { path: string[]; cmd: Command }[] {
  return command.commands.flatMap((cmd) =>
    cmd.commands.length > 0
      ? leaves(cmd, [...prefix, cmd.name()])
      : [{ path: [...prefix, cmd.name()], cmd }],
  );
}

/** Built from the commander tree and the resource table, so it cannot drift from them. */
export function describeProgram(program: Command) {
  const commands = leaves(program).map(({ path, cmd }) => {
    const name = path.join(' ');
    const resource = resourceSpecs.find((s) => s.name === path[0] && path.length === 2);
    const verb = resource ? findVerb(resource, path[1] as string)?.verb : undefined;
    const meta = verb
      ? { writes: verb.writes, destructive: verb.destructive === true }
      : metaOf(cmd);
    if (!meta) throw new Error(`The command ${name} does not declare what it writes`);
    const examples = resource
      ? resource.examples.filter((e) => e.startsWith(`foxnose ${name}`))
      : (EXAMPLES[name] ?? []);
    return {
      name,
      summary: cmd.description(),
      output: name === 'login' ? 'ndjson' : 'json',
      arguments: cmd.registeredArguments.map((a) => ({ name: a.name(), required: a.required })),
      options: cmd.options.map((o) => ({
        flags: o.flags,
        description: o.description,
        default: o.defaultValue ?? null,
      })),
      aliases: cmd.aliases(),
      examples,
      writes: meta.writes,
      destructive: meta.destructive,
      ...(meta.notes ? { notes: meta.notes } : {}),
    };
  });
  return {
    version: pkg.version,
    exit_codes: EXIT_CODES,
    global_options: GLOBAL_OPTIONS,
    commands,
  };
}

export function describeCommand(): CommandRegistrar {
  return (program: Command, io: Io) => {
    declareMeta(program.command('describe'), { writes: false, destructive: false })
      .description('print every command, its arguments and options, and the exit codes, as JSON')
      .action(() => {
        // The document is for programs: it is JSON whether or not --json was given.
        writeResult(describeProgram(program), { json: true, stdout: io.stdout });
      });
  };
}
