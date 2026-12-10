import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readBody } from '../src/util/input.js';
import {
  countingServer,
  errorOf,
  mgmtHarness,
  page,
  type MgmtHarness,
} from './helpers/mgmtHarness.js';

let h: MgmtHarness;
beforeEach(async () => {
  h = await mgmtHarness();
});
afterEach(() => h.teardown());

const locale = (code: string) => ({ code, name: code, is_default: false });
const collection = (key: string) => ({ key, name: key, path: key });

describe('list pagination', () => {
  it('joins pages and follows a relative next link', async () => {
    await h.seed();
    h.answer((req) => {
      if (req.path !== '/v1/dev/collections/tree/') return undefined;
      return req.query.get('page') === '2'
        ? { status: 200, body: page([collection('c'), collection('d')]) }
        : {
            status: 200,
            body: page([collection('a'), collection('b')], '/v1/dev/collections/tree/?page=2'),
          };
    });
    const { code, io } = await h.run(['collections', 'list', '--json']);
    expect(code).toBe(0);
    const out = JSON.parse(io.out());
    expect(out.results.map((r: { key: string }) => r.key)).toEqual(['a', 'b', 'c', 'd']);
    expect(out.truncated).toBe(false);
  });

  it('--limit 3 truncates and reports it', async () => {
    await h.seed();
    h.answer((req) =>
      req.path === '/v1/dev/collections/tree/'
        ? req.query.get('page') === '2'
          ? { status: 200, body: page([collection('c'), collection('d')]) }
          : {
              status: 200,
              body: page([collection('a'), collection('b')], '/v1/dev/collections/tree/?page=2'),
            }
        : undefined,
    );
    const { code, io } = await h.run(['collections', 'list', '--limit', '3', '--json']);
    expect(code).toBe(0);
    const out = JSON.parse(io.out());
    expect(out.results).toHaveLength(3);
    expect(out.truncated).toBe(true);
  });

  it('cuts an array answer at --limit', async () => {
    await h.seed();
    h.answer((req) =>
      req.path === '/v1/dev/locales/'
        ? { status: 200, body: ['en', 'de', 'fr', 'es'].map(locale) }
        : undefined,
    );
    const { code, io } = await h.run(['locales', 'list', '--limit', '2', '--json']);
    expect(code).toBe(0);
    expect(JSON.parse(io.out())).toMatchObject({ truncated: true });
    expect(JSON.parse(io.out()).results).toHaveLength(2);
  });

  it('refuses a next link on another origin: exit 1, and that host sees nothing', async () => {
    await h.seed();
    const evil = await countingServer();
    try {
      h.answer((req) =>
        req.path === '/v1/dev/collections/tree/'
          ? {
              status: 200,
              body: page([collection('a')], `${evil.origin}/v1/dev/collections/tree/?page=2`),
            }
          : undefined,
      );
      const { code, io } = await h.run(['collections', 'list', '--json']);
      expect(code).toBe(1);
      expect(errorOf(io).error.code).toBe('unsafe_url');
      expect(evil.hits()).toBe(0);
      // The bearer token really was in play, and is not in the output.
      const token = (await h.store.get(h.id))!.accessToken;
      expect(h.mgmtSeen()[0]?.authorization).toBe(`Bearer ${token}`);
      expect(io.out() + io.err()).not.toContain(token);
    } finally {
      await evil.stop();
    }
  });

  it('rejects a --limit that is not a positive whole number', async () => {
    await h.seed();
    const { code, io } = await h.run(['locales', 'list', '--limit', '0']);
    expect(code).toBe(2);
    expect(errorOf(io).error.code).toBe('usage');
    expect(h.mgmtSeen()).toHaveLength(0);
  });
});

describe('--dry-run', () => {
  it('shows a create, sends nothing, and prints no bearer token', async () => {
    await h.seed();
    const { code, io } = await h.run([
      'collections',
      'create',
      '--data',
      '{"name":"Posts","alias":"posts"}',
      '--dry-run',
      '--json',
    ]);
    expect(code).toBe(0);
    expect(h.mgmtSeen().filter((r) => r.method !== 'GET')).toEqual([]);
    const out = JSON.parse(io.out());
    expect(out.dry_run).toBe(true);
    expect(out.requests).toHaveLength(1);
    expect(out.requests[0]).toMatchObject({
      method: 'POST',
      body: { name: 'Posts', alias: 'posts' },
    });
    expect(out.requests[0].url).toBe(`${h.core.origin}/v1/dev/collections/tree/`);
    expect(out.requests[0].headers.authorization).toBeUndefined();
    expect(out.note).toContain('dry-run-<n>');
    const token = (await h.store.get(h.id))!.accessToken;
    expect(token).toMatch(/^fxm_/);
    expect(io.out() + io.err()).not.toContain(token);
  });

  it('refreshes an expired token through core, and the refresh is not in the records', async () => {
    const t = await h.seed({ expired: true });
    const { code, io } = await h.run([
      'locales',
      'create',
      '--data',
      '{"code":"de"}',
      '--dry-run',
      '--json',
    ]);
    expect(code).toBe(0);
    expect(h.core.refreshCount()).toBe(1);
    expect(h.core.grantAlive(t.grant)).toBe(true);
    const out = JSON.parse(io.out());
    expect(out.requests).toHaveLength(1);
    expect(out.requests[0].url).not.toContain('/oauth/');
  });

  it('is a usage error on a command that only reads', async () => {
    await h.seed();
    const { code, io } = await h.run(['locales', 'list', '--dry-run']);
    expect(code).toBe(2);
    expect(errorOf(io).error.code).toBe('usage');
    expect(h.mgmtSeen()).toHaveLength(0);
  });
});

describe('destructive commands', () => {
  it('without --yes and without a terminal exit 2 and send nothing', async () => {
    await h.seed();
    const { code, io } = await h.run(['locales', 'delete', 'de']);
    expect(code).toBe(2);
    expect(errorOf(io).error.message).toContain('--yes');
    expect(h.mgmtSeen()).toHaveLength(0);
  });

  it('with --yes deletes and prints what was removed', async () => {
    await h.seed();
    h.answer((req) => (req.method === 'DELETE' ? { status: 204 } : undefined));
    const { code, io } = await h.run(['locales', 'delete', 'de', '--yes', '--json']);
    expect(code).toBe(0);
    expect(JSON.parse(io.out())).toEqual({ deleted: 'de' });
    expect(h.mgmtSeen().map((r) => [r.method, r.path])).toEqual([
      ['DELETE', '/v1/dev/locales/de/'],
    ]);
  });

  it('marks a delete the API accepted but has not finished (202) as pending', async () => {
    await h.seed();
    h.answer((req) => (req.method === 'DELETE' ? { status: 202 } : undefined));
    const { code, io } = await h.run(['collections', 'delete', 'blog', '--yes', '--json']);
    expect(code).toBe(0);
    expect(JSON.parse(io.out())).toEqual({ deleted: 'blog', pending: true });
  });

  it('takes pending from the status the API answered, not from the resource', async () => {
    await h.seed();
    h.answer((req) => (req.method === 'DELETE' ? { status: 204 } : undefined));
    const done = await h.run(['collections', 'delete', 'blog', '--yes', '--json']);
    expect(JSON.parse(done.io.out())).toEqual({ deleted: 'blog' });
    h.answer((req) => (req.method === 'DELETE' ? { status: 202 } : undefined));
    const pending = await h.run(['locales', 'delete', 'de', '--yes', '--json']);
    expect(JSON.parse(pending.io.out())).toEqual({ deleted: 'de', pending: true });
  });

  it.each([
    [401, 202, { deleted: 'blog', pending: true }],
    [503, 202, { deleted: 'blog', pending: true }],
    [503, 204, { deleted: 'blog' }],
  ])('takes pending from the last DELETE: %i then %i', async (first, then, want) => {
    await h.seed();
    let calls = 0;
    h.answer((req) => {
      if (req.method !== 'DELETE') return undefined;
      calls += 1;
      return { status: calls === 1 ? first : then };
    });
    const { code, io } = await h.run(['collections', 'delete', 'blog', '--yes', '--json']);
    expect(code).toBe(0);
    expect(calls).toBe(2);
    expect(JSON.parse(io.out())).toEqual(want);
  });

  it('sees the status with an injected fetch too: management calls are always guarded', async () => {
    await h.seed();
    h.answer((req) => (req.method === 'DELETE' ? { status: 202 } : undefined));
    let injected = 0;
    const fetchImpl: typeof fetch = (input, init) => {
      injected += 1;
      return fetch(input, init);
    };
    const { code, io } = await h.run(['collections', 'delete', 'blog', '--yes', '--json'], {
      fetchImpl,
    });
    expect(code).toBe(0);
    expect(JSON.parse(io.out())).toEqual({ deleted: 'blog', pending: true });
    expect(injected).toBe(0);
  });

  it('api prints the status of an empty 204 and a body as returned', async () => {
    await h.seed();
    h.answer((req) =>
      req.method === 'DELETE' ? { status: 204 } : { status: 200, body: { key: 'de' } },
    );
    const empty = await h.run(['api', 'DELETE', '/v1/dev/locales/de/', '--yes', '--json']);
    expect(JSON.parse(empty.io.out())).toEqual({ ok: true, status: 204 });
    const body = await h.run(['api', 'GET', '/v1/dev/locales/de/', '--json']);
    expect(JSON.parse(body.io.out())).toEqual({ key: 'de' });
  });

  it('explains pending in the help of a destructive verb', async () => {
    const { io } = await h.run(['collections', 'delete', '--help']);
    expect(io.out()).toContain('"pending": true');
  });

  it('api reports the status of an empty answer, and pending on 202', async () => {
    await h.seed();
    h.answer((req) => (req.method === 'DELETE' ? { status: 202 } : undefined));
    const { code, io } = await h.run(['api', 'DELETE', '/v1/dev/locales/de/', '--yes', '--json']);
    expect(code).toBe(0);
    expect(JSON.parse(io.out())).toEqual({ ok: true, status: 202, pending: true });
  });

  it('CI never prompts, even on a terminal', async () => {
    await h.seed();
    const { code } = await h.run(['locales', 'delete', 'de'], {
      env: { CI: 'true' },
      io: { stdin: { isTTY: true, readLine: async () => 'y' } },
    });
    expect(code).toBe(2);
    expect(h.mgmtSeen()).toHaveLength(0);
  });

  it('on a terminal asks, and only y goes ahead', async () => {
    await h.seed();
    h.answer((req) => (req.method === 'DELETE' ? { status: 204 } : undefined));
    const no = await h.run(['locales', 'delete', 'de'], {
      io: { stdin: { isTTY: true, readLine: async () => 'n' } },
    });
    expect(no.code).toBe(1);
    expect(errorOf(no.io).error.code).toBe('cancelled');
    expect(h.mgmtSeen()).toHaveLength(0);

    const yes = await h.run(['locales', 'delete', 'de', '--json'], {
      io: { stdin: { isTTY: true, readLine: async () => 'y' } },
    });
    expect(yes.code).toBe(0);
    expect(h.mgmtSeen()).toHaveLength(1);
  });

  it('a dry run follows the same rule: --yes without a terminal', async () => {
    await h.seed();
    const refused = await h.run(['locales', 'delete', 'de', '--dry-run', '--json']);
    expect(refused.code).toBe(2);
    expect(h.mgmtSeen()).toHaveLength(0);
    const { code } = await h.run(['locales', 'delete', 'de', '--dry-run', '--yes', '--json']);
    expect(code).toBe(0);
    expect(h.mgmtSeen()).toHaveLength(0);
  });
});

describe('context and credentials', () => {
  it('an environment command with no environment exits 2 and names --env', async () => {
    await h.seed();
    const { code, io } = await h.run(['locales', 'create', '--data', '{"code":"de"}'], {
      env: { FOXNOSE_ENV: '' },
    });
    expect(code).toBe(2);
    expect(errorOf(io).error.message).toContain('--env');
    expect(h.core.seen).toHaveLength(0);
  });

  it('a project command with no project exits 2 and names --project', async () => {
    await h.seed();
    const { code, io } = await h.run(['envs', 'list'], { env: { FOXNOSE_PROJECT: '' } });
    expect(code).toBe(2);
    expect(errorOf(io).error.message).toContain('--project');
  });

  it('exits 3 when not signed in, and sends nothing', async () => {
    const { code, io } = await h.run(['locales', 'list']);
    expect(code).toBe(3);
    expect(errorOf(io).error.code).toBe('not_authenticated');
    expect(h.core.seen).toHaveLength(0);
  });

  it('FOXNOSE_TOKEN needs no sign-in, and is what goes out', async () => {
    h.answer((req) => (req.path === '/v1/dev/locales/' ? { status: 200, body: [] } : undefined));
    const token = 'fxm_static_token_for_the_test';
    const { code, io } = await h.run(['locales', 'list', '--json'], {
      env: { FOXNOSE_TOKEN: token },
    });
    expect(code).toBe(0);
    expect(h.mgmtSeen()[0]?.authorization).toBe(`Bearer ${token}`);
    expect(io.out() + io.err()).not.toContain(token);
  });

  it('refreshes a stale token first, and retries once after a 401', async () => {
    await h.seed();
    let calls = 0;
    h.answer((req) => {
      if (req.path !== '/v1/dev/locales/') return undefined;
      calls += 1;
      return calls === 1
        ? { status: 401, body: { detail: 'expired' } }
        : { status: 200, body: [locale('en')] };
    });
    const { code, io } = await h.run(['locales', 'list', '--json']);
    expect(code).toBe(0);
    expect(calls).toBe(2);
    expect(h.core.refreshCount()).toBe(1);
    expect(JSON.parse(io.out()).results).toHaveLength(1);
  });

  it('maps a 404 to exit 5 with core error code', async () => {
    await h.seed();
    h.answer(() => ({
      status: 404,
      body: { error_code: 'locale_not_found', message: 'No such locale' },
    }));
    const { code, io } = await h.run(['locales', 'get', 'xx']);
    expect(code).toBe(5);
    expect(errorOf(io).error.code).toBe('locale_not_found');
  });

  it('an argument that is missing is a usage error', async () => {
    await h.seed();
    const { code } = await h.run(['locales', 'get']);
    expect(code).toBe(2);
  });
});

describe('readBody', () => {
  it('reads inline JSON and YAML', async () => {
    expect(await readBody('{"a":1}')).toEqual({ a: 1 });
    expect(await readBody('name: Posts\nitems:\n  - a\n  - b\n')).toEqual({
      name: 'Posts',
      items: ['a', 'b'],
    });
  });

  it('reads standard input for @- and a file for @path', async () => {
    expect(await readBody('@-', { readStdin: async () => 'a: 1\n' })).toEqual({ a: 1 });
    writeFileSync(join(h.cwd, 'body.yaml'), 'b: [1, 2]\n');
    expect(await readBody('@body.yaml', { cwd: h.cwd })).toEqual({ b: [1, 2] });
  });

  it('refuses what is not an object, without quoting it', async () => {
    for (const bad of ['[1,2]', '"text"', '', ': : :', '@missing.json']) {
      const err = await readBody(bad, { cwd: h.cwd }).catch((e: unknown) => e);
      expect(err).toMatchObject({ exitCode: 2, code: 'usage' });
    }
    const secret = 'sk_live_supersecretvalue';
    const err = (await readBody(`{"x": ${secret}`).catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain(secret);
  });

  it('--data @- works through a command', async () => {
    await h.seed();
    h.answer((req) => (req.method === 'POST' ? { status: 201, body: { code: 'de' } } : undefined));
    const { code } = await h.run(['locales', 'create', '--data', '@-', '--json'], {
      io: { stdin: { isTTY: false, readAll: async () => 'code: de\nname: German\n' } },
    });
    expect(code).toBe(0);
    expect(h.mgmtSeen()[0]?.json).toEqual({ code: 'de', name: 'German' });
  });
});
