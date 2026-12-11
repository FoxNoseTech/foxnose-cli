import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CliError } from '../output/errors.js';

export interface LoopbackOptions {
  state: string;
  issuer: string;
  timeoutMs: number;
  /** Where the browser goes once the sign-in is stored; without it, a local page says so. */
  signedInUrl?: string;
}

export type LoginOutcome = 'signed-in' | 'failed';

export interface Loopback {
  redirectUri: string;
  /** Settles once: the code, or a CliError. */
  result: Promise<{ code: string }>;
  /**
   * Answers the browser that delivered the code, once the login knows how it ended: a
   * redirect to `signedInUrl` (or a local page) when signed in, a local page when not. Only
   * the first call counts; `close` answers "failed" if nothing did.
   */
  finish(outcome: LoginOutcome): void;
  close(): Promise<void>;
}

const FLUSH_WAIT_MS = 2000;
const SIGNED_IN = 'Signed in to FoxNose CLI. You can return to your terminal and close this tab.';
const FAILED = 'Sign-in failed. Your terminal says why. You can close this tab.';

const HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'content-type': 'text/html; charset=utf-8',
  connection: 'close',
};

const RAW_HEADERS = Object.entries(HEADERS)
  .map(([name, value]) => `${name}: ${value}\r\n`)
  .join('');

/** Parses a raw query, rejecting malformed percent escapes that URLSearchParams would accept. */
function parseQuery(raw: string): [string, string][] | null {
  if (raw === '') return [];
  const pairs: [string, string][] = [];
  for (const part of raw.split('&')) {
    if (part === '') continue;
    const eq = part.indexOf('=');
    const name = eq === -1 ? part : part.slice(0, eq);
    const value = eq === -1 ? '' : part.slice(eq + 1);
    try {
      pairs.push([
        decodeURIComponent(name.replace(/\+/g, ' ')),
        decodeURIComponent(value.replace(/\+/g, ' ')),
      ]);
    } catch {
      return null;
    }
  }
  return pairs;
}

function page(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, HEADERS);
  res.end(`<!doctype html><meta charset="utf-8"><title>FoxNose</title><p>${text}</p>`);
}

function sameSecret(a: string, b: string): boolean {
  const hash = (v: string) => createHash('sha256').update(v).digest();
  return timingSafeEqual(hash(a), hash(b));
}

function safeCode(value: string): string {
  return /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : 'invalid_response';
}

/**
 * A one-shot listener on 127.0.0.1 for the authorization server's redirect. Anything but a
 * `GET /callback` carrying the right `state` is answered and ignored. Once `state` matches,
 * the response is final: it either completes the login or ends it, and nothing is exchanged
 * unless `iss` equals the issuer.
 */
export async function startLoopback(opts: LoopbackOptions): Promise<Loopback> {
  let settle!: (outcome: { code: string } | CliError) => void;
  let settled = false;
  const result = new Promise<{ code: string }>((resolve, reject) => {
    settle = (outcome) => {
      if (settled) return;
      settled = true;
      if (outcome instanceof CliError) reject(outcome);
      else resolve(outcome);
    };
  });
  // A rejection before anyone awaits the result must not crash the process.
  result.catch(() => {});

  // The browser's request that delivered the code, answered once the login has ended.
  let held: ServerResponse | undefined;
  let finished = false;
  // Settles once the held response has gone out (or its connection is gone).
  let flushed: Promise<void> = Promise.resolve();
  const finish = (outcome: LoginOutcome): void => {
    if (finished || !held) return;
    finished = true;
    const res = held;
    flushed = new Promise<void>((resolve) => {
      res.once('finish', resolve);
      res.once('close', resolve);
    });
    if (outcome === 'signed-in' && opts.signedInUrl) {
      // the URL carries nothing of the sign-in; no-referrer keeps the callback URL from it
      res.writeHead(302, { ...HEADERS, location: opts.signedInUrl });
      res.end();
    } else {
      page(res, 200, outcome === 'signed-in' ? SIGNED_IN : FAILED);
    }
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (settled) return page(res, 404, 'Not found');
    const target = req.url ?? '';
    const host = req.headers.host;
    if (req.method !== 'GET' || !target.startsWith('/') || target.startsWith('//')) {
      return page(res, 404, 'Not found');
    }
    const qIndex = target.indexOf('?');
    const path = qIndex === -1 ? target : target.slice(0, qIndex);
    if (path !== '/callback' || host !== `127.0.0.1:${port}`) return page(res, 404, 'Not found');

    const pairs = parseQuery(qIndex === -1 ? '' : target.slice(qIndex + 1));
    if (pairs === null) return page(res, 400, 'Bad request');
    const query = { getAll: (name: string) => pairs.filter(([k]) => k === name).map(([, v]) => v) };
    const states = query.getAll('state');
    const [state] = states;
    if (states.length !== 1 || state === undefined || !sameSecret(state, opts.state)) {
      return page(res, 400, 'Bad request');
    }

    const issuers = query.getAll('iss');
    const codes = query.getAll('code');
    const errors = query.getAll('error');
    if (issuers.length !== 1 || issuers[0] !== opts.issuer) {
      page(res, 400, 'Sign-in failed. You can close this tab.');
      return settle(
        new CliError(issuers.length === 1 ? 'Issuer mismatch' : 'Sign-in response was not valid', {
          exitCode: 1,
          code: issuers.length === 1 ? 'issuer_mismatch' : 'invalid_response',
        }),
      );
    }
    const oneOf =
      (codes.length === 1 && errors.length === 0) || (errors.length === 1 && codes.length === 0);
    if (!oneOf || (codes[0] ?? errors[0] ?? '') === '') {
      page(res, 400, 'Sign-in failed. You can close this tab.');
      return settle(
        new CliError('Sign-in response was not valid', { exitCode: 1, code: 'invalid_response' }),
      );
    }
    if (errors.length === 1) {
      page(res, 200, 'Sign-in was not completed. You can close this tab.');
      const error = errors[0] as string;
      return settle(
        error === 'access_denied'
          ? new CliError('Sign-in was denied', { exitCode: 1, code: 'access_denied' })
          : new CliError(`Sign-in failed (${safeCode(error)})`, {
              exitCode: 1,
              code: safeCode(error),
            }),
      );
    }
    // The sign-in timeout covers the wait for the browser; from here the login has its own.
    clearTimeout(timer);
    held = res;
    settle({ code: codes[0] as string });
  });
  server.on('clientError', (_err, socket) => {
    // A malformed request line: answer it and keep listening.
    if (socket.writable) {
      socket.end(`HTTP/1.1 400 Bad Request\r\n${RAW_HEADERS}content-length: 0\r\n\r\n`);
    } else socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = (server.address() as AddressInfo).port;

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    finish('failed');
    const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
    // Let the held response reach the browser before any connection is dropped; a browser that
    // stopped reading gets a bounded wait.
    let giveUp: NodeJS.Timeout | undefined;
    await Promise.race([
      flushed,
      new Promise<void>((resolve) => {
        giveUp = setTimeout(resolve, FLUSH_WAIT_MS);
        giveUp.unref();
      }),
    ]);
    clearTimeout(giveUp);
    server.closeAllConnections();
    await stopped;
  };
  const timer = setTimeout(() => {
    settle(new CliError('Sign-in timed out', { exitCode: 1, code: 'timeout' }));
    void close();
  }, opts.timeoutMs);
  timer.unref();

  return { redirectUri: `http://127.0.0.1:${port}/callback`, result, finish, close };
}
