import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Command } from 'commander';
import type { ManagementClient } from '@foxnose/sdk';
import { stringify } from 'yaml';
import { cliErrors } from '../auth/credentials.js';
import type { Io } from '../io.js';
import { usageError } from '../output/errors.js';
import { wantsJson } from '../output/render.js';
import { collect, type Page } from '../sdk/paginate.js';
import { canonical } from '../util/canonical.js';
import type { CommandRegistrar } from './index.js';
import { declareMeta } from './meta.js';
import { withManagementClient } from './runner.js';
import { resolveCommandContext, type SessionCommandDeps } from './shared.js';
import { listVersions, selectVersions, type SchemaKind } from './versions.js';

type Row = Record<string, unknown>;

/** The properties of an API that the file carries; anything else is dropped. */
const API_KEYS = [
  'name',
  'prefix',
  'description',
  'version',
  'is_auth_required',
  'mcp_enabled',
  'router_introspection_enabled',
  'cors_origins',
  'trust_delivery',
];

/** The properties of an API's attachment of a collection that the file carries. */
const ATTACHMENT_KEYS = [
  'allowed_methods',
  'description_get_one',
  'description_get_many',
  'description_search',
  'description_schema',
];

function pick(row: Row, keys: string[]): Row {
  const out: Row = {};
  for (const key of keys) if (row[key] !== undefined) out[key] = row[key];
  return out;
}

const present = (value: unknown) => value !== undefined && value !== null;

/** A field as the file holds it: core's object without its identity, which the path carries. */
function stripField(field: Row): Row {
  const { key: _key, path: _path, parent: _parent, ...rest } = field;
  void _key;
  void _path;
  void _parent;
  return rest;
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export interface ExportFlags {
  collections?: string;
  format?: string;
  output?: string;
  json?: boolean;
  org?: string;
  project?: string;
  env?: string;
  apiUrl?: string;
}

/** Reads the environment's schema through `client` into the export document (format 1). */
export async function buildExport(
  client: ManagementClient,
  apiOrigin: string,
  only?: string[],
): Promise<Row> {
  const all = async <T>(first: unknown): Promise<T[]> =>
    (await collect<T>(client, first as T[] | Page<T>, Infinity, { apiOrigin, errors: cliErrors }))
      .results;

  /** Fields of the published version, keyed by path; none when nothing is published. */
  const fieldsOf = async (kind: SchemaKind, key: string) => {
    const { published } = selectVersions(await listVersions(client, kind, key, apiOrigin));
    if (!published) return { fields: {} as Row, published: false };
    const first =
      kind === 'collection'
        ? await client.listCollectionFields(key, published.key)
        : await client.listComponentFields(key, published.key);
    const fields: Row = {};
    for (const field of await all<Row>(first)) fields[field.path as string] = stripField(field);
    return { fields, published: true };
  };

  const collections = await all<Row>(await client.listCollections());
  const pathOf = (c: Row): string =>
    (c.path as string | null | undefined) ??
    (present(c.parent) ? `${c.parent as string}.${c.alias as string}` : (c.alias as string));
  const pathByKey = new Map(collections.map((c) => [c.key as string, pathOf(c)]));
  if (only) {
    const known = new Set(pathByKey.values());
    const unknown = only.filter((p) => !known.has(p));
    if (unknown.length > 0) throw usageError(`Unknown collection: ${unknown.join(', ')}`);
  }
  const chosen = collections.filter((c) => !only || only.includes(pathOf(c)));

  const collectionDocs: Row = {};
  const wanted = new Set<string>();
  const referenced = (fields: Row) => {
    for (const field of Object.values(fields)) {
      const component = ((field as Row).meta as Row | undefined)?.component;
      if (typeof component === 'string') wanted.add(component);
    }
  };
  for (const c of chosen) {
    const { fields, published } = await fieldsOf('collection', c.key as string);
    referenced(fields);
    const doc: Row = { name: c.name, fields };
    if (present(c.mode)) doc.mode = c.mode;
    if (present(c.strict_reference)) doc.strict_reference = c.strict_reference;
    if (!published) doc.published = false;
    collectionDocs[pathOf(c)] = doc;
  }

  const componentDocs: Row = {};
  const components = await all<Row>(await client.listComponents());
  const done = new Set<string>();
  // With a collection filter the components are the ones the chosen collections nest, and the
  // ones those nest in turn.
  for (let progress = true; progress;) {
    progress = false;
    for (const comp of components) {
      const key = comp.key as string;
      if ((only && !wanted.has(key)) || done.has(key)) continue;
      done.add(key);
      progress = true;
      const { fields, published } = await fieldsOf('component', key);
      referenced(fields);
      const doc: Row = { name: comp.name, fields };
      if (present(comp.description)) doc.description = comp.description;
      if (!published) doc.published = false;
      componentDocs[key] = doc;
    }
  }

  const locales = (await all<Row>(await client.listLocales()))
    .map((l) => ({ code: l.code, name: l.name, is_default: l.is_default }))
    .sort((a, b) => byText(a.code as string, b.code as string));

  const apiDocs: Row = {};
  for (const api of await all<Row>(await client.listApis())) {
    const attachments = (await all<Row>(await client.listApiCollections(api.key as string)))
      .map((a) => ({
        collection: pathByKey.get(a.folder as string) ?? (a.folder as string),
        ...pick(a, ATTACHMENT_KEYS),
      }))
      .filter((a) => !only || only.includes(a.collection))
      .sort((a, b) => byText(a.collection, b.collection));
    if (only && attachments.length === 0) continue;
    apiDocs[api.key as string] = { ...pick(api, API_KEYS), collections: attachments };
  }

  return {
    version: 1,
    components: componentDocs,
    collections: collectionDocs,
    locales,
    apis: apiDocs,
  };
}

export async function runExport(
  flags: ExportFlags,
  io: Io,
  deps: SessionCommandDeps = {},
): Promise<void> {
  const format = flags.format ?? (wantsJson(flags, io.env) ? 'json' : 'yaml');
  if (format !== 'yaml' && format !== 'json') throw usageError('--format must be yaml or json');
  const only = flags.collections
    ?.split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  const base = resolveCommandContext(
    { org: flags.org, project: flags.project, env: flags.env, apiUrl: flags.apiUrl },
    io,
    deps,
  );
  if (!base.env)
    throw usageError('No environment. Pass --env, set FOXNOSE_ENV, or run foxnose link.');
  const env = base.env;

  const doc = await withManagementClient(
    io,
    deps,
    { apiUrl: base.apiUrl, profileId: base.profileId, environmentKey: env, dryRun: false },
    (client, _recorded, retry) => retry(() => buildExport(client, base.apiUrl, only)),
  );
  const sorted = canonical(doc);
  // Not redacted: a schema holds no secrets, and a field may be named like one.
  const text =
    format === 'json'
      ? `${JSON.stringify(sorted, null, 2)}\n`
      : stringify(sorted, { sortMapEntries: true, lineWidth: 0 });
  if (flags.output) writeFileSync(resolve(deps.cwd ?? process.cwd(), flags.output), text);
  else io.stdout.write(text);
}

export function exportCommand(deps: SessionCommandDeps = {}): CommandRegistrar {
  return (program: Command, io: Io) => {
    declareMeta(program.command('export'), {
      writes: false,
      destructive: false,
      notes: 'With -o it writes the file, replacing one that exists.',
    })
      .description('write the schema of an environment as YAML or JSON')
      .option('--collections <paths>', 'only these collections (dotted paths, comma separated)')
      .option('--format <format>', 'yaml or json (default yaml; json with --json)')
      .option('-o, --output <file>', 'write to a file instead of standard output')
      .option('--org <key>', 'organization')
      .option('--project <key>', 'project')
      .option('--env <key>', 'environment')
      .option('--api-url <url>', 'API origin')
      .addHelpText(
        'after',
        '\nExamples:\n  foxnose export --env my-env -o schema.yaml\n  foxnose export --collections blog.posts --format json',
      )
      .action(async (flags: ExportFlags, cmd: Command) => {
        await runExport({ ...flags, json: cmd.optsWithGlobals().json === true }, io, deps);
      });
  };
}
