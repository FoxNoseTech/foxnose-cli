import { randomBytes } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Command } from 'commander';
import skillText from '../../skill/SKILL.md';
import type { Io } from '../io.js';
import { CliError, usageError } from '../output/errors.js';
import { wantsJson, writeResult } from '../output/render.js';
import type { CommandRegistrar } from './index.js';
import { declareMeta } from './meta.js';

const TARGETS = ['claude', 'codex', 'cursor'] as const;
type Target = (typeof TARGETS)[number];

const START = '<!-- foxnose:skill:start -->';
const END = '<!-- foxnose:skill:end -->';
const DESCRIPTION =
  'Manage a FoxNose project (collections, fields, resources, keys, schema export) with the foxnose command-line tool.';

export interface SkillFlags {
  target?: string;
  dir?: string;
  print?: boolean;
  json?: boolean;
}

/** The skill without its frontmatter. */
function skillBody(): string {
  return skillText.replace(/^---\n[\s\S]*?\n---\n+/, '').trimEnd() + '\n';
}

function relativePath(target: Target): string[] {
  switch (target) {
    case 'claude':
      return ['.claude', 'skills', 'foxnose', 'SKILL.md'];
    case 'codex':
      return ['AGENTS.md'];
    case 'cursor':
      return ['.cursor', 'rules', 'foxnose.mdc'];
  }
}

function block(): string {
  return `${START}\n${skillBody()}${END}\n`;
}

/** What the file holds after the install; `existing` is the current text of an AGENTS.md. */
function render(target: Target, existing: string | undefined): string {
  if (target === 'claude') return skillText;
  if (target === 'cursor') {
    return `---\ndescription: ${DESCRIPTION}\nalwaysApply: false\n---\n\n${skillBody()}`;
  }
  if (existing === undefined || existing.trim() === '') return block();
  const starts = existing.split(START).length - 1;
  const ends = existing.split(END).length - 1;
  if (starts === 0 && ends === 0) return `${existing.trimEnd()}\n\n${block()}`;
  const start = existing.indexOf(START);
  const end = existing.indexOf(END);
  if (starts !== 1 || ends !== 1 || end < start) {
    // Guessing which markers belong together could replace text that is not ours.
    throw new CliError(
      `AGENTS.md has unmatched foxnose markers; keep one ${START} ... ${END} pair or remove both, then run foxnose skill install again`,
      { exitCode: 1, code: 'malformed_markers' },
    );
  }
  return existing.slice(0, start) + block().trimEnd() + existing.slice(end + END.length);
}

function refuseSymlink(path: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) {
      throw new CliError(
        `${path} is a symbolic link; remove it and run foxnose skill install again`,
        {
          exitCode: 1,
          code: 'unsafe_path',
        },
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

function writeAtomically(path: string, text: string): void {
  const temp = join(dirname(path), `.foxnose.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(temp, text, { flag: 'wx' });
    renameSync(temp, path);
  } catch (err) {
    try {
      unlinkSync(temp);
    } catch {
      /* nothing was written */
    }
    throw err;
  }
}

export function runSkillInstall(flags: SkillFlags, io: Io, cwd: string = process.cwd()): void {
  const target = flags.target ?? 'claude';
  if (!(TARGETS as readonly string[]).includes(target)) {
    throw usageError(`Unknown target ${target}. Use one of: ${TARGETS.join(', ')}.`);
  }
  const kind = target as Target;
  if (flags.print) {
    io.stdout.write(render(kind, undefined));
    return;
  }
  // The directory the person names is theirs to choose, links in its path included (on macOS
  // /tmp is one). What lies below it can come from a cloned repository, so no link is followed
  // there.
  const named = resolve(cwd, flags.dir ?? '.');
  mkdirSync(named, { recursive: true });
  const root = realpathSync(named);
  const parts = relativePath(kind);
  // A symlinked directory below the root would send the write somewhere else.
  let walk = root;
  for (const part of parts.slice(0, -1)) {
    walk = join(walk, part);
    refuseSymlink(walk);
  }
  const path = join(root, ...parts);
  refuseSymlink(path);
  mkdirSync(dirname(path), { recursive: true });
  let existing: string | undefined;
  if (kind === 'codex') {
    try {
      existing = readFileSync(path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  writeAtomically(path, render(kind, existing));
  writeResult(
    { target: kind, path: join(named, ...parts) },
    { json: wantsJson({ json: flags.json }, io.env), stdout: io.stdout },
  );
}

export function skillCommand(deps: { cwd?: string } = {}): CommandRegistrar {
  return (program: Command, io: Io) => {
    const skill = program.command('skill').description('agent instructions for this tool');
    declareMeta(skill.command('install'), {
      writes: true,
      destructive: false,
      notes:
        'Writes one instructions file under --dir (default: current directory); for codex it replaces only the marked block of AGENTS.md. --print writes nothing.',
    })
      .description(
        'install the agent instructions (targets: claude for Claude Code, codex for Codex CLI, cursor for Cursor)',
      )
      .option('--target <name>', 'claude, codex or cursor', 'claude')
      .option('--dir <path>', 'directory to install into (default: current directory)')
      .option('--print', 'print the instructions instead of writing a file')
      .action((flags: SkillFlags, cmd: Command) => {
        runSkillInstall({ ...flags, json: cmd.optsWithGlobals().json === true }, io, deps.cwd);
      });
  };
}
