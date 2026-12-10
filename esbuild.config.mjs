import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

await build({
  entryPoints: ['src/bin.ts'],
  outfile: 'dist/foxnose.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  // Whitespace and syntax only: identifiers keep their names, so a stack trace stays readable.
  minifyWhitespace: true,
  minifySyntax: true,
  // The package's ESM build, which esbuild can tree-shake; its default Node entry is CommonJS.
  alias: {
    yaml: fileURLToPath(new URL('./node_modules/yaml/browser/dist/index.js', import.meta.url)),
  },
  legalComments: 'none',
  banner: {
    js: [
      '#!/usr/bin/env node',
      "import { createRequire as __createRequire } from 'node:module';",
      'const require = __createRequire(import.meta.url);',
    ].join('\n'),
  },
  external: ['@napi-rs/keyring'],
  loader: { '.md': 'text' },
});
