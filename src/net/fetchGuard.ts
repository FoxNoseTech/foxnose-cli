import { CliError } from '../output/errors.js';

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: unknown;
}

export interface FetchGuard {
  recorded: RecordedRequest[];
  /** For the OAuth client only: origin-checked, never recorded, never short-circuited. */
  internalFetch: typeof fetch;
  uninstall(): void;
}

let installed = false;

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function requestMethod(input: Parameters<typeof fetch>[0], init?: RequestInit): string {
  const method =
    init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET');
  return method.toUpperCase();
}

function headerRecord(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): Record<string, string> {
  const merged = new Headers(
    typeof input === 'object' && 'headers' in input ? input.headers : undefined,
  );
  new Headers(init?.headers).forEach((value, name) => merged.set(name, value));
  const out: Record<string, string> = {};
  merged.forEach((value, name) => {
    if (name.toLowerCase() !== 'authorization') out[name.toLowerCase()] = value;
  });
  return out;
}

function parseBody(body: unknown, contentType: string | undefined): unknown {
  if (body === undefined || body === null) return undefined;
  let text: string;
  if (typeof body === 'string') text = body;
  else if (body instanceof URLSearchParams) text = body.toString();
  else if (body instanceof Uint8Array) text = new TextDecoder().decode(body);
  else return '[unrecorded body]';
  if (contentType?.includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(text));
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Wraps `globalThis.fetch` once per process. Every request must target the API origin, and no
 * redirect is followed, so a credential can never travel to another host. In dry-run mode,
 * everything except GET and HEAD is recorded and answered locally.
 */
export function installFetchGuard(opts: { apiOrigin: string; dryRun: boolean }): FetchGuard {
  if (installed) throw new Error('The fetch guard is already installed');
  installed = true;
  const original = globalThis.fetch;
  const recorded: RecordedRequest[] = [];
  let counter = 0;

  const checked = (input: Parameters<typeof fetch>[0], init?: RequestInit): RequestInit => {
    let origin: string;
    try {
      origin = new URL(requestUrl(input)).origin;
    } catch {
      throw new CliError('Refusing a request to an invalid URL', {
        exitCode: 1,
        code: 'unsafe_url',
      });
    }
    if (origin !== opts.apiOrigin) {
      throw new CliError(`Refusing a request to ${origin}: it is not the API origin`, {
        exitCode: 1,
        code: 'unsafe_url',
      });
    }
    return { ...init, redirect: 'error' };
  };

  const internalFetch: typeof fetch = async (input, init) => original(input, checked(input, init));

  const guarded: typeof fetch = async (input, init) => {
    const safeInit = checked(input, init);
    const method = requestMethod(input, init);
    if (!opts.dryRun || method === 'GET' || method === 'HEAD') {
      return original(input, safeInit);
    }
    const headers = headerRecord(input, init);
    recorded.push({
      method,
      url: requestUrl(input),
      headers,
      body: parseBody(init?.body, headers['content-type']),
    });
    counter += 1;
    if (method === 'DELETE') return new Response(null, { status: 204 });
    return new Response(JSON.stringify({ key: `dry-run-${counter}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  globalThis.fetch = guarded;
  return {
    recorded,
    internalFetch,
    uninstall() {
      if (globalThis.fetch === guarded) globalThis.fetch = original;
      installed = false;
    },
  };
}
