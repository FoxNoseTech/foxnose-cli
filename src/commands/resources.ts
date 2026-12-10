import type {
  ManagementClient,
  WebhookEndpointCreateRequest,
  WebhookEndpointUpdateRequest,
} from '@foxnose/sdk';
import { usageError } from '../output/errors.js';
import type { Ctx, ResourceSpec, Scope, VerbSpec } from './table.js';
import {
  publishVersion,
  readVersion,
  writeVersion,
  type SchemaKind,
  type VersionFlags,
} from './versions.js';

type Body = Record<string, unknown>;
type Call = (
  c: ManagementClient,
  ctx: Ctx,
  keys: string[],
  body: Body,
  flags: Record<string, unknown>,
) => Promise<unknown>;

const last = (keys: string[]): string => keys[keys.length - 1] as string;

const reads = (run: Call, over: Partial<VerbSpec> = {}): VerbSpec => ({
  run: (c, ctx, keys, body, flags) => run(c, ctx, keys, body as Body, flags ?? {}),
  writes: false,
  ...over,
});

const writes = (run: Call, over: Partial<VerbSpec> = {}): VerbSpec => ({
  run: (c, ctx, keys, body, flags) => run(c, ctx, keys, body as Body, flags ?? {}),
  writes: true,
  ...over,
});

/** A delete answers with nothing; the CLI answers with what it removed. */
const removes = (run: Call, over: Partial<VerbSpec> = {}): VerbSpec =>
  writes(
    async (c, ctx, keys, body, flags) => {
      await run(c, ctx, keys, body, flags);
      return { deleted: last(keys) };
    },
    { destructive: true, ...over },
  );

interface Crud {
  list: Call;
  get: Call;
  create: Call;
  update: Call;
  remove: Call;
}

/** The five verbs most resources have; `get`, `update` and `delete` take the resource key. */
function crud(sdk: Crud, keyName = 'key'): Record<string, VerbSpec> {
  const keys = [keyName];
  return {
    list: reads(sdk.list),
    get: reads(sdk.get, { keys }),
    create: writes(sdk.create, { body: true }),
    update: writes(sdk.update, { keys, body: true }),
    delete: removes(sdk.remove, { keys }),
  };
}

function resource(
  name: string,
  scope: Scope,
  verbs: Record<string, VerbSpec>,
  columns: string[],
  examples: string[],
  args: string[] = [],
): ResourceSpec {
  return { name, scope, args, verbs, columns, examples };
}

const VERSION_FLAGS = [
  '--version <key>  a schema version key, instead of the draft or published one',
];
const READ_FLAGS = [...VERSION_FLAGS, '--draft  read the draft version'];

/**
 * The field commands of a collection or a component. Reads go to the published version (or
 * the draft with `--draft`); writes go to the draft, which is created from the published
 * version when there is none.
 */
function fieldVerbs(kind: SchemaKind): Record<string, VerbSpec> {
  const versionOf = (flags: Record<string, unknown>): VersionFlags => ({
    version: flags.version as string | undefined,
    draft: flags.draft === true,
  });
  const collection = kind === 'collection';
  const list: Call = async (c, ctx, [owner], _b, flags) =>
    collection
      ? c.listCollectionFields(
          owner as string,
          await readVersion(c, kind, owner as string, versionOf(flags), ctx.apiUrl),
        )
      : c.listComponentFields(
          owner as string,
          await readVersion(c, kind, owner as string, versionOf(flags), ctx.apiUrl),
        );
  const get: Call = async (c, ctx, [owner, path], _b, flags) => {
    const version = await readVersion(c, kind, owner as string, versionOf(flags), ctx.apiUrl);
    return collection
      ? c.getCollectionField(owner as string, version, path as string)
      : c.getComponentField(owner as string, version, path as string);
  };
  const draftOf = (c: ManagementClient, ctx: Ctx, owner: string, flags: Record<string, unknown>) =>
    writeVersion(c, kind, owner, versionOf(flags), ctx.apiUrl);
  const add: Call = async (c, ctx, [owner], body, flags) => {
    const version = await draftOf(c, ctx, owner as string, flags);
    return collection
      ? c.createCollectionField(owner as string, version, body)
      : c.createComponentField(owner as string, version, body);
  };
  const update: Call = async (c, ctx, [owner, path], body, flags) => {
    const version = await draftOf(c, ctx, owner as string, flags);
    return collection
      ? c.updateCollectionField(owner as string, version, path as string, body)
      : c.updateComponentField(owner as string, version, path as string, body);
  };
  const remove: Call = async (c, ctx, [owner, path], _b, flags) => {
    const version = await draftOf(c, ctx, owner as string, flags);
    return collection
      ? c.deleteCollectionField(owner as string, version, path as string)
      : c.deleteComponentField(owner as string, version, path as string);
  };
  return {
    list: reads(list, { extraFlags: READ_FLAGS }),
    get: reads(get, { keys: ['path'], extraFlags: READ_FLAGS }),
    add: writes(add, { aliases: ['create'], body: true, extraFlags: VERSION_FLAGS }),
    update: writes(update, { keys: ['path'], body: true, extraFlags: VERSION_FLAGS }),
    remove: removes(remove, { aliases: ['delete'], keys: ['path'], extraFlags: VERSION_FLAGS }),
  };
}

function publishVerb(kind: SchemaKind): VerbSpec {
  return writes(
    (c, ctx, [key], _b, flags) =>
      publishVersion(
        c,
        kind,
        key as string,
        { version: flags.version as string | undefined },
        ctx.apiUrl,
      ),
    { keys: ['key'], extraFlags: ['--version <key>  publish this version instead of the draft'] },
  );
}

const first = (keys: string[]): string => keys[0] as string;

export const resourceSpecs: ResourceSpec[] = [
  resource(
    'orgs',
    'none',
    {
      get: reads((c, ctx) => c.getOrganization(ctx.org)),
      update: writes((c, ctx, _k, body) => c.updateOrganization(ctx.org, body), { body: true }),
    },
    ['key', 'name', 'legal_name', 'created_at'],
    ['foxnose orgs get --org my-org'],
  ),
  resource(
    'projects',
    'org',
    crud({
      list: (c, ctx) => c.listProjects(ctx.org),
      get: (c, ctx, k) => c.getProject(ctx.org, first(k)),
      create: (c, ctx, _k, body) => c.createProject(ctx.org, body),
      update: (c, ctx, k, body) => c.updateProject(ctx.org, first(k), body),
      remove: (c, ctx, k) => c.deleteProject(ctx.org, first(k)),
    }),
    ['key', 'name', 'region', 'created_at'],
    ['foxnose projects list', 'foxnose projects create --data \'{"name": "Docs"}\''],
  ),
  resource(
    'envs',
    'project',
    crud({
      list: (c, ctx) => c.listEnvironments(ctx.org, ctx.project),
      get: (c, ctx, k) => c.getEnvironment(ctx.org, ctx.project, first(k)),
      create: (c, ctx, _k, body) => c.createEnvironment(ctx.org, ctx.project, body),
      update: (c, ctx, k, body) => c.updateEnvironment(ctx.org, ctx.project, first(k), body),
      remove: (c, ctx, k) => c.deleteEnvironment(ctx.org, ctx.project, first(k)),
    }),
    ['key', 'name', 'host', 'is_enabled'],
    ['foxnose envs list --project my-project'],
  ),
  resource(
    'collections',
    'env',
    {
      ...crud({
        list: (c) => c.listCollections(),
        get: (c, _x, k) => c.getCollection(first(k)),
        create: (c, _x, _k, body) => c.createCollection(body),
        update: (c, _x, k, body) => c.updateCollection(first(k), body),
        remove: (c, _x, k) => c.deleteCollection(first(k)),
      }),
      publish: publishVerb('collection'),
    },
    ['key', 'name', 'path', 'mode', 'created_at'],
    ['foxnose collections list', 'foxnose collections publish blog'],
  ),
  resource(
    'fields',
    'env',
    fieldVerbs('collection'),
    ['path', 'name', 'type', 'key'],
    [
      'foxnose fields list blog',
      'foxnose fields add blog --data \'{"key": "title", "name": "Title", "type": "string"}\' --dry-run',
    ],
    ['collection'],
  ),
  resource(
    'components',
    'env',
    {
      ...crud({
        list: (c) => c.listComponents(),
        get: (c, _x, k) => c.getComponent(first(k)),
        create: (c, _x, _k, body) => c.createComponent(body),
        update: (c, _x, k, body) => c.updateComponent(first(k), body),
        remove: (c, _x, k) => c.deleteComponent(first(k)),
      }),
      publish: publishVerb('component'),
    },
    ['key', 'name', 'description', 'created_at'],
    ['foxnose components list'],
  ),
  resource(
    'component-fields',
    'env',
    fieldVerbs('component'),
    ['path', 'name', 'type', 'key'],
    ['foxnose component-fields list seo'],
    ['component'],
  ),
  resource(
    'locales',
    'env',
    crud(
      {
        list: (c) => c.listLocales(),
        get: (c, _x, k) => c.getLocale(first(k)),
        create: (c, _x, _k, body) => c.createLocale(body),
        update: (c, _x, k, body) => c.updateLocale(first(k), body),
        remove: (c, _x, k) => c.deleteLocale(first(k)),
      },
      'code',
    ),
    ['code', 'name', 'is_default'],
    ['foxnose locales list --env my-env'],
  ),
  resource(
    'apis',
    'env',
    crud({
      list: (c) => c.listApis(),
      get: (c, _x, k) => c.getApi(first(k)),
      create: (c, _x, _k, body) => c.createApi(body),
      update: (c, _x, k, body) => c.updateApi(first(k), body),
      remove: (c, _x, k) => c.deleteApi(first(k)),
    }),
    ['key', 'name', 'prefix', 'version', 'is_auth_required'],
    ['foxnose apis list'],
  ),
  resource(
    'roles',
    'env',
    crud({
      list: (c) => c.listManagementRoles(),
      get: (c, _x, k) => c.getManagementRole(first(k)),
      create: (c, _x, _k, body) => c.createManagementRole(body),
      update: (c, _x, k, body) => c.updateManagementRole(first(k), body),
      remove: (c, _x, k) => c.deleteManagementRole(first(k)),
    }),
    ['key', 'name', 'full_access', 'description'],
    ['foxnose roles list'],
  ),
  resource(
    'flux-roles',
    'env',
    crud({
      list: (c) => c.listFluxRoles(),
      get: (c, _x, k) => c.getFluxRole(first(k)),
      create: (c, _x, _k, body) => c.createFluxRole(body),
      update: (c, _x, k, body) => c.updateFluxRole(first(k), body),
      remove: (c, _x, k) => c.deleteFluxRole(first(k)),
    }),
    ['key', 'name', 'full_access', 'description'],
    ['foxnose flux-roles list'],
  ),
  resource(
    'keys',
    'env',
    withSecret(
      crud({
        list: (c) => c.listManagementApiKeys(),
        get: (c, _x, k) => c.getManagementApiKey(first(k)),
        create: (c, _x, _k, body) => c.createManagementApiKey(body),
        update: (c, _x, k, body) => c.updateManagementApiKey(first(k), body),
        remove: (c, _x, k) => c.deleteManagementApiKey(first(k)),
      }),
    ),
    ['key', 'public_key', 'role', 'description'],
    ['foxnose keys create --data \'{"description": "CI", "role": "admin"}\''],
  ),
  resource(
    'flux-keys',
    'env',
    withSecret(
      crud({
        list: (c) => c.listFluxApiKeys(),
        get: (c, _x, k) => c.getFluxApiKey(first(k)),
        create: (c, _x, _k, body) => c.createFluxApiKey(body),
        update: (c, _x, k, body) => c.updateFluxApiKey(first(k), body),
        remove: (c, _x, k) => c.deleteFluxApiKey(first(k)),
      }),
    ),
    ['key', 'public_key', 'role', 'description'],
    ['foxnose flux-keys create --data \'{"description": "Website"}\''],
  ),
  resource(
    'webhooks',
    'env',
    withSecret(
      crud(
        {
          list: (c) => c.listWebhookEndpoints(),
          get: (c, _x, k) => c.getWebhookEndpoint(first(k)),
          create: async (c, _x, _k, body) => {
            const created = await c.createWebhookEndpoint(
              body as unknown as WebhookEndpointCreateRequest,
            );
            // The SDK keeps the signing secret out of enumeration; this is the one time it is shown.
            return { ...created, secret: created.secret };
          },
          update: (c, _x, k, body) =>
            c.updateWebhookEndpoint(first(k), body as WebhookEndpointUpdateRequest),
          remove: (c, _x, k) => c.deleteWebhookEndpoint(first(k)),
        },
        'id',
      ),
    ),
    ['id', 'url', 'status', 'event_types'],
    ['foxnose webhooks list'],
  ),
  resource(
    'resources',
    'env',
    {
      list: reads((c, _x, k) => c.listResources(first(k))),
      get: reads((c, _x, k) => c.getResource(first(k), k[1] as string), { keys: ['key'] }),
      create: writes(
        (c, _x, k, body, flags) =>
          c.createResource(
            first(k),
            body,
            typeof flags.externalId === 'string' ? { externalId: flags.externalId } : undefined,
          ),
        { body: true, extraFlags: ['--external-id <id>  an identifier from another system'] },
      ),
      update: writes((c, _x, k, body) => c.updateResource(first(k), k[1] as string, body), {
        keys: ['key'],
        body: true,
      }),
      delete: removes((c, _x, k) => c.deleteResource(first(k), k[1] as string), { keys: ['key'] }),
      upsert: writes(
        (c, _x, k, body, flags) => {
          if (typeof flags.externalId !== 'string' || flags.externalId === '') {
            throw usageError('resources upsert needs --external-id <id>');
          }
          return c.upsertResource(first(k), body, { externalId: flags.externalId });
        },
        { body: true, extraFlags: ['--external-id <id>  the identifier to create or update by'] },
      ),
    },
    ['key', 'name', 'external_id', 'current_revision', 'created_at'],
    ['foxnose resources list blog --limit 20'],
    ['collection'],
  ),
];

/** `create` prints the secret the server returns once. */
function withSecret(verbs: Record<string, VerbSpec>): Record<string, VerbSpec> {
  return { ...verbs, create: { ...(verbs.create as VerbSpec), oneTimeSecret: true } };
}
