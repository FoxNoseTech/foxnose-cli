import type { Io } from '../src/io.js';

export interface TestIo extends Io {
  out: () => string;
  err: () => string;
}

export function testIo(
  opts: { env?: Record<string, string>; stderrTTY?: boolean; stdoutTTY?: boolean } = {},
): TestIo {
  let out = '';
  let err = '';
  return {
    stdout: {
      write: (c) => {
        out += c;
      },
      isTTY: opts.stdoutTTY ?? false,
    },
    stderr: {
      write: (c) => {
        err += c;
      },
      isTTY: opts.stderrTTY ?? false,
    },
    stdin: { isTTY: false },
    env: opts.env ?? {},
    out: () => out,
    err: () => err,
  };
}
