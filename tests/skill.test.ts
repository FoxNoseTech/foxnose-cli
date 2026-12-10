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
});
