import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsup';

/**
 * The CLI is the only package that bundles a manifest value: `--version` reports the version the
 * package was published with, so the string is read from `package.json` here and inlined as a
 * constant by esbuild's `define`. Importing the manifest as a module works too, but it carries
 * every other field into the bundle and pushed both formats past the 10,000 B gzip budget.
 */
const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

export default defineConfig({
  entry: ['src/main.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  define: { __PACKAGE_VERSION__: JSON.stringify(manifest.version) },
});
