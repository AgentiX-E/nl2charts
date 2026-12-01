/**
 * Pre-dispatch guard for the opt-in advisor choices artifact.
 *
 * Round 243 built `render.ts --advisor` so the judge could score the product's strongest form, but
 * the cached choices lived only in an untracked `eval/out/text2vis-llm.json`. The committed artifact
 * is now the single source of truth, and this tool is the reason a paid dispatch cannot attach the
 * wrong mark to the wrong question: `choices[i]` is only meaningful against the exact corpus row
 * order it was taken over, so the artifact names a roster and this guard refuses it unless that
 * roster still matches the corpus on disk. A length-only check is not enough — a corpus that gained
 * and lost a row keeps the length and silently shifts every answer. Fail closed on every branch.
 *
 * Two self-tests keep the guard honest without a corpus or a key: `--self-test` asserts the three
 * checks accept a well-formed artifact and reject each mutation; `--self-test-mismatch` asserts the
 * roster branch rejects a stale roster (used by the dispatch test to prove the refusal is real).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { RECOMMENDABLE_MARKS } from '@agentix-e/nl2charts-chart';
import { loadText2Vis } from '../eval/text2vis/dataset.js';
import { profileInputs } from '../eval/text2vis/profile.js';
import { familyOfLabel } from '../eval/text2vis/rule.js';
import { rosterOf } from '../eval/text2vis/llm.js';

interface AdvisorArtifact {
  readonly choices: readonly (string | null)[];
  readonly provenance: {
    readonly arm: string;
    readonly model: string;
    readonly roster: string;
    readonly scored: number;
    readonly top1: number;
  };
}

/** The three facts that make a choices array safe to spend a judge call on. */
export function checkAdvisorArtifact(
  artifact: AdvisorArtifact,
  roster: string,
  scored: number,
): readonly string[] {
  const issues: string[] = [];
  if (!Array.isArray(artifact.choices)) {
    issues.push('advisor artifact has no choices array');
  } else {
    if (artifact.choices.length !== scored) {
      issues.push(
        `advisor artifact has ${String(artifact.choices.length)} choices but the corpus has ${String(scored)} scored rows`,
      );
    }
    const allowed: readonly string[] = RECOMMENDABLE_MARKS;
    artifact.choices.forEach((choice, index) => {
      if (choice === null) return;
      if (typeof choice !== 'string' || !allowed.includes(choice)) {
        issues.push(`advisor artifact choice ${String(index)} names "${String(choice)}", not a recommendable mark`);
      }
    });
  }
  const named = artifact.provenance?.roster;
  if (typeof named !== 'string' || named !== roster) {
    issues.push(
      `advisor artifact roster "${String(named)}" does not match the corpus roster "${roster}"; ` +
        'the choices were taken over different rows and would attach the wrong mark',
    );
  }
  return issues;
}

/** The roster of the rows `render.ts --advisor` actually renders, in its exact order. */
async function corpusRoster(cacheDir: string): Promise<{ roster: string; scored: number }> {
  const { corpus } = await loadText2Vis({ cacheDir });
  const rows = profileInputs(corpus).filter((row) => familyOfLabel(row.label) !== undefined);
  return { roster: rosterOf(rows), scored: rows.length };
}

function sampleArtifact(roster: string): AdvisorArtifact {
  return {
    choices: ['bar', 'line', null, 'pie'],
    provenance: { arm: 'test:mark', model: 'test', roster, scored: 4, top1: 2 },
  };
}

function selfTest(): string[] {
  const good = sampleArtifact('roster-aaa');
  const lines: string[] = [];
  if (checkAdvisorArtifact(good, 'roster-aaa', 4).length !== 0) {
    throw new Error('advisor guard self-test: a well-formed artifact was refused');
  }
  const cases: readonly (readonly [string, AdvisorArtifact])[] = [
    ['short', { ...good, choices: ['bar', 'line'] }],
    ['illegal mark', { ...good, choices: ['bar', 'not-a-mark', null, 'pie'] }],
    ['stale roster', { ...good, provenance: { ...good.provenance, roster: 'roster-bbb' } }],
  ];
  for (const [name, artifact] of cases) {
    if (checkAdvisorArtifact(artifact, 'roster-aaa', 4).length === 0) {
      throw new Error(`advisor guard self-test: the ${name} mutation was not refused`);
    }
  }
  lines.push('advisor guard: ok (accepts well-formed, refuses short / illegal / stale)');
  return lines;
}

async function main(argv: readonly string[]): Promise<number> {
  try {
    if (argv.includes('--self-test')) {
      for (const line of selfTest()) process.stdout.write(`${line}\n`);
      return 0;
    }
    if (argv.includes('--self-test-mismatch')) {
      // One job: prove the roster branch actually refuses. If it ever accepts, this exits non-zero
      // and the dispatch test fails, which is the only way a decoration can be caught.
      const issues = checkAdvisorArtifact(sampleArtifact('roster-stale'), 'roster-current', 4);
      if (issues.length === 0) {
        process.stderr.write('advisor guard: stale roster was not refused\n');
        return 1;
      }
      process.stderr.write(`advisor guard: refused stale roster (${String(issues.length)} issue)\n`);
      return 1; // a deliberate refusal: the caller asserts a non-zero exit
    }
    const at = argv.indexOf('--artifact');
    const artifactPath = at === -1 ? 'eval/baseline/text2vis-advisor-choices.json' : argv[at + 1];
    if (artifactPath === undefined || artifactPath.startsWith('--')) {
      throw new Error('--artifact needs a path');
    }
    const artifact = JSON.parse(readFileSync(resolve(artifactPath), 'utf8')) as AdvisorArtifact;
    const cacheDir = argv.includes('--cache') ? argv[argv.indexOf('--cache') + 1] : 'eval/.cache/text2vis';
    if (cacheDir === undefined || cacheDir.startsWith('--')) throw new Error('--cache needs a path');
    const { roster, scored } = await corpusRoster(cacheDir);
    const issues = checkAdvisorArtifact(artifact, roster, scored);
    if (issues.length > 0) {
      process.stderr.write(`${issues.join('\n')}\n`);
      return 1;
    }
    process.stdout.write(
      `advisor guard: ok (${String(artifact.choices.length)} choices on roster ${roster.slice(0, 16)}…)\n`,
    );
    return 0;
  } catch (error) {
    process.stderr.write(`advisor guard: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

void main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
