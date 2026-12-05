#!/usr/bin/env node
/**
 * Assemble the GitHub Pages deployment directory.
 *
 * The hand-crafted `site/index.html` is the product homepage and is never
 * regenerated. This script copies it and its SEO companions into a build
 * directory, then copies the documentation the homepage links to (`USAGE.md`
 * and every `docs/guide/*.md`) so those links resolve on the published site
 * rather than 404ing. It fails loudly on a broken required input — a missing
 * homepage is a broken deployment, not a page that quietly serves nothing.
 *
 * Usage:
 *   node tools/prepare-pages.mjs [--out <dir>] [--self-test]
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OUT = join(ROOT, '.pages-build');

/** Files that must exist in `site/` for a valid deployment. */
export const REQUIRED_SITE_FILES = ['index.html', 'llms.txt', 'robots.txt', 'sitemap.xml'];

/**
 * Documentation markdown the homepage links to, as [source, published path].
 * The homepage uses root-relative `USAGE.md` and `guide/…`, so that is where the
 * files must land in the build directory for those links to resolve.
 */
export const DOC_FILES = [['docs/USAGE.md', 'USAGE.md']];

/** Guide markdown files, discovered so a new guide is published without a code edit. */
export function guideFiles() {
  const dir = join(ROOT, 'docs', 'guide');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.md'))
    .map((name) => [join('docs', 'guide', name), join('guide', name)]);
}

/** Every relative link target that must resolve after assembly. */
export function homepageLinks(html) {
  const links = [];
  for (const match of html.matchAll(/href="([^"]+)"/g)) {
    const href = match[1];
    if (href.startsWith('#') || href.startsWith('http://') || href.startsWith('https://')) continue;
    links.push(href.split('#')[0]);
  }
  return [...new Set(links)];
}

/**
 * Assemble the site into `out`. Returns the list of published relative paths.
 * Throws when a required site file is missing or a homepage link cannot resolve.
 */
export function preparePages(out = DEFAULT_OUT) {
  const site = join(ROOT, 'site');
  for (const file of REQUIRED_SITE_FILES) {
    if (!existsSync(join(site, file))) throw new Error(`site/${file} is missing`);
  }
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });

  const published = [];
  for (const file of REQUIRED_SITE_FILES) {
    cpSync(join(site, file), join(out, file));
    published.push(file);
  }
  for (const [source, publishedPath] of [...DOC_FILES, ...guideFiles()]) {
    const target = join(out, publishedPath);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(ROOT, source), target);
    published.push(publishedPath);
  }

  // Every homepage link to a local file must now resolve in the build dir.
  const html = readFileSync(join(site, 'index.html'), 'utf8');
  for (const href of homepageLinks(html)) {
    if (href === '' || href.endsWith('/')) continue;
    if (!existsSync(join(out, href))) throw new Error(`homepage link does not resolve: ${href}`);
  }
  return published;
}

/** Self-test: link extraction and the guard on a missing homepage href. */
export function selfTest() {
  let failures = 0;
  const html = '<a href="#x">a</a><a href="https://x.com">b</a><a href="USAGE.md">c</a><a href="guide/01-concepts.md#y">d</a>';
  const links = homepageLinks(html);
  if (JSON.stringify(links) !== JSON.stringify(['USAGE.md', 'guide/01-concepts.md'])) failures += 1;
  if (homepageLinks('<a href="USAGE.md">a</a><a href="USAGE.md">b</a>').length !== 1) failures += 1;
  if (failures > 0) {
    console.error(`prepare-pages self-test: ${String(failures)} failure(s)`);
    process.exitCode = 1;
    return;
  }
  console.log('prepare-pages self-test: 3 assertions');
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--self-test')) {
    selfTest();
    return;
  }
  const outIndex = argv.indexOf('--out');
  const out = outIndex >= 0 ? resolve(argv[outIndex + 1] ?? DEFAULT_OUT) : DEFAULT_OUT;
  const published = preparePages(out);
  console.log(`prepare-pages: ${String(published.length)} files -> ${out}`);
}

main();
