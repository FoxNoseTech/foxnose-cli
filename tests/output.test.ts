import { describe, expect, it } from 'vitest';
import {
  FilesQuotaExceededError,
  FoxnoseAPIError,
  FoxnoseTransportError,
  PlanExhaustedError,
  PlanLimitExceededError,
  RateLimitExceededError,
  SpendCapExceededError,
} from '@foxnose/sdk';
import { CliError, toCliError } from '../src/output/errors.js';
import { redactText, redactValue } from '../src/output/redact.js';
import { writeError, writeResult, wantsJson } from '../src/output/render.js';
import { main } from '../src/main.js';
import { testIo } from './helpers.js';

const api = (statusCode: number, errorCode?: string) =>
  new FoxnoseAPIError({ message: 'boom', statusCode, errorCode });

const FXM = 'fxm_' + 'A'.repeat(43);
const PEM = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkq\n-----END PRIVATE KEY-----';
const B64 = 'dGhpcyBpcyBhIHNlY3JldCBrZXkgdGhhdCBpcyBsb25n'; // 44 chars
const opts = { statusCode: 402, message: 'x' };

describe('toCliError', () => {
  it.each([
    [401, 3],
    [403, 4],
    [404, 5],
    [409, 6],
    [412, 6],
    [402, 7],
    [429, 7],
    [400, 1],
    [422, 1],
    [500, 1],
    [503, 1],
  ])('maps status %i to exit %i', (status, exit) => {
    const e = toCliError(api(status));
    expect(e.exitCode).toBe(exit);
    expect(e.status).toBe(status);
  });

  it('maps every limit class to exit 7', () => {
    const errs = [
      new SpendCapExceededError({ ...opts, errorCode: 'spend_cap_reached' }),
      new PlanExhaustedError({ ...opts, errorCode: 'plan_exhausted' }),
      new FilesQuotaExceededError({ ...opts, errorCode: 'files_quota_exceeded' }),
      new PlanLimitExceededError({
        message: 'x',
        statusCode: 403,
        errorCode: 'plan_limit_exceeded',
      }),
      new RateLimitExceededError({ message: 'x', statusCode: 429, errorCode: 'rate_limited' }),
    ];
    for (const err of errs) expect(toCliError(err).exitCode).toBe(7);
  });

  it('passes core error_code through and defaults to api_error', () => {
    expect(toCliError(api(404, 'not_found')).code).toBe('not_found');
    expect(toCliError(api(500)).code).toBe('api_error');
  });

  it('copies detail and strips the status suffix from the message', () => {
    const err = new FoxnoseAPIError({
      message: 'Nope',
      statusCode: 409,
      errorCode: 'dup',
      detail: { field: 'key' },
    });
    const e = toCliError(err);
    expect(e.message).toBe('Nope');
    expect(e.details).toEqual({ field: 'key' });
  });

  it('does not carry request or response objects', () => {
    const err = new FoxnoseAPIError({
      message: 'x',
      statusCode: 500,
      responseHeaders: { authorization: `Bearer ${FXM}` },
      responseBody: { access_token: FXM },
    });
    expect(JSON.stringify(toCliError(err))).not.toContain(FXM);
  });

  it('maps transport errors to exit 1 network', () => {
    const e = toCliError(new FoxnoseTransportError('socket hang up'));
    expect(e.exitCode).toBe(1);
    expect(e.code).toBe('network');
  });

  it('returns a CliError unchanged and wraps unknown values', () => {
    const own = new CliError('bad', { exitCode: 2, code: 'usage' });
    expect(toCliError(own)).toBe(own);
    const e = toCliError('plain string');
    expect(e.exitCode).toBe(1);
    expect(e.code).toBe('api_error');
  });
});

describe('writeError', () => {
  it('prints the exact one-line JSON document', () => {
    const io = testIo();
    const err = new CliError('Gone', {
      exitCode: 5,
      code: 'not_found',
      status: 404,
      details: { a: 1 },
    });
    writeError(err, { json: false, stderrIsTTY: false, stderr: io.stderr });
    expect(io.err()).toBe(
      '{"error":{"code":"not_found","message":"Gone","status":404,"details":{"a":1}}}\n',
    );
  });

  it('prints a human line on a TTY and JSON when asked', () => {
    const tty = testIo();
    const err = new CliError('Gone', { exitCode: 5, code: 'not_found' });
    writeError(err, { json: false, stderrIsTTY: true, stderr: tty.stderr });
    expect(tty.err()).toBe('Error (not_found): Gone\n');
    const json = testIo();
    writeError(err, { json: true, stderrIsTTY: true, stderr: json.stderr });
    expect(JSON.parse(json.err()).error.code).toBe('not_found');
  });

  it('honours FOXNOSE_OUTPUT=json', () => {
    expect(wantsJson({}, { FOXNOSE_OUTPUT: 'json' })).toBe(true);
    expect(wantsJson({ json: true }, {})).toBe(true);
    expect(wantsJson({}, {})).toBe(false);
  });

  it.each(['json', 'human'])('prints no secrets (%s)', (mode) => {
    const io = testIo();
    const err = new CliError(`failed with ${FXM} and ${PEM} and key ${B64}`, {
      exitCode: 1,
      details: { access_token: 'plain', note: `Bearer ${FXM}`, pem: PEM, key: B64 },
    });
    writeError(err, { json: mode === 'json', stderrIsTTY: mode === 'human', stderr: io.stderr });
    const out = io.err();
    expect(out).not.toContain(FXM);
    expect(out).not.toContain('MIIEvQIBADANBgkq');
    expect(out).not.toContain(B64);
    expect(out).not.toContain('plain');
  });
});

describe('writeResult', () => {
  it('prints one JSON document, redacted', () => {
    const io = testIo();
    writeResult({ ok: 1, token: 'x', note: FXM }, { json: true, stdout: io.stdout });
    const out = io.out();
    expect(out.endsWith('\n')).toBe(true);
    expect(JSON.parse(out)).toEqual({ ok: 1, token: '[REDACTED]', note: '[REDACTED]' });
  });

  it('does not apply the base64 rule to results', () => {
    const io = testIo();
    writeResult({ digest: B64 }, { json: true, stdout: io.stdout });
    expect(JSON.parse(io.out()).digest).toBe(B64);
  });

  it('renders a table with the given columns', () => {
    const io = testIo();
    writeResult(
      [
        { key: 'a', name: 'Alpha' },
        { key: 'bb', name: 'B' },
      ],
      { json: false, columns: ['key', 'name'], stdout: io.stdout },
    );
    const lines = io.out().trimEnd().split('\n');
    expect(lines[0]).toMatch(/^KEY\s+NAME$/);
    expect(lines[1]).toMatch(/^a\s+Alpha$/);
    expect(lines[2]).toMatch(/^bb\s+B$/);
  });
});

describe('redaction', () => {
  it('masks sensitive keys recursively, case-insensitively', () => {
    const v = redactValue({
      Authorization: 'Bearer abc',
      nested: [{ Refresh_Token: 'r', password: 'p', client_secret: 's' }],
      code: 'locale-code',
      name: 'kept',
    }) as Record<string, unknown>;
    expect(v.Authorization).toBe('[REDACTED]');
    expect(v.code).toBe('locale-code');
    expect(v.name).toBe('kept');
    expect(JSON.stringify(v)).not.toMatch(/"r"|"p"|"s"/);
  });

  it('masks token prefixes, bearer values and PEM blocks in text', () => {
    for (const t of ['fxm_a1', 'fxmr_a1', 'fxmc_a1', 'fxmq_a1', 'fxk_a1']) {
      expect(redactText(`x ${t} y`)).toBe('x [REDACTED] y');
    }
    expect(redactText('Authorization: Bearer abc.def')).toBe('Authorization: [REDACTED]');
    expect(redactText(`a ${PEM} b`)).toBe('a [REDACTED] b');
  });

  it('applies the base64 rule only on request and never inside a URL query', () => {
    expect(redactText(`k ${B64}`)).toContain(B64);
    expect(redactText(`k ${B64}`, { base64: true })).toBe('k [REDACTED]');
    const url = `https://x.test/cb?code_challenge=${B64}&state=s`;
    expect(redactText(url, { base64: true })).toBe(url);
  });

  it('survives cycles', () => {
    const a: Record<string, unknown> = { n: 1 };
    a.self = a;
    expect(() => redactValue(a)).not.toThrow();
  });
});

describe('crash handler', () => {
  const boom = (message: string) => ({
    commands: [
      (program: import('commander').Command) => {
        program.command('boom').action(() => {
          throw new Error(message);
        });
      },
    ],
  });

  it('prints a redacted message and no stack trace by default', async () => {
    const io = testIo();
    const code = await main(['boom'], io, boom(`crashed with ${FXM}`));
    expect(code).toBe(1);
    const out = io.err();
    expect(out).not.toContain(FXM);
    expect(out).not.toMatch(/\n\s+at /);
    expect(JSON.parse(out).error.message).toContain('crashed with');
  });

  it('prints a redacted stack with FOXNOSE_DEBUG=1', async () => {
    const io = testIo({ env: { FOXNOSE_DEBUG: '1' } });
    await main(['boom'], io, boom(`crashed with ${FXM}`));
    const out = io.err();
    expect(out).toMatch(/\n\s+at /);
    expect(out).not.toContain(FXM);
  });
});
