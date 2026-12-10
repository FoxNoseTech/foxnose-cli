export interface OutStream {
  write(chunk: string): void;
  isTTY: boolean;
}

/** Everything the CLI reads from or writes to the outside world, injectable for tests. */
export interface Io {
  stdout: OutStream;
  stderr: OutStream;
  stdin: { isTTY: boolean };
  env: Record<string, string | undefined>;
}

export function processIo(): Io {
  return {
    stdout: {
      write: (chunk) => void process.stdout.write(chunk),
      isTTY: Boolean(process.stdout.isTTY),
    },
    stderr: {
      write: (chunk) => void process.stderr.write(chunk),
      isTTY: Boolean(process.stderr.isTTY),
    },
    stdin: { isTTY: Boolean(process.stdin.isTTY) },
    env: process.env,
  };
}
