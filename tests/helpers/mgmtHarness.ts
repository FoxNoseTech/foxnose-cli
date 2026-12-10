import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apiCommand } from '../../src/commands/api.js';
import { exportCommand } from '../../src/commands/export.js';
import { resourceSpecs } from '../../src/commands/resources.js';
import { resourceCommands } from '../../src/commands/table.js';
import type { Io } from '../../src/io.js';
import { main } from '../../src/main.js';
import { testIo, type TestIo } from '../helpers.js';
import type { MgmtReply, MgmtRequest, SeenRequest } from './mockCore.js';
import { harness, type Harness } from './sessionHarness.js';

export interface MgmtHarness extends Harness {
  cwd: string;
  /** Runs the resource commands with env, project and org already resolvable. */
  run(
    args: string[],
    opts?: {
      env?: Record<string, string>;
      io?: Partial<Pick<Io, 'stdin'>>;
      fetchImpl?: typeof fetch;
    },
  ): Promise<{ code: number; io: TestIo }>;
  /** The management-API requests the mock saw, in order. */
  mgmtSeen(): SeenRequest[];
  /** The mock answers every management request with `reply`, except version lists. */
  answer(reply: (req: MgmtRequest) => MgmtReply | undefined): void;
  teardown(): Promise<void>;
}

export const isMgmt = (r: SeenRequest) =>
  r.path.startsWith('/v1/') || r.path.startsWith('/organizations/');

export const page = <T>(results: T[], next: string | null = null) => ({
  count: results.length,
  next,
  previous: null,
  results,
});

export async function mgmtHarness(): Promise<MgmtHarness> {
  const h = await harness();
  const cwd = mkdtempSync(join(tmpdir(), 'fx-res-'));
  return {
    ...h,
    cwd,
    async run(args, opts = {}) {
      const io = testIo({
        env: { ...h.env, FOXNOSE_ENV: 'dev', FOXNOSE_PROJECT: 'proj', ...opts.env },
      });
      if (opts.io?.stdin) io.stdin = opts.io.stdin;
      const deps = { cwd, lockOptions: { pollMs: 10 }, fetchImpl: opts.fetchImpl };
      const commands = [
        resourceCommands(resourceSpecs, deps),
        apiCommand(deps),
        exportCommand(deps),
      ];
      const code = await main(args, io, { commands });
      return { code, io };
    },
    mgmtSeen: () => h.core.seen.filter(isMgmt),
    answer(reply) {
      h.core.mgmt = reply;
    },
    async teardown() {
      await h.cleanup();
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

/** A server that only counts what reaches it: the off-origin host a hostile link points at. */
export async function countingServer(): Promise<{
  origin: string;
  hits: () => number;
  stop(): Promise<void>;
}> {
  let hits = 0;
  const server: Server = createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"results":[],"next":null}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    hits: () => hits,
    async stop() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Parses the error document the CLI writes last on stderr. */
export function errorOf(io: { err(): string }) {
  const lines = io.err().trim().split('\n');
  return JSON.parse(lines[lines.length - 1] as string);
}

export const version = (
  key: string,
  over: Partial<{
    version_number: number | null;
    published_at: string | null;
    archived_at: string | null;
    created_at: string;
  }> = {},
) => ({
  key,
  name: key,
  description: null,
  version_number: 1,
  created_at: '2026-01-01T00:00:00Z',
  published_at: null,
  archived_at: null,
  ...over,
});
