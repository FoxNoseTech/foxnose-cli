import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonical } from '../src/util/canonical.js';
import { exportEnv } from './helpers/exportEnv.js';
import { errorOf, mgmtHarness, type MgmtHarness } from './helpers/mgmtHarness.js';

let h: MgmtHarness;
beforeEach(async () => {
  h = await mgmtHarness();
  await h.seed();
});
afterEach(() => h.teardown());

const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', name), 'utf8');

describe('canonical', () => {
  it('sorts object keys at every depth and keeps array order', () => {
    const out = canonical({ b: 1, a: { d: [{ z: 1, y: 2 }, 3], c: null } });
    expect(JSON.stringify(out)).toBe('{"a":{"c":null,"d":[{"y":2,"z":1},3]},"b":1}');
  });
});

describe('foxnose export', () => {
  it('matches the fixture byte for byte in YAML and in JSON', async () => {
    h.answer(exportEnv(false));
    const yaml = await h.run(['export']);
    expect(yaml.code).toBe(0);
    expect(yaml.io.out()).toBe(fixture('export.yaml'));
    const json = await h.run(['export', '--format', 'json']);
    expect(json.io.out()).toBe(fixture('export.json'));
    // --json is the same as --format json
    expect((await h.run(['export', '--json'])).io.out()).toBe(fixture('export.json'));
  });

  it('gives identical output when core serves the same data in another order', async () => {
    h.answer(exportEnv(true));
    expect((await h.run(['export'])).io.out()).toBe(fixture('export.yaml'));
    expect((await h.run(['export', '--format', 'json'])).io.out()).toBe(fixture('export.json'));
  });

  it('drops everything outside the allowlists and the identity of fields', async () => {
    h.answer(exportEnv(false));
    const text = (await h.run(['export', '--format', 'json'])).io.out();
    const doc = JSON.parse(text);
    for (const dropped of [
      'created_at',
      'flat_route',
      'flat_routes',
      'expose_owner',
      'unscoped_levels',
      'unscoped_ancestors',
      '"environment"',
      '"folder"',
      '"parent"',
      'fk-',
      'oldfield',
      'draftfield',
    ]) {
      expect(text).not.toContain(dropped);
    }
    expect(Object.keys(doc.apis.public).sort()).toEqual([
      'collections',
      'cors_origins',
      'description',
      'is_auth_required',
      'mcp_enabled',
      'name',
      'prefix',
      'router_introspection_enabled',
      'trust_delivery',
      'version',
    ]);
    expect(Object.keys(doc.apis.public.collections[0]).sort()).toEqual([
      'allowed_methods',
      'collection',
      'description_get_many',
      'description_get_one',
      'description_schema',
      'description_search',
    ]);
    // Attachments come in collection-path order, locales in code order.
    expect(doc.apis.public.collections.map((c: { collection: string }) => c.collection)).toEqual([
      'blog',
      'blog.posts',
    ]);
    expect(doc.locales.map((l: { code: string }) => l.code)).toEqual(['de', 'en']);
  });

  it('exports the newest published version, and marks a collection with none', async () => {
    h.answer(exportEnv(false));
    const doc = JSON.parse((await h.run(['export', '--format', 'json'])).io.out());
    expect(Object.keys(doc.collections['blog.posts'].fields)).toEqual([
      'body',
      'meta',
      'meta.title',
      'seo',
    ]);
    expect(doc.collections.drafts).toEqual({
      name: 'Drafts',
      strict_reference: false,
      fields: {},
      published: false,
    });
    expect(doc.version).toBe(1);
  });

  it('only reads', async () => {
    h.answer(exportEnv(false));
    await h.run(['export']);
    expect(h.mgmtSeen().length).toBeGreaterThan(10);
    expect(h.mgmtSeen().every((r) => r.method === 'GET')).toBe(true);
  });

  it('--collections limits the collections and keeps the components they reference', async () => {
    h.answer(exportEnv(false));
    const doc = JSON.parse(
      (await h.run(['export', '--collections', 'blog.posts', '--format', 'json'])).io.out(),
    );
    expect(Object.keys(doc.collections)).toEqual(['blog.posts']);
    expect(Object.keys(doc.components)).toEqual(['seo']);
    expect(doc.apis.public.collections.map((c: { collection: string }) => c.collection)).toEqual([
      'blog.posts',
    ]);
    expect(doc.locales).toHaveLength(2);
  });

  it('--collections with an unknown collection is a usage error', async () => {
    h.answer(exportEnv(false));
    const { code, io } = await h.run(['export', '--collections', 'nope']);
    expect(code).toBe(2);
    expect(errorOf(io).error.message).toContain('nope');
  });

  it('-o writes the file and prints nothing', async () => {
    h.answer(exportEnv(false));
    const path = join(h.cwd, 'schema.yaml');
    const { code, io } = await h.run(['export', '-o', path]);
    expect(code).toBe(0);
    expect(io.out()).toBe('');
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(fixture('export.yaml'));
    writeFileSync(path, 'x');
  });

  it('rejects an unknown format, and needs an environment', async () => {
    h.answer(exportEnv(false));
    expect((await h.run(['export', '--format', 'toml'])).code).toBe(2);
    const noEnv = await h.run(['export'], { env: { FOXNOSE_ENV: '' } });
    expect(noEnv.code).toBe(2);
    expect(errorOf(noEnv.io).error.message).toContain('--env');
  });
});
