import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { selectVersions } from '../src/commands/versions.js';
import { resourceSpecs } from '../src/commands/resources.js';
import type { MgmtRequest } from './helpers/mockCore.js';
import { errorOf, mgmtHarness, page, version, type MgmtHarness } from './helpers/mgmtHarness.js';

let h: MgmtHarness;
beforeEach(async () => {
  h = await mgmtHarness();
});
afterEach(() => h.teardown());

const PUBLISHED = version('v-pub', { version_number: 2, published_at: '2026-02-01T00:00:00Z' });
const OLD = version('v-old', {
  version_number: 1,
  published_at: '2026-01-01T00:00:00Z',
  archived_at: '2026-02-01T00:00:00Z',
});
const DRAFT = version('v-draft', { version_number: 3 });

/** Answers the version lists of `blog` and `seo`; everything else falls to `rest`. */
function withVersions(
  versions: ReturnType<typeof version>[],
  rest: (req: MgmtRequest) => { status: number; body?: unknown } | undefined = () => undefined,
) {
  h.answer((req) => {
    if (req.method === 'GET' && /\/model\/versions\/$/.test(req.path)) {
      return { status: 200, body: page(versions) };
    }
    return rest(req);
  });
}

type Shape = 'page' | 'array';
interface Row {
  noun: string;
  /** Path of the collection URL, and of one item. */
  base: string;
  item: string;
  /** A query the item routes carry. */
  itemQuery?: string;
  shape: Shape;
  updateMethod?: string;
  /** The SDK reads the resource back after an update. */
  updateReads?: boolean;
  /** The positional arguments before an item key. */
  lead?: string[];
  id?: string;
}

const rows: Row[] = [
  {
    noun: 'projects',
    base: '/organizations/org/projects/',
    item: '/organizations/org/projects/p1/',
    shape: 'page',
  },
  {
    noun: 'envs',
    base: '/organizations/org/projects/proj/environments/',
    item: '/organizations/org/projects/proj/environments/p1/',
    shape: 'array',
  },
  {
    noun: 'collections',
    base: '/v1/dev/collections/tree/',
    item: '/v1/dev/collections/tree/collection/',
    itemQuery: 'key=p1',
    shape: 'page',
  },
  {
    noun: 'components',
    base: '/v1/dev/components/',
    item: '/v1/dev/components/p1/',
    shape: 'page',
  },
  { noun: 'locales', base: '/v1/dev/locales/', item: '/v1/dev/locales/p1/', shape: 'array' },
  { noun: 'apis', base: '/v1/dev/api/', item: '/v1/dev/api/p1/', shape: 'page' },
  {
    noun: 'roles',
    base: '/v1/dev/permissions/management-api/roles/',
    item: '/v1/dev/permissions/management-api/roles/p1/',
    shape: 'page',
  },
  {
    noun: 'flux-roles',
    base: '/v1/dev/permissions/flux-api/roles/',
    item: '/v1/dev/permissions/flux-api/roles/p1/',
    shape: 'page',
  },
  {
    noun: 'keys',
    base: '/v1/dev/permissions/management-api/api-keys/',
    item: '/v1/dev/permissions/management-api/api-keys/p1/',
    shape: 'page',
  },
  {
    noun: 'flux-keys',
    base: '/v1/dev/permissions/flux-api/api-keys/',
    item: '/v1/dev/permissions/flux-api/api-keys/p1/',
    shape: 'page',
  },
  {
    noun: 'webhooks',
    base: '/v1/dev/webhooks/endpoints/',
    item: '/v1/dev/webhooks/endpoints/p1/',
    shape: 'page',
    updateMethod: 'PATCH',
  },
  {
    noun: 'resources',
    base: '/v1/dev/folders/blog/resources/',
    item: '/v1/dev/folders/blog/resources/p1/',
    shape: 'page',
    lead: ['blog'],
    updateReads: true,
  },
];

const body = (row: Row) =>
  row.shape === 'array' ? [{ key: 'p1', code: 'p1', id: 'p1' }] : page([{ key: 'p1', id: 'p1' }]);

describe.each(rows)('$noun', (row) => {
  const lead = row.lead ?? [];
  const seen = () => h.mgmtSeen().map((r) => [r.method, r.path, r.query]);

  it('list: GET the collection route', async () => {
    await h.seed();
    h.answer(() => ({ status: 200, body: body(row) }));
    const { code, io } = await h.run([row.noun, 'list', ...lead, '--json']);
    expect(code).toBe(0);
    expect(seen()).toEqual([['GET', row.base, '']]);
    expect(JSON.parse(io.out()).results).toHaveLength(1);
  });

  it('get: GET the item route', async () => {
    await h.seed();
    h.answer(() => ({ status: 200, body: { key: 'p1', id: 'p1', code: 'p1' } }));
    const { code } = await h.run([row.noun, 'get', ...lead, 'p1', '--json']);
    expect(code).toBe(0);
    expect(seen()).toEqual([['GET', row.item, row.itemQuery ?? '']]);
  });

  it('create: POST the collection route with the body', async () => {
    await h.seed();
    h.answer(() => ({ status: 201, body: { key: 'p1', id: 'p1' } }));
    const { code } = await h.run([row.noun, 'create', ...lead, '--data', '{"name":"N"}', '--json']);
    expect(code).toBe(0);
    expect(seen()).toEqual([['POST', row.base, '']]);
    expect(h.mgmtSeen()[0]?.json).toEqual({ name: 'N' });
  });

  it('update: replaces the item', async () => {
    await h.seed();
    h.answer(() => ({ status: 200, body: { key: 'p1', id: 'p1' } }));
    const { code } = await h.run([
      row.noun,
      'update',
      ...lead,
      'p1',
      '--data',
      '{"name":"N"}',
      '--json',
    ]);
    expect(code).toBe(0);
    expect(seen()).toEqual([
      [row.updateMethod ?? 'PUT', row.item, row.itemQuery ?? ''],
      ...(row.updateReads ? [['GET', row.item, '']] : []),
    ]);
    expect(h.mgmtSeen()[0]?.json).toEqual({ name: 'N' });
  });

  it('delete: DELETE the item route', async () => {
    await h.seed();
    h.answer(() => ({ status: 204 }));
    const { code, io } = await h.run([row.noun, 'delete', ...lead, 'p1', '--yes', '--json']);
    expect(code).toBe(0);
    expect(seen()).toEqual([['DELETE', row.item, row.itemQuery ?? '']]);
    expect(JSON.parse(io.out())).toEqual({ deleted: 'p1' });
  });
});

describe('orgs', () => {
  it('get and update address the organization of the sign-in', async () => {
    await h.seed();
    h.answer(() => ({ status: 200, body: { key: 'org', name: 'Org' } }));
    expect((await h.run(['orgs', 'get', '--json'])).code).toBe(0);
    expect((await h.run(['orgs', 'update', '--data', '{"name":"New"}', '--json'])).code).toBe(0);
    expect(h.mgmtSeen().map((r) => [r.method, r.path])).toEqual([
      ['GET', '/organizations/org/'],
      ['PUT', '/organizations/org/'],
    ]);
  });

  it('has no list command', async () => {
    await h.seed();
    const { code, io } = await h.run(['orgs', 'list']);
    expect(code).toBe(2);
    expect(errorOf(io).error.code).toBe('usage');
    expect(h.core.seen).toHaveLength(0);
  });
});

describe('resources upsert', () => {
  it('PUTs with external_id, and needs it', async () => {
    await h.seed();
    h.answer(() => ({ status: 200, body: { key: 'r1' } }));
    const ok = await h.run([
      'resources',
      'upsert',
      'blog',
      '--external-id',
      'ext-1',
      '--data',
      '{"data":{}}',
      '--json',
    ]);
    expect(ok.code).toBe(0);
    expect(h.mgmtSeen().map((r) => [r.method, r.path, r.query])).toEqual([
      ['PUT', '/v1/dev/folders/blog/resources/', 'external_id=ext-1'],
    ]);
    const missing = await h.run(['resources', 'upsert', 'blog', '--data', '{"data":{}}']);
    expect(missing.code).toBe(2);
    expect(h.mgmtSeen()).toHaveLength(1);
  });
});

describe('versions of fields', () => {
  it('picks the draft and the published version', () => {
    const rows = [
      OLD,
      PUBLISHED,
      version('v-d1', { version_number: 3, created_at: '2026-03-01T00:00:00Z' }),
      version('v-d2', { version_number: 4, created_at: '2026-03-02T00:00:00Z' }),
      version('v-tie-a', { version_number: 5, created_at: '2026-03-03T00:00:00Z' }),
      version('v-tie-b', { version_number: 5, created_at: '2026-03-04T00:00:00Z' }),
      version('v-arch', {
        version_number: 9,
        archived_at: '2026-03-05T00:00:00Z',
      }),
      version('v-pub1', { version_number: 1, published_at: '2026-01-01T00:00:00Z' }),
    ];
    expect(selectVersions(rows)).toMatchObject({
      draft: { key: 'v-tie-b' },
      published: { key: 'v-pub' },
    });
    expect(selectVersions([OLD])).toEqual({ draft: undefined, published: undefined });
  });

  it('list and get read the published version; --draft and --version override', async () => {
    await h.seed();
    withVersions([OLD, PUBLISHED, DRAFT], () => ({ status: 200, body: page([]) }));
    await h.run(['fields', 'list', 'blog', '--json']);
    await h.run(['fields', 'list', 'blog', '--draft', '--json']);
    await h.run(['fields', 'get', 'blog', 'meta.title', '--json']);
    await h.run(['fields', 'get', 'blog', 'meta.title', '--version', 'v-x', '--json']);
    const reads = h.mgmtSeen().filter((r) => !/\/model\/versions\/$/.test(r.path));
    expect(reads.map((r) => [r.method, r.path, r.query])).toEqual([
      ['GET', '/v1/dev/collections/blog/model/versions/v-pub/schema/tree/', ''],
      ['GET', '/v1/dev/collections/blog/model/versions/v-draft/schema/tree/', ''],
      [
        'GET',
        '/v1/dev/collections/blog/model/versions/v-pub/schema/tree/field/',
        'path=meta.title',
      ],
      ['GET', '/v1/dev/collections/blog/model/versions/v-x/schema/tree/field/', 'path=meta.title'],
    ]);
  });

  it('a read with nothing published says so, with exit 5', async () => {
    await h.seed();
    withVersions([DRAFT]);
    const { code, io } = await h.run(['fields', 'list', 'blog']);
    expect(code).toBe(5);
    expect(errorOf(io).error.code).toBe('no_published_version');
  });

  it('add writes to the existing draft', async () => {
    await h.seed();
    withVersions([PUBLISHED, DRAFT], () => ({ status: 201, body: { key: 'title' } }));
    const { code } = await h.run(['fields', 'add', 'blog', '--data', '{"key":"title"}', '--json']);
    expect(code).toBe(0);
    expect(h.mgmtSeen().map((r) => [r.method, r.path])).toEqual([
      ['GET', '/v1/dev/collections/blog/model/versions/'],
      ['POST', '/v1/dev/collections/blog/model/versions/v-draft/schema/tree/'],
    ]);
  });

  it('add with no draft creates one copied from the published version, then posts the field', async () => {
    await h.seed();
    withVersions([OLD, PUBLISHED], (req) =>
      req.method === 'POST' && /\/model\/versions\/$/.test(req.path)
        ? { status: 201, body: version('v-new', { version_number: 3 }) }
        : { status: 201, body: { key: 'title' } },
    );
    const { code } = await h.run([
      'fields',
      'create',
      'blog',
      '--data',
      '{"key":"title"}',
      '--json',
    ]);
    expect(code).toBe(0);
    expect(h.mgmtSeen().map((r) => [r.method, r.path, r.query])).toEqual([
      ['GET', '/v1/dev/collections/blog/model/versions/', ''],
      ['POST', '/v1/dev/collections/blog/model/versions/', 'copy_from=v-pub'],
      ['POST', '/v1/dev/collections/blog/model/versions/v-new/schema/tree/', ''],
    ]);
    expect(h.mgmtSeen()[1]?.json).toEqual({});
    expect(h.mgmtSeen()[2]?.json).toEqual({ key: 'title' });
  });

  it('add with nothing published creates an empty draft', async () => {
    await h.seed();
    withVersions([], (req) =>
      req.method === 'POST' && /\/model\/versions\/$/.test(req.path)
        ? { status: 201, body: version('v-new', { version_number: 1 }) }
        : { status: 201, body: { key: 'title' } },
    );
    await h.run(['fields', 'add', 'blog', '--data', '{"key":"title"}', '--json']);
    expect(h.mgmtSeen()[1]).toMatchObject({ method: 'POST', query: '' });
  });

  it('add --dry-run shows both POSTs, the second with dry-run-1, and the server sees only GETs', async () => {
    const t = await h.seed();
    withVersions([PUBLISHED]);
    const { code, io } = await h.run([
      'fields',
      'add',
      'blog',
      '--data',
      '{"key":"title","type":"string"}',
      '--dry-run',
      '--json',
    ]);
    expect(code).toBe(0);
    expect(h.mgmtSeen().every((r) => r.method === 'GET')).toBe(true);
    const out = JSON.parse(io.out());
    expect(out.requests.map((r: { method: string; url: string }) => [r.method, r.url])).toEqual([
      ['POST', `${h.core.origin}/v1/dev/collections/blog/model/versions/?copy_from=v-pub`],
      ['POST', `${h.core.origin}/v1/dev/collections/blog/model/versions/dry-run-1/schema/tree/`],
    ]);
    expect(out.requests[1].body).toEqual({ key: 'title', type: 'string' });
    expect(out.note).toContain('dry-run-<n>');
    // The bearer token went out on the reads, and is in none of the output.
    expect(h.mgmtSeen()[0]?.authorization).toMatch(/^Bearer fxm_/);
    expect(io.out() + io.err()).not.toContain((await h.store.get(h.id))!.accessToken);
    expect(t.grant).toBeDefined();
  });

  it('publish --dry-run records the publish of the draft and sends nothing but reads', async () => {
    await h.seed();
    withVersions([PUBLISHED, DRAFT]);
    const { code, io } = await h.run(['collections', 'publish', 'blog', '--dry-run', '--json']);
    expect(code).toBe(0);
    expect(h.mgmtSeen().every((r) => r.method === 'GET')).toBe(true);
    const out = JSON.parse(io.out());
    expect(out.requests).toHaveLength(1);
    expect(out.requests[0]).toMatchObject({
      method: 'POST',
      url: `${h.core.origin}/v1/dev/collections/blog/model/versions/v-draft/publish/`,
    });
  });

  it('publish sends the publish of the draft, or of --version', async () => {
    await h.seed();
    withVersions([PUBLISHED, DRAFT], () => ({ status: 200, body: DRAFT }));
    expect((await h.run(['collections', 'publish', 'blog', '--json'])).code).toBe(0);
    expect((await h.run(['components', 'publish', 'seo', '--version', 'v-9', '--json'])).code).toBe(
      0,
    );
    expect(
      h
        .mgmtSeen()
        .filter((r) => r.method === 'POST')
        .map((r) => r.path),
    ).toEqual([
      '/v1/dev/collections/blog/model/versions/v-draft/publish/',
      '/v1/dev/components/seo/model/versions/v-9/publish/',
    ]);
  });

  it('publish with no draft says so, with exit 5', async () => {
    await h.seed();
    withVersions([PUBLISHED]);
    const { code, io } = await h.run(['collections', 'publish', 'blog']);
    expect(code).toBe(5);
    expect(errorOf(io).error.code).toBe('no_draft');
  });

  it('remove --dry-run --yes records the delete and sends nothing but reads', async () => {
    await h.seed();
    withVersions([PUBLISHED, DRAFT]);
    const { code, io } = await h.run([
      'fields',
      'remove',
      'blog',
      'meta.title',
      '--dry-run',
      '--yes',
      '--json',
    ]);
    expect(code).toBe(0);
    expect(h.mgmtSeen().every((r) => r.method === 'GET')).toBe(true);
    const out = JSON.parse(io.out());
    expect(out.requests).toHaveLength(1);
    expect(out.requests[0]).toMatchObject({ method: 'DELETE' });
    expect(out.requests[0].url).toContain('/versions/v-draft/schema/tree/field/?path=meta.title');
  });

  it('create and delete are aliases of add and remove', async () => {
    await h.seed();
    withVersions([PUBLISHED, DRAFT], (req) =>
      req.method === 'DELETE' ? { status: 204 } : { status: 201, body: { key: 'k' } },
    );
    expect(
      (await h.run(['fields', 'create', 'blog', '--data', '{"key":"k"}', '--json'])).code,
    ).toBe(0);
    expect((await h.run(['fields', 'delete', 'blog', 'k', '--yes', '--json'])).code).toBe(0);
    expect(
      h
        .mgmtSeen()
        .filter((r) => r.method !== 'GET')
        .map((r) => [r.method, r.path, r.query]),
    ).toEqual([
      ['POST', '/v1/dev/collections/blog/model/versions/v-draft/schema/tree/', ''],
      ['DELETE', '/v1/dev/collections/blog/model/versions/v-draft/schema/tree/field/', 'path=k'],
    ]);
  });

  it('component-fields address the component routes', async () => {
    await h.seed();
    withVersions([PUBLISHED, DRAFT], (req) =>
      req.method === 'GET' ? { status: 200, body: page([]) } : { status: 200, body: { key: 'k' } },
    );
    await h.run(['component-fields', 'list', 'seo', '--json']);
    await h.run(['component-fields', 'get', 'seo', 'k', '--json']);
    await h.run(['component-fields', 'add', 'seo', '--data', '{"key":"k"}', '--json']);
    await h.run(['component-fields', 'update', 'seo', 'k', '--data', '{"name":"K"}', '--json']);
    await h.run(['component-fields', 'remove', 'seo', 'k', '--yes', '--json']);
    expect(
      h
        .mgmtSeen()
        .filter((r) => !/\/model\/versions\/$/.test(r.path))
        .map((r) => [r.method, r.path, r.query]),
    ).toEqual([
      ['GET', '/v1/dev/components/seo/model/versions/v-pub/schema/tree/', ''],
      ['GET', '/v1/dev/components/seo/model/versions/v-pub/schema/tree/field/', 'path=k'],
      ['POST', '/v1/dev/components/seo/model/versions/v-draft/schema/tree/', ''],
      ['PUT', '/v1/dev/components/seo/model/versions/v-draft/schema/tree/field/', 'path=k'],
      ['DELETE', '/v1/dev/components/seo/model/versions/v-draft/schema/tree/field/', 'path=k'],
    ]);
  });
});

describe('one-time secrets', () => {
  const SECRET = 'ZmFrZS1zZWNyZXQta2V5LXRoYXQtaXMtbG9uZy1lbm91Z2gtdG8tbG9vay1saWtlLWJhc2U2NA==';
  const created = { key: 'k1', public_key: 'pub-1', secret_key: SECRET };

  it.each(['keys', 'flux-keys'])('%s create prints the secret in JSON, as is', async (noun) => {
    await h.seed();
    h.answer(() => ({ status: 201, body: created }));
    const { code, io } = await h.run([noun, 'create', '--data', '{"description":"x"}', '--json']);
    expect(code).toBe(0);
    expect(JSON.parse(io.out()).secret_key).toBe(SECRET);
  });

  it.each(['keys', 'flux-keys'])('%s create in table mode adds the notice', async (noun) => {
    await h.seed();
    h.answer(() => ({ status: 201, body: created }));
    const { code, io } = await h.run([noun, 'create', '--data', '{"description":"x"}']);
    expect(code).toBe(0);
    expect(io.out()).toContain(SECRET);
    expect(io.out()).toContain('Shown once; store it now.');
  });

  it('webhooks create prints the signing secret the SDK hides, with the notice', async () => {
    await h.seed();
    const whsec = 'whsec_only_shown_once_value';
    h.answer(() => ({ status: 201, body: { id: 'w1', url: 'https://x.test/h', secret: whsec } }));
    const json = await h.run([
      'webhooks',
      'create',
      '--data',
      '{"url":"https://x.test/h"}',
      '--json',
    ]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.io.out())).toMatchObject({ id: 'w1', secret: whsec });
    const table = await h.run(['webhooks', 'create', '--data', '{"url":"https://x.test/h"}']);
    expect(table.io.out()).toContain(whsec);
    expect(table.io.out()).toContain('Shown once; store it now.');
    h.answer(() => ({ status: 200, body: { id: 'w1', secret: whsec } }));
    const got = await h.run(['webhooks', 'get', 'w1', '--json']);
    expect(got.io.out()).not.toContain(whsec);
  });

  it('get and list mask a secret the server returns', async () => {
    await h.seed();
    h.answer(() => ({ status: 200, body: created }));
    const got = await h.run(['keys', 'get', 'k1', '--json']);
    expect(got.io.out()).not.toContain(SECRET);
    h.answer(() => ({ status: 200, body: page([created]) }));
    const listed = await h.run(['flux-keys', 'list', '--json']);
    expect(listed.io.out()).not.toContain(SECRET);
  });

  it('a dry-run create prints no secret and records the request', async () => {
    await h.seed();
    const { code, io } = await h.run([
      'keys',
      'create',
      '--data',
      '{"description":"x"}',
      '--dry-run',
      '--json',
    ]);
    expect(code).toBe(0);
    expect(JSON.parse(io.out()).requests[0].method).toBe('POST');
    expect(h.mgmtSeen()).toHaveLength(0);
  });
});

describe('the table', () => {
  it('names every row of the plan', () => {
    expect(resourceSpecs.map((s) => s.name)).toEqual([
      'orgs',
      'projects',
      'envs',
      'collections',
      'fields',
      'components',
      'component-fields',
      'locales',
      'apis',
      'roles',
      'flux-roles',
      'keys',
      'flux-keys',
      'webhooks',
      'resources',
    ]);
  });
});
