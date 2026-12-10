import { Command, CommanderError } from 'commander';
import pkg from '../package.json' with { type: 'json' };
import { registrars, type CommandRegistrar } from './commands/index.js';
import { processIo, type Io } from './io.js';
import { EXIT, toCliError, usageError } from './output/errors.js';
import { redactText } from './output/redact.js';
import { wantsJson, writeError } from './output/render.js';

export interface MainOptions {
  /** Replaces the built-in command set; used by tests. */
  commands?: CommandRegistrar[];
}

/** The `--json` flag may be unparsed when a parse error occurs, so look at argv directly. */
function jsonRequested(argv: string[], env: Io['env']): boolean {
  const end = argv.indexOf('--');
  const flags = end === -1 ? argv : argv.slice(0, end);
  return wantsJson({ json: flags.includes('--json') }, env);
}

function reportError(err: unknown, argv: string[], io: Io): number {
  const cliError = toCliError(err);
  writeError(cliError, {
    json: jsonRequested(argv, io.env),
    stderrIsTTY: io.stderr.isTTY,
    stderr: io.stderr,
  });
  if (io.env.FOXNOSE_DEBUG === '1' && err instanceof Error && err.stack) {
    io.stderr.write(`${redactText(err.stack, { base64: true })}\n`);
  }
  return cliError.exitCode;
}

export function buildProgram(io: Io, options: MainOptions = {}): Command {
  const program = new Command();
  program
    .name('foxnose')
    .description('FoxNose command-line interface')
    .option('--json', 'print one JSON document instead of a table')
    // `--version` is handled in main(), not registered here: a registered program option would
    // swallow the `--version <key>` flag that some commands take after their name.
    .addHelpText('after', '\n  --version  print the version')
    .exitOverride()
    .configureOutput({
      writeOut: (str) => io.stdout.write(str),
      writeErr: (str) => io.stderr.write(str),
      // Parser errors are reported once, through writeError, as usage errors.
      outputError: () => {},
    });
  for (const register of options.commands ?? registrars) register(program, io);
  return program;
}

/** Runs the CLI and returns the exit code. It never calls process.exit. */
export async function main(
  argv: string[],
  io: Io = processIo(),
  options: MainOptions = {},
): Promise<number> {
  try {
    if (argv.find((arg) => arg !== '--json') === '--version') {
      io.stdout.write(`${pkg.version}\n`);
      return EXIT.ok;
    }
    await buildProgram(io, options).parseAsync(argv, { from: 'user' });
    return EXIT.ok;
  } catch (err) {
    if (err instanceof CommanderError) {
      if (err.exitCode === 0) return EXIT.ok;
      // Help was printed because no command was given; the help text is the whole answer.
      if (err.code === 'commander.help') return EXIT.usage;
      return reportError(usageError(err.message.replace(/^error: /, '')), argv, io);
    }
    return reportError(err, argv, io);
  }
}
