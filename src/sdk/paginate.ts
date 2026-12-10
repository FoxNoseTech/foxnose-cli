// Joins the pages of a list. Like the rest of this directory it imports nothing from the CLI:
// error construction is injected.

import type { ManagementClient } from '@foxnose/sdk';
import { plainErrors, type ErrorFactory } from './types.js';

export interface Page<T> {
  results: T[];
  next?: string | null;
}

export interface CollectOptions {
  /** The API origin. A page link must resolve to it, or nothing is requested. */
  apiOrigin: string;
  errors?: ErrorFactory;
}

function itemsOf<T>(page: T[] | Page<T> | null | undefined): T[] {
  if (Array.isArray(page)) return page;
  if (page && typeof page === 'object') {
    return Array.isArray(page.results) ? page.results : [page as unknown as T];
  }
  return [];
}

function nextOf<T>(page: T[] | Page<T> | null | undefined): string | null {
  if (!page || Array.isArray(page) || typeof page !== 'object') return null;
  return typeof page.next === 'string' && page.next !== '' ? page.next : null;
}

/**
 * Collects up to `limit` items from a list answer. Some lists are plain arrays and some are
 * `{results, next}` pages; `next` may be relative. A link to another origin is an error and
 * nothing is sent to it, so a credential never follows a page link off the API.
 */
export async function collect<T>(
  client: Pick<ManagementClient, 'request'>,
  first: T[] | Page<T> | null | undefined,
  limit: number,
  opts: CollectOptions,
): Promise<{ results: T[]; truncated: boolean }> {
  const errors = opts.errors ?? plainErrors;
  const origin = new URL(opts.apiOrigin).origin;
  const visited = new Set<string>();
  const results: T[] = [];
  let page = first;

  for (;;) {
    results.push(...itemsOf(page));
    const next = nextOf(page);
    if (results.length > limit) return { results: results.slice(0, limit), truncated: true };
    if (next === null) return { results, truncated: false };
    if (results.length === limit) return { results, truncated: true };

    let url: URL;
    try {
      url = new URL(next, origin);
    } catch {
      throw errors.create('The API returned an invalid page link', {
        exitCode: 1,
        code: 'unsafe_url',
      });
    }
    if (url.origin !== origin) {
      throw errors.create(
        `Refusing to follow a page link to ${url.origin}: it is not the API origin`,
        { exitCode: 1, code: 'unsafe_url' },
      );
    }
    if (visited.has(url.href)) {
      throw errors.create('The API returned a page link that it had already returned', {
        exitCode: 1,
        code: 'api_error',
      });
    }
    visited.add(url.href);
    page = (await client.request('GET', `${url.pathname}${url.search}`)) as T[] | Page<T>;
  }
}
