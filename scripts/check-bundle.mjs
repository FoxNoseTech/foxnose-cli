import { readFileSync, statSync } from 'node:fs';

const MAX_BYTES = 400 * 1024;
const size = statSync('dist/foxnose.js').size;
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const problems = [];

if (size > MAX_BYTES) problems.push(`bundle is ${size} bytes, over the ${MAX_BYTES} byte limit`);
if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
  problems.push('package.json dependencies must be empty');
}
const optional = Object.keys(pkg.optionalDependencies ?? {});
if (optional.length !== 1 || optional[0] !== '@napi-rs/keyring') {
  problems.push('optionalDependencies must hold only @napi-rs/keyring');
}

if (problems.length > 0) {
  for (const p of problems) console.error(`check-bundle: ${p}`);
  process.exit(1);
}
console.log(`check-bundle: ok (${size} bytes of ${MAX_BYTES})`);
