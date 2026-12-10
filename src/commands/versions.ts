import type { ManagementClient, SchemaVersionSummary } from '@foxnose/sdk';
import { cliErrors } from '../auth/credentials.js';
import { CliError, EXIT } from '../output/errors.js';
import { collect } from '../sdk/paginate.js';

/** Collections and components keep their fields in versions; both work the same way. */
export type SchemaKind = 'collection' | 'component';

export interface VersionFlags {
  /** An explicit version key. */
  version?: string;
  /** Read the draft instead of the published version. */
  draft?: boolean;
}

type Row = Pick<
  SchemaVersionSummary,
  'key' | 'version_number' | 'created_at' | 'published_at' | 'archived_at'
>;

interface Ops {
  list(c: ManagementClient, key: string): Promise<unknown>;
  create(
    c: ManagementClient,
    key: string,
    payload: Record<string, unknown>,
    copyFrom?: string,
  ): Promise<SchemaVersionSummary>;
  publish(c: ManagementClient, key: string, version: string): Promise<SchemaVersionSummary>;
}

const OPS: Record<SchemaKind, Ops> = {
  collection: {
    list: (c, key) => c.listCollectionVersions(key),
    create: (c, key, payload, copyFrom) =>
      c.createCollectionVersion(key, payload, copyFrom ? { copyFrom } : undefined),
    publish: (c, key, version) => c.publishCollectionVersion(key, version),
  },
  component: {
    list: (c, key) => c.listComponentVersions(key),
    create: (c, key, payload, copyFrom) =>
      c.createComponentVersion(key, payload, copyFrom ? { copyFrom } : undefined),
    publish: (c, key, version) => c.publishComponentVersion(key, version),
  },
};

/** Newest first: the highest version number, then the latest creation time. */
function newest(rows: Row[]): Row | undefined {
  return [...rows].sort(
    (a, b) =>
      (b.version_number ?? -Infinity) - (a.version_number ?? -Infinity) ||
      Date.parse(b.created_at) - Date.parse(a.created_at),
  )[0];
}

/**
 * The draft is the newest version that is neither published nor archived; the published
 * version is the newest one that is published and not archived.
 */
export function selectVersions(rows: Row[]): { draft?: Row; published?: Row } {
  const live = rows.filter((r) => r.archived_at === null || r.archived_at === undefined);
  return {
    draft: newest(live.filter((r) => r.published_at === null || r.published_at === undefined)),
    published: newest(live.filter((r) => r.published_at !== null && r.published_at !== undefined)),
  };
}

/** Every version of a collection or component, across all pages. */
export async function listVersions(
  c: ManagementClient,
  kind: SchemaKind,
  key: string,
  apiOrigin: string,
): Promise<Row[]> {
  const first = (await OPS[kind].list(c, key)) as Row[];
  return (await collect(c, first, Infinity, { apiOrigin, errors: cliErrors })).results;
}

function missing(message: string, code: string): CliError {
  return new CliError(message, { exitCode: EXIT.notFound, code });
}

/** The version a read goes to: `--version`, else the draft with `--draft`, else the published one. */
export async function readVersion(
  c: ManagementClient,
  kind: SchemaKind,
  key: string,
  flags: VersionFlags,
  apiOrigin: string,
): Promise<string> {
  if (flags.version) return flags.version;
  const { draft, published } = selectVersions(await listVersions(c, kind, key, apiOrigin));
  if (flags.draft) {
    if (!draft) throw missing(`${key} has no draft version`, 'no_draft');
    return draft.key;
  }
  if (!published) {
    throw missing(
      `${key} has no published version. Pass --draft to read the draft.`,
      'no_published_version',
    );
  }
  return published.key;
}

/**
 * The version a write goes to: `--version`, else the draft. With no draft one is created,
 * copied from the published version so the existing fields carry over.
 */
export async function writeVersion(
  c: ManagementClient,
  kind: SchemaKind,
  key: string,
  flags: VersionFlags,
  apiOrigin: string,
): Promise<string> {
  if (flags.version) return flags.version;
  const { draft, published } = selectVersions(await listVersions(c, kind, key, apiOrigin));
  if (draft) return draft.key;
  return (await OPS[kind].create(c, key, {}, published?.key)).key;
}

/** Publishes `--version`, or else the draft. */
export async function publishVersion(
  c: ManagementClient,
  kind: SchemaKind,
  key: string,
  flags: VersionFlags,
  apiOrigin: string,
): Promise<SchemaVersionSummary> {
  let version = flags.version;
  if (!version) {
    const { draft } = selectVersions(await listVersions(c, kind, key, apiOrigin));
    if (!draft) throw missing(`${key} has no draft version to publish`, 'no_draft');
    version = draft.key;
  }
  return OPS[kind].publish(c, key, version);
}
