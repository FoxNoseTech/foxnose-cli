import type { OutStream } from '../io.js';
import type { CliError } from './errors.js';
import { redactText, redactValue } from './redact.js';

export function wantsJson(
  flags: { json?: boolean },
  env: Record<string, string | undefined>,
): boolean {
  return flags.json === true || env.FOXNOSE_OUTPUT === 'json';
}

const defaultStdout: OutStream = {
  write: (chunk) => void process.stdout.write(chunk),
  isTTY: Boolean(process.stdout.isTTY),
};
const defaultStderr: OutStream = {
  write: (chunk) => void process.stderr.write(chunk),
  isTTY: Boolean(process.stderr.isTTY),
};

function cell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function renderTable(rows: Record<string, unknown>[], columns: string[]): string {
  const cols = columns.length > 0 ? columns : Object.keys(rows[0] ?? {});
  const grid = [cols.map((c) => c.toUpperCase()), ...rows.map((r) => cols.map((c) => cell(r[c])))];
  const widths = cols.map((_, i) => Math.max(...grid.map((row) => (row[i] as string).length)));
  return grid
    .map((row) =>
      row
        .map((v, i) => (i === row.length - 1 ? v : v.padEnd(widths[i] as number)))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

function renderHuman(value: unknown, columns: string[]): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    if (value.length === 0) return '(none)';
    if (value.every((v) => typeof v === 'object' && v !== null && !Array.isArray(v))) {
      return renderTable(value as Record<string, unknown>[], columns);
    }
    return value.map(cell).join('\n');
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    const width = Math.max(0, ...entries.map(([k]) => k.length));
    return entries.map(([k, v]) => `${k.padEnd(width)}  ${cell(v)}`).join('\n');
  }
  return cell(value);
}

export interface WriteResultOptions {
  json: boolean;
  columns?: string[];
  stdout?: OutStream;
  /**
   * False prints the value as it is. Only a create command's own result may use it, because
   * the person asked for the one-time secret it returns.
   */
  redact?: boolean;
}

/** Structured redaction runs before serialisation, textual redaction after it. */
export function writeResult(value: unknown, opts: WriteResultOptions): void {
  const out = opts.stdout ?? defaultStdout;
  if (opts.redact === false) {
    out.write(`${opts.json ? JSON.stringify(value) : renderHuman(value, opts.columns ?? [])}\n`);
    return;
  }
  const redacted = redactValue(value);
  const text = opts.json
    ? JSON.stringify(redacted)
    : redactText(renderHuman(redacted, opts.columns ?? []));
  out.write(`${opts.json ? redactText(text) : text}\n`);
}

export interface WriteErrorOptions {
  json: boolean;
  stderrIsTTY: boolean;
  stderr?: OutStream;
}

/**
 * One JSON document on stderr, or one human line when stderr is interactive and JSON was not
 * asked for. The base64 rule applies here because errors carry no legitimate opaque values.
 */
export function writeError(err: CliError, opts: WriteErrorOptions): void {
  const out = opts.stderr ?? defaultStderr;
  const message = redactText(err.message, { base64: true });
  if (!opts.json && opts.stderrIsTTY) {
    out.write(`Error (${err.code}): ${message.replace(/\s*\n\s*/g, ' ')}\n`);
    return;
  }
  const doc = {
    error: {
      code: err.code,
      message: err.message,
      status: err.status ?? null,
      details: err.details === undefined ? null : redactValue(err.details),
    },
  };
  out.write(`${redactText(JSON.stringify(doc), { base64: true })}\n`);
}
