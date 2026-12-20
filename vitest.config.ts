import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (pkg: string, file = 'index.ts') =>
  fileURLToPath(new URL(`./packages/${pkg}/src/${file}`, import.meta.url));

export default defineConfig({
  resolve: {
    // Order matters: longer prefixes first.
    alias: [
      { find: '@hearth/client/discovery', replacement: src('client', 'discovery.ts') },
      { find: '@hearth/client', replacement: src('client') },
      { find: '@hearth/protocol', replacement: src('protocol') },
      { find: '@hearth/server', replacement: src('server') },
    ],
  },
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 15000,
    hookTimeout: 15000,
  },
});
