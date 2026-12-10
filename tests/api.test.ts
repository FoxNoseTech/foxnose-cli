import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { errorOf, mgmtHarness, type MgmtHarness } from './helpers/mgmtHarness.js';

let h: MgmtHarness;
beforeEach(async () => {
  h = await mgmtHarness();
});
afterEach(() => h.teardown());

describe('foxnose api', () => {
  it('sends the bearer token to the API origin', async () => {
    await h.seed();
    h.answer((req) => (req.path === '/v1/dev/locales/' ? { status: 200, body: [] } : undefined));
    const { code, io } = await h.run(['api', 'GET', '/v1/dev/locales/', '--json']);
    expect(code).toBe(0);
    const token = (await h.store.get(h.id))!.accessToken;
    expect(h.mgmtSeen().map((r) => [r.method, r.path, r.authorization])).toEqual([
      ['GET', '/v1/dev/locales/', `Bearer ${token}`],
    ]);
    expect(io.out().trim()).toBe('[]');
  });

  it('passes --query pairs and a JSON or YAML --data body', async () => {
    await h.seed();
    h.answer(() => ({ status: 200, body: { ok: 1 } }));
    await h.run(['api', 'GET', '/v1/dev/locales/', '--query', 'limit=5', '--query', 'q=a b']);
    await h.run(['api', 'post', '/v1/dev/locales/', '--data', 'code: de']);
    const seen = h.mgmtSeen();
    expect(seen[0]?.query).toBe('limit=5&q=a+b');
    expect(seen[1]).toMatchObject({ method: 'POST', json: { code: 'de' } });
  });

  it.each([
    'https://evil.example/x',
    '//evil.example/x',
    '/\\evil.example',
    '/%2e%2e/x',
    '/%2E%2E/x',
    '/a/%2F/b',
    '/a/%5C/b',
    '/x#y',
    '/x?y=1',
    '/a/../b',
    '/a/./b',
    '/a@evil.example',
    '/a b',
    '/a\u0007b',
    '/a/%zz',
    'v1/x',
    '',
  ])('refuses the path %j with exit 2 and sends nothing', async (path) => {
    await h.seed();
    const { code, io } = await h.run(['api', 'GET', path]);
    expect(code).toBe(2);
    expect(errorOf(io).error.code).toBe('unsafe_url');
    expect(h.core.seen).toHaveLength(0);
  });

  it('masks a bearer token that the server echoes back', async () => {
    await h.seed();
    h.core.echoAuthorization = true;
    const { code, io } = await h.run(['api', 'GET', '/echo', '--json']);
    expect(code).toBe(0);
    const token = (await h.store.get(h.id))!.accessToken;
    expect(h.core.seen[0]?.authorization).toBe(`Bearer ${token}`);
    expect(io.out()).toContain('[REDACTED]');
    expect(io.out() + io.err()).not.toContain(token);
  });

  it('masks a raw secret_key, while keys create prints it', async () => {
    await h.seed();
    const secret = 'plain-secret-without-a-prefix';
    h.answer(() => ({ status: 201, body: { key: 'k1', public_key: 'p', secret_key: secret } }));
    const raw = await h.run([
      'api',
      'POST',
      '/v1/dev/permissions/management-api/api-keys/',
      '--data',
      '{"description":"x"}',
      '--json',
    ]);
    expect(raw.code).toBe(0);
    expect(raw.io.out()).not.toContain(secret);
    const created = await h.run(['keys', 'create', '--data', '{"description":"x"}', '--json']);
    expect(JSON.parse(created.io.out()).secret_key).toBe(secret);
  });

  it('maps a 404 to exit 5 with the error code of core', async () => {
    await h.seed();
    h.answer(() => ({ status: 404, body: { error_code: 'not_here', message: 'Nope' } }));
    const { code, io } = await h.run(['api', 'GET', '/v1/dev/locales/xx/']);
    expect(code).toBe(5);
    expect(errorOf(io).error.code).toBe('not_here');
  });

  it('--dry-run on a POST records it without Authorization and sends nothing', async () => {
    await h.seed();
    const { code, io } = await h.run([
      'api',
      'POST',
      '/v1/dev/locales/',
      '--data',
      '{"code":"de"}',
      '--dry-run',
      '--json',
    ]);
    expect(code).toBe(0);
    expect(h.mgmtSeen()).toHaveLength(0);
    const out = JSON.parse(io.out());
    expect(out.requests).toHaveLength(1);
    expect(out.requests[0]).toMatchObject({ method: 'POST', body: { code: 'de' } });
    expect(out.requests[0].headers.authorization).toBeUndefined();
    expect(io.out()).not.toContain((await h.store.get(h.id))!.accessToken);
  });

  it('api POST /oauth/revoke --dry-run is recorded and not sent', async () => {
    const t = await h.seed();
    const { code, io } = await h.run([
      'api',
      'POST',
      '/oauth/revoke',
      '--data',
      `{"token":"${t.refreshToken}"}`,
      '--dry-run',
      '--json',
    ]);
    expect(code).toBe(0);
    expect(h.core.revokeCalls).toEqual([]);
    expect(h.core.count('/oauth/revoke')).toBe(0);
    expect(h.core.grantAlive(t.grant)).toBe(true);
    const out = JSON.parse(io.out());
    expect(out.requests[0].url).toBe(`${h.core.origin}/oauth/revoke`);
    // The body is the user's own, but a token in it is still masked on output.
    expect(io.out()).not.toContain(t.refreshToken);
  });

  it('--dry-run on a GET is a usage error; an unknown method too', async () => {
    await h.seed();
    expect((await h.run(['api', 'GET', '/v1/dev/locales/', '--dry-run'])).code).toBe(2);
    expect((await h.run(['api', 'TRACE', '/v1/dev/locales/'])).code).toBe(2);
    expect(h.core.seen).toHaveLength(0);
  });

  it('points at keys create in its help', async () => {
    const { io } = await h.run(['api', '--help']);
    expect(io.out()).toContain('keys create');
  });

  describe('DELETE', () => {
    it('without --yes and without a terminal exits 2 and sends nothing', async () => {
      await h.seed();
      const { code, io } = await h.run(['api', 'DELETE', '/v1/dev/locales/de/']);
      expect(code).toBe(2);
      expect(errorOf(io).error.message).toContain('--yes');
      expect(h.core.seen).toHaveLength(0);
      const dry = await h.run(['api', 'DELETE', '/v1/dev/locales/de/', '--dry-run']);
      expect(dry.code).toBe(2);
      expect(h.core.seen).toHaveLength(0);
    });

    it('with --yes sends it', async () => {
      await h.seed();
      h.answer(() => ({ status: 204 }));
      const { code } = await h.run(['api', 'DELETE', '/v1/dev/locales/de/', '--yes']);
      expect(code).toBe(0);
      expect(h.mgmtSeen().map((r) => r.method)).toEqual(['DELETE']);
    });

    it('CI never prompts, and a terminal asks', async () => {
      await h.seed();
      h.answer(() => ({ status: 204 }));
      const ci = await h.run(['api', 'DELETE', '/v1/dev/locales/de/'], {
        env: { CI: '1' },
        io: { stdin: { isTTY: true, readLine: async () => 'y' } },
      });
      expect(ci.code).toBe(2);
      const no = await h.run(['api', 'DELETE', '/v1/dev/locales/de/'], {
        io: { stdin: { isTTY: true, readLine: async () => 'n' } },
      });
      expect(no.code).toBe(1);
      expect(h.mgmtSeen()).toHaveLength(0);
      const yes = await h.run(['api', 'DELETE', '/v1/dev/locales/de/'], {
        io: { stdin: { isTTY: true, readLine: async () => 'yes' } },
      });
      expect(yes.code).toBe(0);
      expect(h.mgmtSeen()).toHaveLength(1);
    });

    it('other methods need no confirmation', async () => {
      await h.seed();
      h.answer(() => ({ status: 200, body: {} }));
      expect((await h.run(['api', 'PUT', '/v1/dev/locales/de/', '--data', '{}'])).code).toBe(0);
    });
  });
});
