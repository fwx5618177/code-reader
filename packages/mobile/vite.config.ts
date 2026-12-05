import react from '@vitejs/plugin-react';
import type { UserConfig } from 'vite';
import type { InlineConfig } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export default {
  base: './',
  test: { setupFiles: ['./src/test/setup-dom.ts'] },
  plugins: [react(), {
    name: 'mobile-content-policy',
    apply: 'build',
    transformIndexHtml: () => [{
      tag: 'meta',
      attrs: {
        'http-equiv': 'Content-Security-Policy',
        content: "default-src 'self'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' https: http://localhost:* http://127.0.0.1:* http://[::1]:*; object-src 'none'; base-uri 'none'",
      },
      injectTo: 'head-prepend',
    }],
  }, {
    name: 'mobile-pdf-assets',
    apply: 'build',
    async generateBundle() {
      const pdfRoot = dirname(require.resolve('pdfjs-dist/package.json'));
      for (const folder of ['cmaps', 'standard_fonts']) {
        for (const file of await readdir(join(pdfRoot, folder), { withFileTypes: true })) {
          if (!file.isFile()) continue;
          this.emitFile({ type: 'asset', fileName: `pdf/${folder}/${file.name}`, source: await readFile(join(pdfRoot, folder, file.name)) });
        }
      }
    },
  }],
} satisfies UserConfig & { test: InlineConfig };
