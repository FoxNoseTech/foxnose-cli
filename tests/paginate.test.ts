import { describe, expect, it } from 'vitest';
import { collect } from '../src/sdk/paginate.js';

const ORIGIN = 'https://api.example.test';

/** A client that serves the given answers in order and records what it was asked. */
function client(answers: unknown[]) {
  const asked: [string, string][] = [];
  return {
    asked,
    request: async (method: string, path: string) => {
      asked.push([method, path]);
      return answers.shift();
    },
  };
}

describe('collect', () => {
  it('cuts an array to the limit and says so', async () => {
    const c = client([]);
    expect(await collect(c, [1, 2, 3, 4], 2, { apiOrigin: ORIGIN })).toEqual({
      results: [1, 2],
      truncated: true,
    });
    expect(await collect(c, [1, 2], 2, { apiOrigin: ORIGIN })).toEqual({
      results: [1, 2],
      truncated: false,
    });
  });

  it('follows next, relative or absolute, and joins the pages', async () => {
    const c = client([
      { results: [3, 4], next: `${ORIGIN}/v1/dev/things/?page=3` },
      { results: [5], next: null },
    ]);
    const first = { results: [1, 2], next: '/v1/dev/things/?page=2' };
    expect(await collect(c, first, 100, { apiOrigin: ORIGIN })).toEqual({
      results: [1, 2, 3, 4, 5],
      truncated: false,
    });
    expect(c.asked).toEqual([
      ['GET', '/v1/dev/things/?page=2'],
      ['GET', '/v1/dev/things/?page=3'],
    ]);
  });

  it('stops at the limit without fetching more than it needs', async () => {
    const c = client([{ results: [3, 4], next: '/p3' }]);
    const out = await collect(c, { results: [1, 2], next: '/p2' }, 3, { apiOrigin: ORIGIN });
    expect(out).toEqual({ results: [1, 2, 3], truncated: true });
    expect(c.asked).toHaveLength(1);

    const exact = client([]);
    expect(
      await collect(exact, { results: [1, 2], next: '/p2' }, 2, { apiOrigin: ORIGIN }),
    ).toEqual({ results: [1, 2], truncated: true });
    expect(exact.asked).toHaveLength(0);
  });

  it('refuses a link to another origin and sends nothing', async () => {
    const c = client([]);
    for (const next of [
      'https://evil.example/v1/x/',
      '//evil.example/x',
      'http://api.example.test/x',
      `${ORIGIN}.evil.example/x`,
    ]) {
      await expect(
        collect(c, { results: [1], next }, 100, { apiOrigin: ORIGIN }),
      ).rejects.toMatchObject({ code: 'unsafe_url', exitCode: 1 });
    }
    expect(c.asked).toHaveLength(0);
  });

  it('stops on a link it already followed', async () => {
    const c = client([
      { results: [2], next: '/loop' },
      { results: [3], next: '/loop' },
    ]);
    await expect(
      collect(c, { results: [1], next: '/loop' }, 100, { apiOrigin: ORIGIN }),
    ).rejects.toThrow(/already returned/);
  });

  it('takes no limit for Infinity', async () => {
    const c = client([{ results: [2], next: null }]);
    expect(
      await collect(c, { results: [1], next: '/p2' }, Infinity, { apiOrigin: ORIGIN }),
    ).toEqual({ results: [1, 2], truncated: false });
  });
});
