#!/usr/bin/env node
/**
 * A machine-readable memory of closed experiments, consulted before a paid dispatch.
 *
 * Rounds 241-245 measured, priced and closed most levers this repository can pull: the wide
 * backbone, the decoding mode, online synthetic examples, the corpus compound, candidate-pool
 * width, selector redesign and the five OpenSearch-SQL mechanisms. The conclusions live in a
 * 600 KB prose ledger, which is why round 245 still proposed the backbone as "the next paid
 * step" — a dispatch rounds 241 and 243 had already answered negatively for ¥110. This file
 * turns those conclusions into data a gate can read, so the same proposal is refused by name
 * before it spends a call.
 *
 * A lever is closed only when a *run* settled it: every closed entry names the evidence run and
 * the reason. "We decided not to" is not a closure. Unknown levers are allowed through but
 * flagged, so a genuinely new mechanism is never silently blocked; the registry is a memory,
 * not a permission system. `assertNotClosed` is the API a dispatch consults; the CLI validates
 * the registry and can check one id (`--check <id>`) for workflow preflight.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const REGISTRY = resolve(ROOT, 'eval/baseline/closed-levers.json');
const DOMAINS = ['text2sql', 'text2viz', 'text2cypher', 'text2sparql'];
const VERDICTS = ['closed', 'open'];

/**
 * One canonical spelling for a lever, applied to ids, aliases and lookups alike. A dispatch
 * must not be able to reopen a closed lever by capitalizing it, padding it or swapping its
 * separators — "Cross-Vendor", "CROSS-VENDOR", " cross-vendor " and "cross_vendor" are all the
 * same lever. Folding every non-alphanumeric run to '-' covers the spelling drift seen in the
 * wild without pretending the registry is a permission system: a genuinely new name still
 * resolves to nothing and passes as unregistered.
 */
export function normalizeName(name) {
  return String(name)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Structural completeness of the registry. Any violation is an issue, never a fall-through. */
export function validateRegistry(registry) {
  const issues = [];
  if (!registry || typeof registry !== 'object' || !Array.isArray(registry.levers)) {
    return ['CLOSED-LEVERS: registry has no levers array'];
  }
  const ids = new Set();
  const aliases = new Map();
  // Collect every id first, on normalized keys. An alias declared by an earlier lever may
  // collide with an id declared by a later one; checking ids incrementally misses exactly that
  // case, which is why the first draft let an alias shadow a closed lever's id and pass
  // validation. Normalization is applied here too so "cross_vendor" cannot sidestep the
  // collision check against an id spelled "cross-vendor".
  for (const lever of registry.levers) {
    if (lever && typeof lever === 'object' && typeof lever.id === 'string' && lever.id.trim() !== '') {
      ids.add(normalizeName(lever.id));
    }
  }
  const seenIds = new Set();
  for (const [i, lever] of registry.levers.entries()) {
    const at = `levers[${i}]`;
    if (!lever || typeof lever !== 'object') {
      issues.push(`CLOSED-LEVERS: ${at} is not an object`);
      continue;
    }
    if (typeof lever.id !== 'string' || lever.id.trim() === '') {
      issues.push(`CLOSED-LEVERS: ${at} has no id`);
    } else if (seenIds.has(normalizeName(lever.id))) {
      issues.push(`CLOSED-LEVERS: duplicate id ${lever.id}`);
    }
    if (typeof lever.id === 'string' && lever.id.trim() !== '') {
      seenIds.add(normalizeName(lever.id));
    }
    if (!DOMAINS.includes(lever.domain)) {
      issues.push(`CLOSED-LEVERS: ${at} has unknown domain ${JSON.stringify(lever.domain)}`);
    }
    if (!VERDICTS.includes(lever.verdict)) {
      issues.push(`CLOSED-LEVERS: ${at} has unknown verdict ${JSON.stringify(lever.verdict)}`);
    }
    if (lever.verdict === 'closed') {
      if (typeof lever.evidence !== 'string' || lever.evidence.trim() === '') {
        issues.push(`CLOSED-LEVERS: ${at} (${lever.id}) is closed but names no evidence`);
      }
      if (typeof lever.reason !== 'string' || lever.reason.trim() === '') {
        issues.push(`CLOSED-LEVERS: ${at} (${lever.id}) is closed but names no reason`);
      }
    }
    if (lever.aliases !== undefined) {
      if (!Array.isArray(lever.aliases)) {
        issues.push(`CLOSED-LEVERS: ${at} aliases is not an array`);
      } else {
        for (const alias of lever.aliases) {
          if (typeof alias !== 'string' || alias.trim() === '') {
            issues.push(`CLOSED-LEVERS: ${at} has an empty alias`);
            continue;
          }
          const key = normalizeName(alias);
          if (ids.has(key)) {
            issues.push(`CLOSED-LEVERS: alias ${alias} collides with a lever id`);
          }
          if (aliases.has(key)) {
            issues.push(`CLOSED-LEVERS: alias ${alias} is declared twice`);
          }
          aliases.set(key, lever.id);
        }
      }
    }
  }
  return issues;
}

/** Resolve an id through its own id or a declared alias, on normalized keys. */
function resolveLever(name, registry) {
  const key = normalizeName(name);
  for (const lever of registry.levers) {
    if (lever.id && normalizeName(lever.id) === key) return lever;
  }
  for (const lever of registry.levers) {
    if (Array.isArray(lever.aliases) && lever.aliases.some((a) => normalizeName(a) === key)) {
      return lever;
    }
  }
  return undefined;
}

/**
 * The dispatch-time check. A closed lever is refused with its evidence and reason in the
 * message; an unknown lever passes but is marked, so a new mechanism is never blocked.
 */
export function assertNotClosed(name, registry) {
  const lever = resolveLever(name, registry);
  if (lever === undefined) {
    return { allowed: true, unregistered: true, reason: `CLOSED-LEVERS: ${name} is not in the registry — record a verdict before repeatedly spending on it` };
  }
  if (lever.verdict === 'closed') {
    return {
      allowed: false,
      unregistered: false,
      reason: `CLOSED-LEVERS: ${name} (${lever.id}) is closed [${lever.evidence}]: ${lever.reason}`,
    };
  }
  return { allowed: true, unregistered: false, reason: `CLOSED-LEVERS: ${name} is open` };
}

function selfTest() {
  const issues = [];
  const mk = (over = {}) => ({
    id: 'x', domain: 'text2sql', verdict: 'closed', evidence: 'r1', reason: 'because', ...over,
  });
  const reg = { levers: [mk()] };
  const expectIssues = (r, label, needle) => {
    const got = validateRegistry(r).join(' ');
    if (!got.match(needle)) issues.push(`self-test ${label}: expected /${needle}/, got ${JSON.stringify(got)}`);
  };
  expectIssues({ levers: [mk({ evidence: undefined })] }, 'no evidence', /evidence/i);
  expectIssues({ levers: [mk({ reason: '' })] }, 'no reason', /reason/i);
  expectIssues({ levers: [mk(), mk({ id: 'x' })] }, 'duplicate', /duplicate/i);
  expectIssues({ levers: [mk({ verdict: 'maybe' })] }, 'verdict', /verdict/i);
  expectIssues({ levers: [mk({ domain: 'sql' })] }, 'domain', /domain/i);
  expectIssues({ levers: [mk({ aliases: ['y'] }), mk({ id: 'y' })] }, 'alias collision', /alias/i);
  if (validateRegistry(reg).length !== 0) issues.push('self-test: a valid registry produced issues');
  const closed = assertNotClosed('x', reg);
  if (closed.allowed) issues.push('self-test: a closed lever was allowed');
  if (!assertNotClosed('new', reg).allowed || !assertNotClosed('new', reg).unregistered) {
    issues.push('self-test: an unknown lever was not allowed-and-flagged');
  }
  if (!assertNotClosed('x', { levers: [mk({ verdict: 'open', evidence: undefined, reason: 'pending' })] }).allowed) {
    issues.push('self-test: an open lever was refused');
  }
  const aliased = { levers: [mk({ aliases: ['alias-x'] })] };
  if (assertNotClosed('alias-x', aliased).allowed) issues.push('self-test: a closed alias was allowed');
  if (assertNotClosed('Alias_X', aliased).allowed) {
    issues.push('self-test: a respelled closed alias was allowed');
  }
  if (assertNotClosed(' CROSS-VENDOR ', { levers: [mk({ id: 'cross-vendor' })] }).allowed) {
    issues.push('self-test: a respelled closed id was allowed');
  }
  if (validateRegistry({ levers: [mk({ aliases: ['cross_vendor'] }), mk({ id: 'cross-vendor' })] }).length === 0) {
    issues.push('self-test: a normalized alias/id collision was not reported');
  }
  return issues;
}

function main() {
  const registry = JSON.parse(readFileSync(REGISTRY, 'utf8'));
  const issues = validateRegistry(registry);
  if (issues.length > 0) {
    for (const issue of issues) console.error(issue);
    process.exit(1);
  }
  const check = process.argv[2] === '--check' ? process.argv[3] : undefined;
  if (check !== undefined) {
    const verdict = assertNotClosed(check, registry);
    console.error(verdict.reason);
    process.exit(verdict.allowed ? 0 : 1);
  }
  const closed = registry.levers.filter((lever) => lever.verdict === 'closed').length;
  console.log(`closed levers: ${closed}/${registry.levers.length} registered, every closed entry has evidence and a reason`);
}

if (process.argv[2] === '--self-test') {
  const issues = selfTest();
  for (const issue of issues) console.error(issue);
  if (issues.length > 0) process.exit(1);
  console.log('closed-lever self-test: no evidence, no reason, duplicate id, unknown verdict, unknown domain, alias collision, normalized alias/id collision, closed refusal, respelled id/alias refusal, open pass, unknown-flag and alias resolution all behave');
} else if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  main();
}
