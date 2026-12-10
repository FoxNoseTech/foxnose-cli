import {
  FilesQuotaExceededError,
  FoxnoseAPIError,
  FoxnoseAuthError,
  FoxnoseTransportError,
  PlanExhaustedError,
  PlanLimitExceededError,
  RateLimitExceededError,
  SpendCapExceededError,
} from '@foxnose/sdk';

export const EXIT = {
  ok: 0,
  error: 1,
  usage: 2,
  notAuthenticated: 3,
  permission: 4,
  notFound: 5,
  conflict: 6,
  limit: 7,
  planExitCode: 8,
} as const;

export interface CliErrorOptions {
  exitCode?: number;
  code?: string;
  status?: number;
  details?: unknown;
}

export class CliError extends Error {
  readonly exitCode: number;
  readonly code: string;
  readonly status?: number;
  readonly details?: unknown;

  constructor(message: string, opts: CliErrorOptions = {}) {
    super(message);
    this.name = 'CliError';
    this.exitCode = opts.exitCode ?? EXIT.error;
    this.code = opts.code ?? 'api_error';
    this.status = opts.status;
    this.details = opts.details;
  }
}

export function usageError(message: string): CliError {
  return new CliError(message, { exitCode: EXIT.usage, code: 'usage' });
}

const LIMIT_CLASSES = [
  SpendCapExceededError,
  PlanExhaustedError,
  PlanLimitExceededError,
  RateLimitExceededError,
  FilesQuotaExceededError,
];

function exitForStatus(status: number): number {
  switch (status) {
    case 401:
      return EXIT.notAuthenticated;
    case 403:
      return EXIT.permission;
    case 404:
      return EXIT.notFound;
    case 409:
    case 412:
      return EXIT.conflict;
    case 402:
    case 429:
      return EXIT.limit;
    default:
      return EXIT.error;
  }
}

/** The SDK appends "(status=N, error_code=X)" to its messages; the document carries both fields. */
function cleanMessage(message: string): string {
  return message.replace(/ \(status=\d+(?:, error_code=[^)]*)?\)$/, '');
}

/**
 * Builds a CliError from fixed fields only (status, error code, message, detail), never from
 * a request, a response body, headers or the environment.
 */
export function toCliError(err: unknown): CliError {
  if (err instanceof CliError) return err;
  if (err instanceof FoxnoseAPIError) {
    const limited = LIMIT_CLASSES.some((cls) => err instanceof cls);
    return new CliError(cleanMessage(err.message), {
      exitCode: limited ? EXIT.limit : exitForStatus(err.statusCode),
      code: err.errorCode ?? 'api_error',
      status: err.statusCode,
      details: err.detail,
    });
  }
  if (err instanceof FoxnoseTransportError) {
    return new CliError(err.message, { exitCode: EXIT.error, code: 'network' });
  }
  if (err instanceof FoxnoseAuthError) {
    return new CliError(err.message, {
      exitCode: EXIT.notAuthenticated,
      code: 'not_authenticated',
    });
  }
  if (err instanceof Error) return new CliError(err.message);
  return new CliError(typeof err === 'string' ? err : 'Unexpected error');
}
