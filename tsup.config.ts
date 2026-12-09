import { defineConfig } from 'tsup';

// `npm run build` empties dist/ first; both builds write into it.
export default defineConfig([
  {
    // Library: ESM + CommonJS with bundled type declarations.
    entry: { index: 'src/index.ts' },
    format: ['esm', 'cjs'],
    outDir: 'dist',
    target: 'node22',
    platform: 'node',
    dts: true,
    clean: false,
    splitting: false,
    sourcemap: false,
  },
  {
    // CLI: one standalone file with the #!/usr/bin/env node line, for fast cold starts.
    entry: { cli: 'src/cli.ts' },
    format: ['esm'],
    outDir: 'dist',
    target: 'node22',
    platform: 'node',
    clean: false,
    splitting: false,
    sourcemap: false,
  },
]);
