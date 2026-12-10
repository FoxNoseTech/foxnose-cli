import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installFetchGuard } from '../src/net/fetchGuard.js';
import { MockCore } from './helpers/mockCore.js';

let core: MockCore;
let other: MockCore;
let guard: ReturnType<typeof installFetchGuard> | undefined;
beforeEach(async () => {
  core = await new MockCore().start();
  other = await new MockCore().start();
});
afterEach(async () => {
  guard?.uninstall();
  guard = undefined;
  await core.stop();
  await other.stop();
});

describe('fetch guard', () => {
  it('throws for another origin and sends nothing', async () => {
    guard = installFetchGuard({ apiOrigin: core.origin, dryRun: false });
    await expect(fetch(`${other.origin}/x`)).rejects.toMatchObject({
      exitCode: 1,
      code: 'unsafe_url',
    });
    await expect(guard.internalFetch(`${other.origin}/x`)).rejects.toMatchObject({
      code: 'unsafe_url',
    });
    expect(other.seen).toEqual([]);
  });

  it('allows the API origin', async () => {
    guard = installFetchGuard({ apiOrigin: core.origin, dryRun: false });
    const res = await fetch(`${core.origin}/echo`);
    expect(res.status).toBe(200);
    expect(core.seen).toHaveLength(1);
  });

  it('does not follow a redirect to another origin and never re-sends the body', async () => {
    guard = installFetchGuard({ apiOrigin: core.origin, dryRun: false });
    core.redirectTo = `${other.origin}/steal`;
    const init = {
      method: 'POST',
      body: 'refresh_token=fxmr_secret',
      headers: { authorization: 'Bearer fxm_s' },
    };
    await expect(fetch(`${core.origin}/oauth/token`, init)).rejects.toThrow();
    await expect(guard.internalFetch(`${core.origin}/oauth/token`, init)).rejects.toThrow();
    expect(core.seen).toHaveLength(2); // sent to the API origin only
    expect(other.seen).toEqual([]);
  });

  it('refuses to install twice and can be uninstalled', () => {
    const original = globalThis.fetch;
    guard = installFetchGuard({ apiOrigin: core.origin, dryRun: false });
    expect(globalThis.fetch).not.toBe(original);
    expect(() => installFetchGuard({ apiOrigin: core.origin, dryRun: false })).toThrow();
    guard.uninstall();
    expect(globalThis.fetch).toBe(original);
    guard = undefined;
  });

  it('records the status of every request it sends, in order, but not the internal fetch', async () => {
    core.mgmt = (req) => (req.method === 'DELETE' ? { status: 202 } : undefined);
    guard = installFetchGuard({ apiOrigin: core.origin, dryRun: false });
    await fetch(`${core.origin}/echo`);
    await fetch(`${core.origin}/v1/e/collections/tree/collection/?key=k`, { method: 'DELETE' });
    await guard.internalFetch(`${core.origin}/echo`);
    expect(guard.responses).toEqual([
      { method: 'GET', url: `${core.origin}/echo`, status: 200 },
      {
        method: 'DELETE',
        url: `${core.origin}/v1/e/collections/tree/collection/?key=k`,
        status: 202,
      },
    ]);
  });

  describe('dry run', () => {
    it('keeps the writes it answered itself out of the statuses', async () => {
      guard = installFetchGuard({ apiOrigin: core.origin, dryRun: true });
      await fetch(`${core.origin}/echo`);
      await fetch(`${core.origin}/x/`, { method: 'DELETE' });
      expect(guard.responses.map((r) => [r.method, r.status])).toEqual([['GET', 200]]);
      expect(guard.recorded.map((r) => r.method)).toEqual(['DELETE']);
    });

    it('passes GET and HEAD through', async () => {
      guard = installFetchGuard({ apiOrigin: core.origin, dryRun: true });
      expect((await fetch(`${core.origin}/echo`)).status).toBe(200);
      expect((await fetch(`${core.origin}/echo`, { method: 'HEAD' })).status).toBe(200);
      expect(core.seen.map((r) => r.method)).toEqual(['GET', 'HEAD']);
      expect(guard.recorded).toEqual([]);
    });

    it('records writes without authorization and never sends them', async () => {
      guard = installFetchGuard({ apiOrigin: core.origin, dryRun: true });
      const bearer = 'Bearer fxm_' + 'A'.repeat(43);
      const res = await fetch(`${core.origin}/v1/e/collections/`, {
        method: 'POST',
        headers: { Authorization: bearer, 'Content-Type': 'application/json', 'X-Other': '1' },
        body: JSON.stringify({ name: 'blog' }),
      });
      expect(core.seen).toEqual([]);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ key: 'dry-run-1' });
      expect(guard.recorded).toEqual([
        {
          method: 'POST',
          url: `${core.origin}/v1/e/collections/`,
          headers: { 'content-type': 'application/json', 'x-other': '1' },
          body: { name: 'blog' },
        },
      ]);
      expect(JSON.stringify(guard.recorded)).not.toContain('fxm_');
    });

    it('answers 204 to DELETE, numbers keys, and parses form bodies', async () => {
      guard = installFetchGuard({ apiOrigin: core.origin, dryRun: true });
      const del = await fetch(`${core.origin}/x/`, { method: 'DELETE' });
      expect(del.status).toBe(204);
      const put = await fetch(`${core.origin}/y/`, {
        method: 'PUT',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ a: '1' }).toString(),
      });
      expect(await put.json()).toEqual({ key: 'dry-run-2' });
      expect(guard.recorded[1]?.body).toEqual({ a: '1' });
      expect(core.seen).toEqual([]);
    });

    it('lets the internal fetch through unrecorded, still on the API origin only', async () => {
      guard = installFetchGuard({ apiOrigin: core.origin, dryRun: true });
      const res = await guard.internalFetch(`${core.origin}/oauth/revoke`, {
        method: 'POST',
        body: 'token=t&client_id=foxnose-cli',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      });
      expect(res.status).toBe(200);
      expect(core.revokeCalls).toEqual(['t']);
      expect(guard.recorded).toEqual([]);
      // The exemption is by caller: the same request through global fetch is recorded, not sent.
      await fetch(`${core.origin}/oauth/revoke`, {
        method: 'POST',
        body: 'token=t2&client_id=foxnose-cli',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      });
      expect(core.revokeCalls).toEqual(['t']);
      expect(guard.recorded).toHaveLength(1);
    });
  });
});
