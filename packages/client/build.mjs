import { build } from 'esbuild';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const banner = `/*! Hearth client SDK v${pkg.version} — LAN messaging for family games */`;
const common = {
  entryPoints: ['src/index.ts'],
  bundle: true,
  target: ['es2020'],
  platform: 'browser',
  sourcemap: true,
  banner: { js: banner },
  logLevel: 'info',
};

// Single-file ESM bundle for browsers / bundlers that prefer one file.
await build({
  ...common,
  format: 'esm',
  outfile: 'dist/hearth.mjs',
});

// Classic <script> build: exposes `Hearth` (the client class) on globalThis.
await build({
  ...common,
  format: 'iife',
  globalName: 'HearthModule',
  outfile: 'dist/hearth.js',
  footer: {
    js: 'if (typeof globalThis !== "undefined") { globalThis.Hearth = HearthModule.default || HearthModule.HearthClient; }',
  },
});
