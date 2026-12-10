// Child process used by files.test.ts: adds one key to a shared JSON file through updateJsonFile.
import { updateJsonFile } from '../../src/config/files.js';

const [path, key] = process.argv.slice(2) as [string, string];
await updateJsonFile<Record<string, string>>(path, 0o600, (cur) => ({ ...cur, [key]: 'x' }));
