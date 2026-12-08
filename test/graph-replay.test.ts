/**
 * The replay's reading: a rewrite measured against statements a paid run already produced.
 *
 * The number this tool prints is the one that decides whether a rewrite is worth dispatching, so
 * what is tested here is what could make that number wrong: a replay over an arm whose statements
 * never had the earlier rewrites (a pipeline this repository does not have), a case the paid run
 * refused before writing a statement, and a regression — which must be printed rather than
 * averaged into the total.
 *
 * The end-to-end cases load the cinema fixture and run real statements, because the only part of a
 * replay worth trusting is the part that executes.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ReplayRefused, cli, formatReplay, main, replayValueLinking, summarise } from '../eval/graph/replay.js';
import type { ReplayChange } from '../eval/graph/replay.js';

const ROOT = mkdtempSync(join(tmpdir(), 'graph-replay-'));

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

/** An artifact on disk, shaped the way the runner writes one. */
function artifact(name: string, payload: unknown): string {
  const path = join(ROOT, name);
  writeFileSync(path, JSON.stringify(payload));
  return path;
}

/** A case the paid run recorded, with only the fields a replay reads. */
function recorded(id: string, outcome: string, query?: string) {
  return { id, category: 'multi-hop', question: '', outcome, goldRows: 1, ...(query === undefined ? {} : { query }) };
}

describe('replayValueLinking — the rewrite measured against statements already paid for', () => {
  it('turns a name the store holds under another label into a passing answer', async () => {
    // The measured shape, verbatim: the model wrote `(a:Actor)...a.stageName` and Mira Kestrel is a
    // `Director` whose name sits in `fullName`. Both halves move, and the answer becomes the gold's.
    const path = artifact('wrong-label.json', {
      suite: 'cinema',
      arm: 'llm-trim',
      readings: [
        {
          cases: [
            recorded(
              'hop-kestrel-birthplace-films',
              'rejected',
              "MATCH (`a`:`Actor`)-[:`bornIn`]->(`c`:`Country`), (`f`:`Film`)-[:`filmedIn`]->(`c`) WHERE `a`.`stageName` = 'Mira Kestrel' RETURN `f`.`title`",
            ),
          ],
        },
      ],
    });
    const reading = await replayValueLinking(path);
    expect(reading.before).toEqual({ passed: 0, total: 1 });
    expect(reading.after).toEqual({ passed: 1, total: 1 });
    expect(reading.gained).toEqual(['hop-kestrel-birthplace-films']);
    expect(reading.lost).toEqual([]);
    expect(reading.changes[0]?.rewrote).toBe(true);
    expect(reading.changes[0]?.relinked).toEqual(['Mira Kestrel Actor.stageName to Director.fullName']);
  });

  it('leaves a statement that already says the right label alone, and says it rewrote nothing', async () => {
    // Idempotence, and not by accident: relinking a statement that has already been relinked finds
    // the constant where the store holds it and changes nothing. That is what makes replaying an
    // `llm-link` artifact a test of the rewrite rather than a second measurement of it.
    const path = artifact('right-label.json', {
      suite: 'cinema',
      arm: 'llm-link',
      readings: [
        {
          cases: [
            recorded(
              'hop-kestrel-birthplace-films',
              'passed',
              "MATCH (a:Director)-[:bornIn]->(c:Country), (f:Film)-[:filmedIn]->(c) WHERE a.fullName = 'Mira Kestrel' RETURN f.title",
            ),
          ],
        },
      ],
    });
    const reading = await replayValueLinking(path);
    expect(reading.before).toEqual(reading.after);
    expect(reading.changes[0]?.rewrote).toBe(false);
    expect(reading.changes[0]?.relinked).toEqual([]);
  });

  it('counts a case the paid run refused without a statement, in both columns', async () => {
    // A refusal that recorded no query has nothing to rewrite, and dropping it would change the
    // denominator under a number that still looks comparable — the same rule the board holds.
    const path = artifact('no-query.json', {
      suite: 'cinema',
      arm: 'llm-trim',
      readings: [{ cases: [recorded('hop-castmates-of-okada', 'rejected')] }],
    });
    const reading = await replayValueLinking(path);
    expect(reading.before).toEqual({ passed: 0, total: 1 });
    expect(reading.after).toEqual({ passed: 0, total: 1 });
    expect(reading.changes[0]).toMatchObject({ rewrote: false, query: '' });
  });

  it('reports a statement the engine refuses as unexecutable rather than as a wrong answer', async () => {
    // The distinction the arm keeps is kept here too: a statement nobody can run and a statement
    // that runs and answers something else are different failures with different next steps.
    const path = artifact('unexecutable.json', {
      suite: 'cinema',
      arm: 'llm-trim',
      readings: [{ cases: [recorded('exact-long-films', 'rejected', 'MATCH (x:NoSuchLabel) RETURN x.code')] }],
    });
    const reading = await replayValueLinking(path);
    expect(reading.changes[0]?.after).toBe('unexecutable');
    expect(reading.after).toEqual({ passed: 0, total: 1 });
  });

  it('skips a case the corpus no longer has, rather than inventing a gold for it', async () => {
    // An artifact outlives the corpus it was taken on. A case id the corpus dropped cannot be scored
    // — there is no gold to score it against — and carrying it into the denominator would count a
    // question nobody can answer.
    const path = artifact('retired-case.json', {
      suite: 'cinema',
      arm: 'llm-trim',
      readings: [{ cases: [recorded('a-case-the-corpus-no-longer-has', 'passed', 'MATCH (n:Film) RETURN n.title')] }],
    });
    const reading = await replayValueLinking(path);
    expect(reading.changes).toEqual([]);
    expect(reading.before).toEqual({ passed: 0, total: 0 });
  });

  it('counts a statement that runs and answers something else as a failure, not as unexecutable', async () => {
    // The two are different next steps: an answer that runs and disagrees is a wrong statement, and
    // one the engine refuses is a statement nobody can run. Folding them would hide which happened.
    const path = artifact('wrong-answer.json', {
      suite: 'cinema',
      arm: 'llm-trim',
      readings: [{ cases: [recorded('exact-long-films', 'failed', "MATCH (f:Film) WHERE f.runtime > 900 RETURN f.title")] }],
    });
    const reading = await replayValueLinking(path);
    expect(reading.changes[0]?.after).toBe('failed');
  });

  it('reads one gold once however many samples the artifact holds', async () => {
    // Three samples of one question are three statements and one gold. Re-running the gold per
    // sample would make the ruler a function of how many samples were bought.
    const query = "MATCH (a:Director)-[:bornIn]->(c:Country), (f:Film)-[:filmedIn]->(c) WHERE a.fullName = 'Mira Kestrel' RETURN f.title";
    const path = artifact('three-samples.json', {
      suite: 'cinema',
      arm: 'llm-trim',
      readings: [
        { cases: [recorded('hop-kestrel-birthplace-films', 'passed', query)] },
        { cases: [recorded('hop-kestrel-birthplace-films', 'passed', query)] },
        { cases: [recorded('hop-kestrel-birthplace-films', 'passed', query)] },
      ],
    });
    const reading = await replayValueLinking(path);
    expect(reading.readings).toBe(3);
    expect(reading.before).toEqual({ passed: 3, total: 3 });
    expect(reading.after).toEqual({ passed: 3, total: 3 });
  });
});

describe('replayValueLinking — what it refuses to replay', () => {
  it('refuses an arm whose statements never had the earlier rewrites', async () => {
    // Value linking is the last step. Replaying it over `llm` would be a pipeline this repository
    // does not have — arrows unrepaired, identifiers untrimmed — and a number for that pipeline
    // would describe an arm nobody can dispatch.
    const path = artifact('wrong-arm.json', { suite: 'cinema', arm: 'llm', readings: [{ cases: [] }] });
    await expect(replayValueLinking(path)).rejects.toBeInstanceOf(ReplayRefused);
    await expect(replayValueLinking(path)).rejects.toThrow(/needs one of llm-trim, llm-link/);
  });

  it('refuses a document that names no suite', async () => {
    const path = artifact('no-suite.json', { arm: 'llm-trim', readings: [{ cases: [] }] });
    await expect(replayValueLinking(path)).rejects.toThrow(/names no suite/);
  });

  it('refuses an artifact with no readings, because a replay of nothing is not a reading', async () => {
    const path = artifact('no-readings.json', { suite: 'cinema', arm: 'llm-trim', readings: [] });
    await expect(replayValueLinking(path)).rejects.toThrow(/has no readings/);
  });

  it('refuses a file that is not an artifact at all', async () => {
    // `null` parses and is not an object: a truncated artifact and an empty one are the same thing
    // to a reader that would otherwise reach for `suite` on it.
    const path = artifact('null.json', null);
    await expect(replayValueLinking(path)).rejects.toThrow(/is not an artifact/);
  });

  it('refuses a reading with no case list', async () => {
    const path = artifact('no-cases.json', { suite: 'cinema', arm: 'llm-trim', readings: [{}] });
    await expect(replayValueLinking(path)).rejects.toThrow(/reading with no cases/);
  });

  it('refuses a suite whose schema has no labels, because value linking is a graph rewrite', async () => {
    const path = artifact('sparql.json', { suite: 'sparql', arm: 'llm-trim', readings: [{ cases: [] }] });
    await expect(replayValueLinking(path)).rejects.toThrow(/has no labels/);
  });
});

describe('summarise and formatReplay — the flips, and the one line a reader must not miss', () => {
  const change = (id: string, before: ReplayChange['before'], after: ReplayChange['after'], rewrote = true): ReplayChange => ({
    id,
    before,
    after,
    rewrote,
    relinked: rewrote ? [`${id} moved`] : [],
    query: 'MATCH (n) RETURN n',
  });

  it('counts each direction separately, so a swap cannot read as progress', () => {
    // One gained and one lost is zero net and two facts. A tool that printed the net would report a
    // rewrite that breaks one question for every one it fixes as no change at all.
    const summary = summarise('cinema', 'llm-trim', 1, [
      change('a', 'rejected', 'passed'),
      change('b', 'passed', 'failed'),
      change('c', 'passed', 'passed', false),
    ]);
    expect(summary.before).toEqual({ passed: 2, total: 3 });
    expect(summary.after).toEqual({ passed: 2, total: 3 });
    expect(summary.gained).toEqual(['a']);
    expect(summary.lost).toEqual(['b']);
  });

  it('prints a regression by name, on its own line', () => {
    const text = formatReplay(summarise('cinema', 'llm-trim', 1, [change('b', 'passed', 'failed')]));
    expect(text).toContain('REGRESSION b');
  });

  it('prints how many statements the rewrite touched, not just how many it changed the answer to', () => {
    // A rewrite that touches a statement and changes nothing is a different fact from one that never
    // fires: the first is a rewrite that fires and is not enough, the second is a rewrite that cannot
    // see the case. Both read `+0` in the totals.
    const text = formatReplay(
      summarise('cinema', 'llm-trim', 1, [change('a', 'failed', 'failed'), change('b', 'passed', 'passed', false)]),
    );
    expect(text).toContain('rewrote 1 statement(s) of 2');
  });
});

describe('the replay CLI', () => {
  it('names its usage and returns 1 when no artifact is given', async () => {
    expect(await main([])).toBe(1);
  });

  it('returns 1 and names the file when an artifact is refused, rather than throwing', async () => {
    // One mislabelled artifact must not hide the readings of the others, and a stack trace would.
    const path = artifact('cli-wrong-arm.json', { suite: 'cinema', arm: 'llm', readings: [{ cases: [] }] });
    expect(await main([path])).toBe(1);
  });

  it('does nothing when it is imported rather than run', async () => {
    // The guard, as a call: importing this module in a test must not start a replay.
    expect(await cli(undefined, 'file:///nowhere.js')).toBeUndefined();
  });

  it('runs the artifacts it is given when it is the entry point', async () => {
    // Both answers to "was this the entry point" are calls a test can make: this is the true one,
    // with the module URL naming this file and the argv naming it too.
    const path = artifact('cli-ok.json', {
      suite: 'cinema',
      arm: 'llm-trim',
      readings: [{ cases: [recorded('hop-castmates-of-okada', 'rejected')] }],
    });
    const self = fileURLToPath(import.meta.url);
    expect(await cli(self, new URL(`file://${self}`).href, [path])).toBe(0);
  });
});
