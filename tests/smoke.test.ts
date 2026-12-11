import { describe, expect, it } from 'vitest';
import { main } from '../src/main.js';
import { testIo } from './helpers.js';

describe('main', () => {
  it('prints the version and exits 0', async () => {
    const io = testIo();
    expect(await main(['--version'], io)).toBe(0);
    expect(io.out().trim()).toBe('0.1.1');
    expect(io.err()).toBe('');
  });

  it('prints help on stdout and exits 0', async () => {
    const io = testIo();
    expect(await main(['--help'], io)).toBe(0);
    expect(io.out()).toContain('Usage: foxnose');
    expect(io.err()).toBe('');
  });

  it('reports an unknown command as a usage error', async () => {
    const io = testIo();
    // A command must exist for commander to reject an unknown one.
    const code = await main(['nope'], io, {
      commands: [(program) => void program.command('known')],
    });
    expect(code).toBe(2);
    const doc = JSON.parse(io.err());
    expect(doc.error.code).toBe('usage');
    expect(doc.error.message).toContain('nope');
    expect(doc.error.status).toBeNull();
    expect(io.out()).toBe('');
  });

  it('reports an unknown option as a usage error', async () => {
    const io = testIo();
    expect(await main(['--bogus'], io)).toBe(2);
    const doc = JSON.parse(io.err());
    expect(doc.error.code).toBe('usage');
    expect(doc.error.message).toContain('--bogus');
  });

  it('prints a human line on an interactive stderr', async () => {
    const io = testIo({ stderrTTY: true });
    expect(await main(['--bogus'], io)).toBe(2);
    expect(io.err()).toMatch(/^Error \(usage\): .*--bogus/);
    expect(io.err().trim().split('\n')).toHaveLength(1);
  });

  it('prints JSON on an interactive stderr when --json is given', async () => {
    const io = testIo({ stderrTTY: true });
    expect(await main(['--json', '--bogus'], io)).toBe(2);
    expect(JSON.parse(io.err()).error.code).toBe('usage');
  });
});
