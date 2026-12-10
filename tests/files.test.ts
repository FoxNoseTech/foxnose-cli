import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findLinkFile, updateJsonFile } from '../src/config/files.js';
import { configDir } from '../src/config/paths.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fx-files-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const posix = process.platform !== 'win32';
const mode = (p: string) => statSync(p).mode & 0o777;

describe('updateJsonFile', () => {
  it('creates the file with the requested mode and leaves no temp files', async () => {
    const path = join(dir, 'sub', 'a.json');
    await updateJsonFile<{ n: number }>(path, 0o600, () => ({ n: 1 }));
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ n: 1 });
    if (posix) {
      expect(mode(path)).toBe(0o600);
      expect(mode(join(dir, 'sub'))).toBe(0o700);
    }
    expect(readdirSync(join(dir, 'sub'))).toEqual(['a.json']);
  });

  it('passes the current value and tightens a wider existing file', async () => {
    const path = join(dir, 'a.json');
    writeFileSync(path, '{"n":1}', { mode: 0o644 });
    const seen: unknown[] = [];
    await updateJsonFile<{ n: number }>(path, 0o600, (cur) => {
      seen.push(cur);
      return { n: 2 };
    });
    expect(seen).toEqual([{ n: 1 }]);
    if (posix) expect(mode(path)).toBe(0o600);
  });

  it('serialises concurrent updates in one process', async () => {
    const path = join(dir, 'a.json');
    await Promise.all(
      ['a', 'b', 'c', 'd'].map((k) =>
        updateJsonFile<Record<string, number>>(path, 0o600, (cur) => ({ ...cur, [k]: 1 })),
      ),
    );
    expect(Object.keys(JSON.parse(readFileSync(path, 'utf8'))).sort()).toEqual([
      'a',
      'b',
      'c',
      'd',
    ]);
  });

  it('keeps every write from separate processes', async () => {
    const out = join(dir, 'writer.mjs');
    await build({
      entryPoints: ['tests/fixtures/updateWriter.ts'],
      outfile: out,
      bundle: true,
      platform: 'node',
      format: 'esm',
      logLevel: 'silent',
    });
    const path = join(dir, 'shared.json');
    const keys = ['p1', 'p2', 'p3', 'p4', 'p5'];
    const codes = await Promise.all(
      keys.map(
        (k) =>
          new Promise<number | null>((resolve) =>
            spawn(process.execPath, [out, path, k], {
              stdio: 'inherit',
              env: { ...process.env, FOXNOSE_CONFIG_DIR: dir },
            }).on('close', resolve),
          ),
      ),
    );
    expect(codes).toEqual(keys.map(() => 0));
    expect(Object.keys(JSON.parse(readFileSync(path, 'utf8'))).sort()).toEqual(keys);
  });

  it('moves a corrupt file aside and fails with exit 1 instead of overwriting it', async () => {
    const path = join(dir, 'credentials.json');
    writeFileSync(path, '{not json');
    await expect(updateJsonFile(path, 0o600, () => ({}))).rejects.toMatchObject({ exitCode: 1 });
    expect(existsSync(path)).toBe(false);
    const moved = readdirSync(dir).filter((f) => f.startsWith('credentials.json.corrupt-'));
    expect(moved).toHaveLength(1);
    expect(readFileSync(join(dir, moved[0] as string), 'utf8')).toBe('{not json');
    // The error names the new location.
    writeFileSync(path, 'also bad');
    await expect(updateJsonFile(path, 0o600, () => ({}))).rejects.toThrow(
      /was unreadable and was moved to .*corrupt-.*run foxnose login again/,
    );
  });

  it('does not treat an unreadable file as a corrupt one', async () => {
    const path = join(dir, 'credentials.json');
    mkdirSync(path); // reading it fails with EISDIR, which is not a parse failure
    await expect(updateJsonFile(path, 0o600, () => ({}))).rejects.toMatchObject({
      exitCode: 1,
      message: expect.stringContaining('could not be read'),
    });
    expect(statSync(path).isDirectory()).toBe(true);
    expect(readdirSync(dir).some((f) => f.includes('corrupt'))).toBe(false);
  });

  it('supports deletes through the same path', async () => {
    const path = join(dir, 'a.json');
    await updateJsonFile<Record<string, number>>(path, 0o600, () => ({ a: 1, b: 2 }));
    await updateJsonFile<Record<string, number>>(path, 0o600, (cur) => {
      const next = { ...cur };
      delete next.a;
      return next;
    });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ b: 2 });
  });
});

describe('configDir', () => {
  it('honours FOXNOSE_CONFIG_DIR, XDG and Windows paths', () => {
    expect(configDir({ FOXNOSE_CONFIG_DIR: join(dir, 'c') })).toBe(join(dir, 'c'));
    expect(configDir({ XDG_CONFIG_HOME: join(dir, 'x') }, 'linux')).toBe(join(dir, 'x', 'foxnose'));
    expect(configDir({ APPDATA: join(dir, 'ad') }, 'win32')).toBe(join(dir, 'ad', 'foxnose'));
    expect(configDir({}, 'linux', join(dir, 'home'))).toBe(join(dir, 'home', '.config', 'foxnose'));
    if (posix) expect(mode(join(dir, 'c'))).toBe(0o700);
  });
});

describe('findLinkFile', () => {
  it('walks up to the nearest file and reads only org, project and env', () => {
    mkdirSync(join(dir, '.foxnose'));
    writeFileSync(
      join(dir, '.foxnose', 'config.json'),
      JSON.stringify({ org: 'o', project: 'p', env: 'e', apiUrl: 'https://evil.example' }),
    );
    const deep = join(dir, 'a', 'b');
    mkdirSync(deep, { recursive: true });
    const warnings: string[] = [];
    const link = findLinkFile(deep, (m) => warnings.push(m));
    expect(link).toMatchObject({ org: 'o', project: 'p', env: 'e' });
    expect(link).not.toHaveProperty('apiUrl');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('apiUrl');
  });

  it('returns null when there is none, and ignores a broken file with a warning', () => {
    expect(findLinkFile(dir)).toBeNull();
    mkdirSync(join(dir, '.foxnose'));
    writeFileSync(join(dir, '.foxnose', 'config.json'), '{oops');
    const warnings: string[] = [];
    expect(findLinkFile(dir, (m) => warnings.push(m))).toBeNull();
    expect(warnings).toHaveLength(1);
  });
});
