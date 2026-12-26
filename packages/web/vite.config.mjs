import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vite';

const root = path.dirname(fileURLToPath(import.meta.url));

/** The licenses of what is compiled into the browser app travel with it. */
function thirdPartyLicenses() {
  return {
    name: 'third-party-licenses',
    generateBundle() {
      const packages = new Map();
      for (const id of this.getModuleIds()) {
        const at = id.lastIndexOf('node_modules/');
        if (at < 0 || id.startsWith('\0')) continue;
        const parts = id.slice(at + 'node_modules/'.length).split('/');
        const name = parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
        packages.set(name, path.join(id.slice(0, at), 'node_modules', name));
      }
      const texts = [...packages].sort().map(([name, directory]) => {
        const manifest = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8'));
        const file = existsSync(directory)
          ? readdirSync(directory).find((entry) => /^(licen[cs]e|copying)/i.test(entry))
          : undefined;
        return `${name} ${manifest.version} (${manifest.license})\n\n${file ? readFileSync(path.join(directory, file), 'utf8') : ''}`;
      });
      this.emitFile({
        type: 'asset',
        fileName: 'third-party-licenses.txt',
        source: texts.join('\n----------------------------------------\n\n'),
      });
    },
  };
}

export default defineConfig({
  root: path.join(root, 'client'),
  base: '/',
  plugins: [thirdPartyLicenses()],
  esbuild: { jsx: 'automatic', legalComments: 'none' },
  build: {
    outDir: process.env.ALRAN_WEB_OUT ?? path.join(root, '..', '..', 'dist', 'web'),
    emptyOutDir: true,
    target: 'es2022',
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 800,
    rollupOptions: {
      output: {
        manualChunks: { react: ['react', 'react-dom'], highlight: ['highlight.js/lib/core'] },
      },
    },
  },
});
