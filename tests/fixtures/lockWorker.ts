// Child process used by lockStress.test.ts: enters a critical section guarded by one lock and
// records a violation if another process is already inside it.
import { appendFileSync, closeSync, openSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { withLock } from '../../src/util/lock.js';

const [dir] = process.argv.slice(2) as [string];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
try {
  await withLock(
    'x',
    async () => {
      let fd: number;
      try {
        fd = openSync(join(dir, 'CRIT'), 'wx');
      } catch {
        appendFileSync(join(dir, 'VIOLATION'), `${process.pid}\n`);
        return;
      }
      closeSync(fd);
      await sleep(30);
      unlinkSync(join(dir, 'CRIT'));
    },
    { dir, waitMs: 60_000, pollMs: 20 },
  );
} catch (err) {
  appendFileSync(join(dir, 'ERR'), `${String(err)}\n`);
}
