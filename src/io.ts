import { createInterface } from 'node:readline';

export interface OutStream {
  write(chunk: string): void;
  isTTY: boolean;
}

/** Everything the CLI reads from or writes to the outside world, injectable for tests. */
export interface Io {
  stdout: OutStream;
  stderr: OutStream;
  stdin: {
    isTTY: boolean;
    /** The whole of standard input (for `@-`). Absent where there is none. */
    readAll?: () => Promise<string>;
    /** One line typed by the person, after `prompt` is shown on stderr. */
    readLine?: (prompt: string) => Promise<string>;
  };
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
    stdin: {
      isTTY: Boolean(process.stdin.isTTY),
      readAll: async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
        return Buffer.concat(chunks).toString('utf8');
      },
      readLine: async (prompt) => {
        const rl = createInterface({ input: process.stdin, output: process.stderr });
        try {
          return await new Promise<string>((resolve) => rl.question(prompt, resolve));
        } finally {
          rl.close();
        }
      },
    },
    env: process.env,
  };
}
