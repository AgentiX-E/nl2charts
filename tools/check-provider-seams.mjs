#!/usr/bin/env node
/**
 * The provider-seam gate: a vendor is data, never a branch in code.
 *
 * Round 506 left the embedding harness coupled to one vendor's name, endpoint and key variable,
 * and the audit that followed found the same shape in nineteen other eval files and in a default
 * model name. The design fix is one seam (`eval/providers.ts` plus the package registry); this
 * gate is what keeps the seam from eroding. It scans executable product and eval TypeScript for
 * vendor endpoints, credential variables and model names and compares the counts against a
 * committed baseline:
 *
 * - a file outside the baseline that names a vendor literal fails (new coupling);
 * - a count above the baseline fails (coupling grew);
 * - a count below the baseline fails until `--update` records the tightening (the ratchet only
 *   turns one way, so the legacy list shrinks and can never quietly grow back).
 *
 * One file is exempt by design: `eval/providers.ts` is the seam itself, the single place where a
 * vendor's endpoint, model name and credential variable are data. It is named here rather than
 * being given a baseline entry because a baseline could grow; a seam file is allowed to hold as
 * many vendor records as the repository ships providers, and that is the whole point of it.
 *
 *   node tools/check-provider-seams.mjs            # compare against the baseline
 *   node tools/check-provider-seams.mjs --update   # record the measured counts
 *   node tools/check-provider-seams.mjs --self-test
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const BASELINE = join(ROOT, 'tools/provider-seams-baseline.json');

/** The one file allowed to hold vendor literals: it is the seam, and its literals are profile data. */
export const SEAM_FILES = ['eval/providers.ts'];

/** Whether a repo-relative path is the seam itself and therefore outside the legacy ratchet. */
export function isSeamFile(relativePath) {
  return SEAM_FILES.includes(relativePath);
}

/** Literal shapes that name a vendor rather than describe a provider contract. */
export const VENDOR_PATTERNS = [
  /https?:\/\/[A-Za-z0-9.-]*(?:api\.deepseek\.com|open\.bigmodel\.cn|dashscope\.aliyuncs\.com|api\.moonshot\.cn|api\.anthropic\.com|generativelanguage\.googleapis\.com|api\.openai\.com|api\.cohere\.(?:com|ai)|api\.jina\.ai)/gu,
  /\b(?:DEEPSEEK|ZHIPU|MOONSHOT|DASHSCOPE|ANTHROPIC|OPENAI|GEMINI|COHERE|JINA)_[A-Z_]+\b/gu,
  /['"](?:deepseek-chat|deepseek-reasoner|deepseek-reasoning|embedding-3|glm-4[^'"]*|text-embedding-3-[a-z]+|claude-[a-z0-9.-]+|gpt-4o[^'"]*|gemini-[a-z0-9.-]+)['"]/gu,
  /['"](?:deepseek|zhipu|openai|anthropic|qwen|moonshot|cohere|jina)['"]/gu,
];

/**
 * Drop line and block comments while keeping string literals, so an endpoint quoted in prose
 * ("any OpenAI-compatible base URL, e.g. https://api.deepseek.com/v1") is documentation rather than
 * coupling while the same bytes inside a string literal are still coupling.
 */
export function stripComments(text) {
  let out = '';
  let index = 0;
  let quote = null;
  while (index < text.length) {
    const char = text[index] ?? '';
    const next = text[index + 1] ?? '';
    if (quote !== null) {
      out += char;
      if (char === '\\') {
        out += next;
        index += 2;
        continue;
      }
      if (char === quote) quote = null;
      index += 1;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      out += char;
      index += 1;
      continue;
    }
    if (char === '/' && next === '/') {
      while (index < text.length && text[index] !== '\n') index += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      index += 2;
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1;
      index += 2;
      out += ' ';
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

/** Every literal hit of one source text, in pattern order, outside comments. */
export function scanText(text) {
  const hits = [];
  const source = stripComments(text);
  for (const pattern of VENDOR_PATTERNS) {
    for (const match of source.matchAll(pattern)) {
      hits.push(match[0]);
    }
  }
  return hits;
}

/** Compare measured file counts against the committed baseline. */
export function compareCounts(baseline, current) {
  const problems = [];
  for (const [file, count] of Object.entries(current).sort(([left], [right]) => left.localeCompare(right))) {
    const expected = baseline[file] ?? 0;
    if (count > expected) {
      problems.push(expected === 0
        ? `P1: ${file} names a vendor literal (${count} occurrence${count === 1 ? '' : 's'}) outside the baseline`
        : `P2: ${file} vendor literals rose from ${expected} to ${count}`);
    } else if (count < expected) {
      problems.push(`P3: ${file} vendor literals fell from ${expected} to ${count}; run --update to record the tightening`);
    }
  }
  for (const [file, count] of Object.entries(baseline).sort(([left], [right]) => left.localeCompare(right))) {
    if (current[file] === undefined) {
      problems.push(`P3: ${file} no longer names a vendor literal; run --update to drop it from the baseline (had ${count})`);
    }
  }
  return problems;
}

/** Every scanned TypeScript file under the product packages and eval. */
function scannedFiles(root) {
  const out = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        if (name === 'node_modules' || name === 'dist') continue;
        walk(full);
      } else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) {
        out.push(full);
      }
    }
  };
  const packages = join(root, 'packages');
  if (existsSync(packages)) {
    for (const pkg of readdirSync(packages).sort()) {
      walk(join(packages, pkg, 'src'));
    }
  }
  walk(join(root, 'eval'));
  return out;
}

/** Measured counts for a repository root, keyed by repo-relative path. */
export function measure(root) {
  const counts = {};
  for (const file of scannedFiles(root)) {
    const path = relative(root, file).split('\\').join('/');
    if (isSeamFile(path)) continue;
    const hits = scanText(readFileSync(file, 'utf8'));
    if (hits.length > 0) counts[path] = hits.length;
  }
  return counts;
}

function selfTest() {
  const pathLike = scanText("const url = 'https://api.deepseek.com/v1';");
  if (pathLike.length !== 1) throw new Error(`self-test: endpoint literal not detected (${pathLike.length})`);
  const keyEnv = scanText('const key = env.ZHIPU_API_KEY;');
  if (keyEnv.length !== 1) throw new Error('self-test: credential variable not detected');
  const model = scanText("const model = 'deepseek-reasoner';");
  if (model.length !== 1) throw new Error('self-test: model literal not detected');
  const quotedVendor = scanText("if (mode === 'zhipu') return;");
  if (quotedVendor.length !== 1) throw new Error('self-test: quoted vendor not detected');
  const clean = scanText("const baseUrl = spec.baseUrl; // any OpenAI-compatible endpoint");
  if (clean.length !== 0) throw new Error('self-test: neutral code flagged');
  const commented = scanText("// see https://api.deepseek.com/v1 and ZHIPU_API_KEY\nconst spec = load();");
  if (commented.length !== 0) throw new Error('self-test: comment text flagged as coupling');
  const blockCommented = scanText('/* https://open.bigmodel.cn/api/paas/v4 */ const x = 1;');
  if (blockCommented.length !== 0) throw new Error('self-test: block comment flagged as coupling');
  const inString = scanText("const url = 'https://open.bigmodel.cn/api/paas/v4'; const y = 2;");
  if (inString.length !== 1) throw new Error('self-test: literal after comment stripping lost');
  const division = scanText("const ratio = count / total; const model = 'deepseek-chat';");
  if (division.length !== 1) throw new Error('self-test: division confused the scanner');
  const stringWithSlashes = scanText("const u = 'http://host//path'; const m = 'deepseek-chat';");
  if (stringWithSlashes.length !== 1) throw new Error('self-test: slashes inside a string hid a literal');
  const escaped = scanText("const s = 'it\\'s'; const m = 'zhipu';");
  if (escaped.length !== 1) throw new Error('self-test: escaped quote confused the scanner');
  const grown = compareCounts({ 'eval/a.ts': 2 }, { 'eval/a.ts': 3 });
  if (grown.length !== 1 || !grown[0].startsWith('P2:')) throw new Error('self-test: growth not caught');
  const added = compareCounts({}, { 'eval/b.ts': 1 });
  if (added.length !== 1 || !added[0].startsWith('P1:')) throw new Error('self-test: new coupling not caught');
  const tightened = compareCounts({ 'eval/a.ts': 2 }, { 'eval/a.ts': 1 });
  if (tightened.length !== 1 || !tightened[0].startsWith('P3:')) throw new Error('self-test: tightening not demanded');
  const dropped = compareCounts({ 'eval/a.ts': 2 }, {});
  if (dropped.length !== 1 || !dropped[0].startsWith('P3:')) throw new Error('self-test: stale baseline entry kept');
  const stable = compareCounts({ 'eval/a.ts': 2 }, { 'eval/a.ts': 2 });
  if (stable.length !== 0) throw new Error('self-test: unchanged tree flagged');
  if (!isSeamFile('eval/providers.ts')) throw new Error('self-test: the seam file is not exempt');
  if (isSeamFile('eval/other.ts')) throw new Error('self-test: a non-seam file was exempted');
  if (SEAM_FILES.length !== 1) throw new Error('self-test: the seam allowlist is not a single file');
  console.log('provider-seams: self-test ok');
}

function main() {
  if (process.argv.includes('--self-test')) {
    selfTest();
    return;
  }
  const current = measure(ROOT);
  if (process.argv.includes('--update')) {
    const next = {
      note:
        'Legacy vendor literals, frozen by tools/check-provider-seams.mjs. The ratchet may only fall: ' +
        'new coupling fails as P1/P2, and a fall must be recorded here as P3. Migrate these files to ' +
        'eval/providers.ts and the package registry; do not add entries.',
      files: current,
    };
    writeFileSync(BASELINE, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`provider-seams: recorded ${Object.keys(current).length} files with legacy vendor literals`);
    return;
  }
  const baseline = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) : { files: {} };
  const problems = compareCounts(baseline.files ?? {}, current);
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  const total = Object.values(current).reduce((sum, count) => sum + count, 0);
  const seam = SEAM_FILES.map((file) => {
    const full = join(ROOT, file);
    return existsSync(full) ? scanText(readFileSync(full, 'utf8')).length : 0;
  }).reduce((sum, count) => sum + count, 0);
  console.log(`provider-seams: ${Object.keys(current).length} legacy files (${total} literals) match the baseline, no new coupling; ${SEAM_FILES.join(', ')} holds ${seam} vendor literals as profile data`);
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main();
}
