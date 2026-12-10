import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  OAuthClient,
  RefreshNotAttempted,
  RefreshOutcomeUnknown,
  RefreshRejected,
} from '../src/sdk/oauthClient.js';
import { MockCore, type RefreshMode } from './helpers/mockCore.js';

let core: MockCore;
beforeEach(async () => {
  core = await new MockCore().start();
});
afterEach(() => core.stop());

const client = (timeoutMs?: number) =>
  new OAuthClient(core.origin, fetch, undefined, { refreshTimeoutMs: timeoutMs });

describe('OAuthClient', () => {
  it('checks the issuer against the API origin', async () => {
    expect((await client().metadata()).issuer).toBe(core.origin);
    const wrong = new OAuthClient(
      core.origin,
      async () => new Response(JSON.stringify({ issuer: 'https://evil.example' }), { status: 200 }),
    );
    await expect(wrong.metadata()).rejects.toMatchObject({ exitCode: 1 });
  });

  it('refreshes with a form post carrying client_id and resource', async () => {
    const t = core.issue();
    const out = await client().refresh(t.refreshToken);
    expect(out.accessToken).toMatch(/^fxm_[A-Za-z0-9_-]{43}$/);
    expect(out.refreshToken).toMatch(/^fxmr_[A-Za-z0-9_-]{43}$/);
    expect(out.expiresIn).toBe(3600);
    expect(core.seen[0]?.form).toMatchObject({
      grant_type: 'refresh_token',
      client_id: 'foxnose-cli',
      resource: core.origin,
      refresh_token: t.refreshToken,
    });
  });

  it('invalid_grant is a rejection', async () => {
    await expect(client().refresh('fxmr_' + 'z'.repeat(43))).rejects.toBeInstanceOf(
      RefreshRejected,
    );
  });

  it('a 4xx OAuth error before the token is touched is "not attempted"', async () => {
    core.mode = 'slow_down';
    const err = await client()
      .refresh('fxmr_x')
      .catch((e) => e);
    expect(err).toBeInstanceOf(RefreshNotAttempted);
    expect(err).toMatchObject({ error: 'slow_down', status: 429 });
  });

  it.each<[RefreshMode]>([['server_error'], ['html4xx'], ['empty200'], ['short200'], ['drop']])(
    'outcome is unknown for %s',
    async (mode) => {
      const t = core.issue();
      core.mode = mode;
      await expect(client().refresh(t.refreshToken)).rejects.toBeInstanceOf(RefreshOutcomeUnknown);
      expect(core.refreshCount()).toBe(1);
    },
  );

  it('outcome is unknown on a timeout, and refresh is never retried', async () => {
    const t = core.issue();
    core.delayMs = 300;
    await expect(client(50).refresh(t.refreshToken)).rejects.toBeInstanceOf(RefreshOutcomeUnknown);
    expect(core.refreshCount()).toBe(1);
  });

  it('revokes and reads /oauth/me', async () => {
    const t = core.issue();
    await client().revoke(t.refreshToken);
    expect(core.revokeCalls).toEqual([t.refreshToken]);
    const t2 = core.issue();
    expect((await client().me(t2.accessToken)).organization.key).toBe('org');
    await expect(client().me('fxm_bad')).rejects.toMatchObject({ exitCode: 3 });
  });
});
