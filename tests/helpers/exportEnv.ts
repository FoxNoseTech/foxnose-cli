import type { MgmtReply, MgmtRequest } from './mockCore.js';

/** One field of core's schema tree, with every property core sends. */
const field = (
  path: string,
  type: string,
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  key: `fk-${path}`,
  name: path.split('.').pop(),
  description: null,
  path,
  parent: path.includes('.') ? path.slice(0, path.lastIndexOf('.')) : null,
  type,
  meta: {},
  json_schema: null,
  required: false,
  nullable: false,
  multiple: false,
  localizable: false,
  searchable: false,
  private: false,
  vectorizable: false,
  ...over,
});

const ver = (key: string, n: number, published: string | null, archived: string | null = null) => ({
  key,
  name: key,
  description: null,
  version_number: n,
  created_at: `2026-01-0${n}T00:00:00Z`,
  published_at: published,
  archived_at: archived,
});

/**
 * The shape core sends: every collection has `path` (its dotted path), and `parent` is the
 * dotted path of the parent collection (core's FolderSerializer derives both from the
 * instance path), not a key.
 */
const collectionRow = (key: string, path: string, over: Record<string, unknown> = {}) => ({
  key,
  name: path,
  alias: path.split('.').pop(),
  content_type: 'folder',
  strict_reference: false,
  created_at: '2026-01-01T00:00:00Z',
  parent: path.includes('.') ? path.slice(0, path.lastIndexOf('.')) : null,
  mode: 'collection',
  path,
  ...over,
});

const attachment = (folder: string, over: Record<string, unknown> = {}) => ({
  folder,
  api: 'public',
  path: `public/${folder}`,
  allowed_methods: ['GET', 'POST'],
  description_get_one: 'One',
  description_get_many: 'Many',
  description_search: 'Search',
  description_schema: 'Schema',
  created_at: '2026-01-01T00:00:00Z',
  unscoped_levels: [0],
  unscoped_ancestors: ['0b6c0f2e-0000-4000-8000-000000000000'],
  expose_owner: false,
  flat_route: { level: 0, path: '/x' },
  flat_routes: [{ level: 0, retained_ancestors: 0, path: '/x' }],
  ...over,
});

export const COMPONENTS = [
  {
    key: 'unused',
    name: 'Unused',
    description: null,
    environment: 'dev',
    content_type: 'c',
    created_at: 'x',
  },
  {
    key: 'seo',
    name: 'SEO',
    description: 'Search fields',
    environment: 'dev',
    content_type: 'c',
    created_at: 'x',
  },
];

export const COLLECTIONS = [
  collectionRow('c-blog', 'blog', { name: 'Blog' }),
  collectionRow('c-posts', 'blog.posts', { name: 'Posts', strict_reference: true }),
  collectionRow('c-drafts', 'drafts', { name: 'Drafts', mode: null }),
];

const VERSIONS: Record<string, ReturnType<typeof ver>[]> = {
  seo: [ver('seo-v1', 1, '2026-01-02T00:00:00Z')],
  unused: [ver('u-v1', 1, '2026-01-02T00:00:00Z')],
  'c-blog': [ver('b-v1', 1, '2026-01-02T00:00:00Z')],
  'c-posts': [
    ver('p-v1', 1, '2026-01-02T00:00:00Z'),
    ver('p-v2', 2, '2026-02-02T00:00:00Z'),
    ver('p-v3', 3, null),
  ],
  'c-drafts': [ver('d-v1', 1, null)],
};

const FIELDS: Record<string, Record<string, unknown>[]> = {
  'seo-v1': [field('title', 'string', { required: true })],
  'u-v1': [field('note', 'text')],
  'b-v1': [field('headline', 'string')],
  'p-v1': [field('oldfield', 'string')],
  'p-v2': [
    field('meta', 'object', { meta: { collapsed: true, order: ['title'] } }),
    field('meta.title', 'string', { required: true, meta: { max_length: 120 } }),
    field('body', 'json', {
      json_schema: {
        type: 'object',
        properties: { blocks: { type: 'array' } },
        required: ['blocks'],
      },
    }),
    field('seo', 'nested', {
      meta: { component: 'seo', component_version: 'seo-v1', auto_update: false },
    }),
  ],
  'p-v3': [field('draftfield', 'string')],
  'd-v1': [field('draftonly', 'string')],
};

export const API = {
  key: 'public',
  name: 'Public',
  prefix: 'public',
  description: 'The public API',
  environment: 'dev',
  version: 'v1',
  is_auth_required: false,
  mcp_enabled: true,
  router_introspection_enabled: false,
  cors_origins: ['https://a.example', 'https://b.example'],
  trust_delivery: 'strict',
  created_at: '2026-01-01T00:00:00Z',
  path: 'public',
};

const ATTACHMENTS = [
  attachment('c-posts', { allowed_methods: ['GET'] }),
  attachment('c-blog', { description_search: '' }),
];

export const LOCALES = [
  { name: 'German', code: 'de', environment: 'dev', is_default: false, created_at: 'x' },
  { name: 'English', code: 'en', environment: 'dev', is_default: true, created_at: 'x' },
];

/** The same data with every object's keys reversed, at every depth. */
function scramble(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scramble);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .reverse()
        .map(([k, v]) => [k, scramble(v)]),
    );
  }
  return value;
}

/** Serves the environment above, in pages of two; `shuffled` reverses every list and key order. */
export function exportEnv(shuffled: boolean) {
  const order = <T>(items: T[]): T[] => (shuffled ? [...items].reverse() : items);
  const paged = (req: MgmtRequest, items: unknown[]): MgmtReply => {
    const all = order(items);
    const second = req.query.get('page') === '2';
    const slice = second ? all.slice(2) : all.slice(0, 2);
    const next = !second && all.length > 2 ? `${req.path}?page=2` : null;
    return {
      status: 200,
      body: scramble({ count: all.length, next, previous: null, results: slice }),
    } as MgmtReply;
  };
  return (req: MgmtRequest): MgmtReply | undefined => {
    if (req.method !== 'GET') return { status: 405 };
    let m: RegExpMatchArray | null;
    if (req.path === '/v1/dev/components/') return paged(req, COMPONENTS);
    if (req.path === '/v1/dev/collections/tree/') return paged(req, COLLECTIONS);
    if (req.path === '/v1/dev/locales/') return { status: 200, body: scramble(order(LOCALES)) };
    if (req.path === '/v1/dev/api/') return paged(req, [API]);
    if ((m = req.path.match(/^\/v1\/dev\/api\/([^/]+)\/collections\/$/))) {
      return paged(req, m[1] === 'public' ? ATTACHMENTS : []);
    }
    if (
      (m = req.path.match(/^\/v1\/dev\/(?:components|collections)\/([^/]+)\/model\/versions\/$/))
    ) {
      return paged(req, VERSIONS[m[1] as string] ?? []);
    }
    if ((m = req.path.match(/\/model\/versions\/([^/]+)\/schema\/tree\/$/))) {
      return paged(req, FIELDS[m[1] as string] ?? []);
    }
    return { status: 404, body: { error_code: 'not_found', message: req.path } };
  };
}
