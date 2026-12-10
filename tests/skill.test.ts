import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  existsSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import skillText from '../skill/SKILL.md';
import { main } from '../src/main.js';
import { testIo } from './helpers.js';

const START = '<!-- foxnose:skill:start -->';
const END = '<!-- foxnose:skill:end -->';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'foxnose-skill-'));
});
afterEach(() => {
  // temp dirs are left to the OS
});

async function install(args: string[]) {
  const io = testIo();
  const code = await main(['skill', 'install', ...args], io);
  return { code, io };
}

describe('foxnose skill install', () => {
  it('writes the claude skill under .claude/skills/foxnose', async () => {
    const { code } = await install(['--dir', dir]);
    expect(code).toBe(0);
    const path = join(dir, '.claude', 'skills', 'foxnose', 'SKILL.md');
    expect(readFileSync(path, 'utf8')).toBe(skillText);
    expect(skillText.startsWith('---\nname: foxnose\n')).toBe(true);
  });

  it('writes a cursor rule with cursor frontmatter', async () => {
    const { code } = await install(['--target', 'cursor', '--dir', dir]);
    expect(code).toBe(0);
    const text = readFileSync(join(dir, '.cursor', 'rules', 'foxnose.mdc'), 'utf8');
    expect(text).toMatch(/^---\ndescription: .+\nalwaysApply: false\n---\n/);
    expect(text).toContain('foxnose login --json');
    expect(text).not.toContain('name: foxnose');
  });

  it('writes codex instructions into a marked block of AGENTS.md', async () => {
    const { code } = await install(['--target', 'codex', '--dir', dir]);
    expect(code).toBe(0);
    const text = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    expect(text.startsWith(START)).toBe(true);
    expect(text.trimEnd().endsWith(END)).toBe(true);
    expect(text).toContain('foxnose login --json');
  });

  it('replaces only the block on reinstall and keeps the text around it', async () => {
    const before = '# Project rules\n\nUse tabs.\n\n';
    const after = '\n\n## Other\nKeep this exactly.\n';
    writeFileSync(join(dir, 'AGENTS.md'), `${before}${START}\nold text\n${END}${after}`);
    expect((await install(['--target', 'codex', '--dir', dir])).code).toBe(0);
    const text = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    expect(text.startsWith(before + START)).toBe(true);
    expect(text.endsWith(END + after)).toBe(true);
    expect(text).not.toContain('old text');
    expect(text.split(START)).toHaveLength(2);
    const again = await install(['--target', 'codex', '--dir', dir]);
    expect(again.code).toBe(0);
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toBe(text);
  });

  it('appends the block to an AGENTS.md that has none', async () => {
    writeFileSync(join(dir, 'AGENTS.md'), 'Existing notes.\n');
    await install(['--target', 'codex', '--dir', dir]);
    const text = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    expect(text.startsWith('Existing notes.\n\n' + START)).toBe(true);
  });

  it('--print writes to stdout and touches no file', async () => {
    for (const target of ['claude', 'codex', 'cursor']) {
      const { code, io } = await install(['--target', target, '--dir', dir, '--print']);
      expect(code).toBe(0);
      expect(io.out()).toContain('foxnose login --json');
    }
    expect(readdirSync(dir)).toEqual([]);
  });

  it('refuses a symlinked target file', async () => {
    const real = join(dir, 'real.md');
    writeFileSync(real, 'precious');
    writeFileSync(join(dir, 'unused'), '');
    symlinkSync(real, join(dir, 'AGENTS.md'));
    const { code, io } = await install(['--target', 'codex', '--dir', dir]);
    expect(code).toBe(1);
    expect(io.err()).toContain('symbolic link');
    expect(readFileSync(real, 'utf8')).toBe('precious');

    const skillDir = join(dir, '.claude', 'skills', 'foxnose');
    mkdirSync(skillDir, { recursive: true });
    symlinkSync(real, join(skillDir, 'SKILL.md'));
    expect((await install(['--dir', dir])).code).toBe(1);
    expect(readFileSync(real, 'utf8')).toBe('precious');
  });

  it('rejects an unknown target as a usage error', async () => {
    const { code } = await install(['--target', 'vim', '--dir', dir]);
    expect(code).toBe(2);
    expect(existsSync(join(dir, '.claude'))).toBe(false);
  });

  it('prints target and path with --json', async () => {
    const io = testIo();
    expect(await main(['skill', 'install', '--target', 'cursor', '--dir', dir, '--json'], io)).toBe(
      0,
    );
    expect(JSON.parse(io.out())).toEqual({
      target: 'cursor',
      path: join(dir, '.cursor', 'rules', 'foxnose.mdc'),
    });
  });

  it('is listed by describe as a writing, non-destructive command', async () => {
    const io = testIo();
    expect(await main(['describe', '--json'], io)).toBe(0);
    const cmd = JSON.parse(io.out()).commands.find(
      (c: { name: string }) => c.name === 'skill install',
    );
    expect(cmd).toMatchObject({ writes: true, destructive: false });
  });

  it('follows a --dir the person names, links in its path included', async () => {
    const real = mkdtempSync(join(tmpdir(), 'foxnose-skill-real-'));
    symlinkSync(real, join(dir, 'link'));
    for (const named of [join(dir, 'link'), join(dir, 'link', 'project')]) {
      expect((await install(['--target', 'codex', '--dir', named])).code).toBe(0);
    }
    expect(readFileSync(join(real, 'AGENTS.md'), 'utf8')).toContain(START);
    expect(readFileSync(join(real, 'project', 'AGENTS.md'), 'utf8')).toContain(START);

    const io = testIo();
    const named = join(dir, 'link');
    expect(
      await main(['skill', 'install', '--target', 'codex', '--dir', named, '--json'], io),
    ).toBe(0);
    expect(JSON.parse(io.out())).toEqual({ target: 'codex', path: join(named, 'AGENTS.md') });
  });

  it('refuses a symlinked directory on the way to the file', async () => {
    const real = mkdtempSync(join(tmpdir(), 'foxnose-skill-real-'));
    symlinkSync(real, join(dir, '.cursor'));
    expect((await install(['--target', 'cursor', '--dir', dir])).code).toBe(1);
    expect(readdirSync(real)).toEqual([]);
  });

  it.each([
    ['a start marker without an end', `keep me\n${START}\nold\n`],
    ['an end marker without a start', `keep me\n${END}\n`],
    ['two blocks', `${START}\na\n${END}\nkeep me\n${START}\nb\n${END}\n`],
    ['the end before the start', `${END}\nkeep me\n${START}\n`],
  ])('refuses an AGENTS.md with %s and leaves it as it was', async (_name, text) => {
    writeFileSync(join(dir, 'AGENTS.md'), text);
    const { code, io } = await install(['--target', 'codex', '--dir', dir]);
    expect(code).toBe(1);
    expect(io.err()).toContain('unmatched foxnose markers');
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toBe(text);
  });

  it('is not blocked by a temporary file a crashed install left behind', async () => {
    writeFileSync(join(dir, `.foxnose.${process.pid}.tmp`), 'stale');
    expect((await install(['--target', 'codex', '--dir', dir])).code).toBe(0);
    expect(
      readdirSync(dir).filter((f) => f.endsWith('.tmp') && f !== `.foxnose.${process.pid}.tmp`),
    ).toEqual([]);
  });

  it.each(['claude', 'cursor', 'codex'])(
    'installs %s twice with the same result',
    async (target) => {
      expect((await install(['--target', target, '--dir', dir])).code).toBe(0);
      const files = () =>
        readdirSync(dir, { recursive: true, withFileTypes: true })
          .filter((e) => e.isFile())
          .map((e) => readFileSync(join(e.parentPath, e.name), 'utf8'));
      const first = files();
      expect((await install(['--target', target, '--dir', dir])).code).toBe(0);
      expect(files()).toEqual(first);
    },
  );
});
