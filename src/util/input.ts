import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { Io } from '../io.js';
import { CliError, EXIT, usageError } from '../output/errors.js';

export interface BodyOptions {
  /** Reads all of standard input, for `@-`. */
  readStdin?: () => Promise<string>;
  cwd?: string;
}

/**
 * The request body of a `--data` flag: `@file`, `@-` (standard input) or inline text, read as
 * JSON or else YAML. The text of a body can hold secrets, so no error quotes it.
 */
export async function readBody(
  data: string,
  opts: BodyOptions = {},
): Promise<Record<string, unknown>> {
  let text: string;
  if (data === '@-') {
    if (!opts.readStdin) throw usageError('--data @- needs standard input');
    text = await opts.readStdin();
  } else if (data.startsWith('@')) {
    try {
      text = readFileSync(resolve(opts.cwd ?? process.cwd(), data.slice(1)), 'utf8');
    } catch {
      throw usageError(`Could not read the file ${data.slice(1)} given to --data`);
    }
  } else {
    text = data;
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    try {
      value = parseYaml(text);
    } catch {
      throw usageError('The --data value is neither valid JSON nor valid YAML');
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw usageError('The --data value must be a JSON or YAML object');
  }
  return value as Record<string, unknown>;
}

/** False when there is no prompt: stdin is not a terminal, `CI` is set, or `--yes` was given. */
export function isInteractive(io: Io, yes: boolean): boolean {
  return io.stdin.isTTY && !yes && !io.env.CI;
}

/** Asks a yes/no question on an interactive terminal; anything but y or yes is a no. */
export async function confirm(io: Io, question: string): Promise<boolean> {
  if (!io.stdin.readLine) {
    throw new CliError('Cannot ask for confirmation here; pass --yes', {
      exitCode: EXIT.usage,
      code: 'usage',
    });
  }
  const answer = await io.stdin.readLine(`${question} [y/N] `);
  return /^y(es)?$/i.test(answer.trim());
}

/**
 * The rule for a destructive command: with `--yes` it goes ahead; on a terminal it asks;
 * anywhere it cannot ask (stdin is not a terminal, or `CI` is set) it is a usage error.
 * `what` names the command, for example "locales delete de".
 */
export async function confirmDestructive(io: Io, what: string, yes: boolean): Promise<void> {
  if (isInteractive(io, yes)) {
    if (!(await confirm(io, `${what}?`))) {
      throw new CliError('Cancelled', { exitCode: EXIT.error, code: 'cancelled' });
    }
  } else if (!yes) {
    throw usageError(`${what} is destructive and cannot ask for confirmation here; pass --yes`);
  }
}
