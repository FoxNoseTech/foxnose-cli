import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    {
      // Mirrors the build's `.md` text loader, so tests import skill/SKILL.md as a string.
      name: 'markdown-as-text',
      enforce: 'pre',
      load(id) {
        if (id.endsWith('.md'))
          return `export default ${JSON.stringify(readFileSync(id, 'utf8'))};`;
        return null;
      },
    },
  ],
});
