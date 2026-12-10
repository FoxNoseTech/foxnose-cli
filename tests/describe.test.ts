import { describe, expect, it } from 'vitest';
import { resourceSpecs } from '../src/commands/resources.js';
import { describeCommand } from '../src/commands/describe.js';
import { main } from '../src/main.js';
import { testIo } from './helpers.js';

async function describeJson() {
  const io = testIo();
  expect(await main(['describe', '--json'], io)).toBe(0);
  return JSON.parse(io.out());
}

describe('foxnose describe', () => {
  it('lists the exit codes 0 to 8', async () => {
    const doc = await describeJson();
    expect(doc.version).toBe('0.1.0');
    expect(doc.exit_codes.map((c: { code: number }) => c.code)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8,
    ]);
    expect(doc.exit_codes[8].meaning).toContain('plan');
  });

  it('lists every command of the program and of the resource table', async () => {
    const doc = await describeJson();
    const names: string[] = doc.commands.map((c: { name: string }) => c.name);
    for (const name of ['login', 'logout', 'whoami', 'link', 'api', 'describe', 'export']) {
      expect(names).toContain(name);
    }
    for (const spec of resourceSpecs) {
      for (const verb of Object.keys(spec.verbs)) {
        expect(names, `${spec.name} ${verb}`).toContain(`${spec.name} ${verb}`);
      }
    }
    expect(new Set(names).size).toBe(names.length);
  });

  it('declares login as ndjson and everything else as json', async () => {
    const doc = await describeJson();
    for (const c of doc.commands) {
      expect(c.output, c.name).toBe(c.name === 'login' ? 'ndjson' : 'json');
    }
  });

  it('describes arguments, options, aliases, writes and destructive', async () => {
    const doc = await describeJson();
    const by = (n: string) => doc.commands.find((c: { name: string }) => c.name === n);
    expect(by('fields add')).toMatchObject({
      arguments: [{ name: 'collection', required: true }],
      aliases: ['create'],
      writes: true,
      destructive: false,
    });
    const flags = by('fields add').options.map((o: { flags: string }) => o.flags);
    expect(flags).toEqual(
      expect.arrayContaining(['--dry-run', '--version <key>', '--data <data>']),
    );
    expect(by('collections delete')).toMatchObject({ writes: true, destructive: true });
    expect(by('collections list')).toMatchObject({ writes: false, destructive: false });
    expect(
      by('collections list').options.find((o: { flags: string }) => o.flags === '--limit <n>'),
    ).toMatchObject({ default: '1000' });
    expect(by('collections list').examples).toContain('foxnose collections list');
    expect(by('collections list').summary).toBeTruthy();
    expect(by('api').arguments.map((a: { name: string }) => a.name)).toEqual(['method', 'path']);
  });

  it('adds the global flags that commander does not register', async () => {
    const doc = await describeJson();
    const flags = doc.global_options.map((o: { flags: string }) => o.flags);
    expect(flags).toEqual(expect.arrayContaining(['--json', '--version']));
  });

  it('reports what each kind of command does to state', async () => {
    const doc = await describeJson();
    const by = (n: string) => doc.commands.find((c: { name: string }) => c.name === n);
    const kind = (n: string) => [by(n).writes, by(n).destructive];
    expect(kind('collections list')).toEqual([false, false]);
    expect(kind('whoami')).toEqual([false, false]);
    expect(kind('collections create')).toEqual([true, false]);
    expect(kind('login')).toEqual([true, false]);
    expect(kind('link')).toEqual([true, false]);
    expect(kind('collections delete')).toEqual([true, true]);
    expect(kind('fields remove')).toEqual([true, true]);
    expect(kind('logout')).toEqual([true, true]);
    expect(kind('api')).toEqual([true, true]);
    expect(by('api').notes).toContain('METHOD');
  });

  it('every command reports both flags as booleans', async () => {
    const doc = await describeJson();
    for (const c of doc.commands) {
      expect(typeof c.writes, c.name).toBe('boolean');
      expect(typeof c.destructive, c.name).toBe('boolean');
    }
  });

  it('refuses a command that declares nothing', async () => {
    const io = testIo();
    const code = await main(['describe'], io, {
      commands: [(program) => void program.command('mystery'), describeCommand()],
    });
    expect(code).toBe(1);
    expect(io.err()).toContain('mystery');
  });
});
