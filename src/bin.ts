import { main } from './main.js';

const code = await main(process.argv.slice(2));
// Let buffered output drain before exiting; this is the only place that exits the process.
process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
