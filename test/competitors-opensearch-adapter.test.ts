/**
 * OpenSearch-SQL is the strongest training-free Text2SQL system and the one this repository cites
 * most, yet for many rounds it was cited at GPT-4o's number and never run on this runner. The whole
 * point of the competitor instrument is to remove the model coordinate, so the adapter below has to
 * hold everything of theirs fixed except *how a request is addressed*: endpoint, key and model name
 * move to the environment. These tests pin that contract before a dispatch can spend a call.
 *
 * They also pin the harder half: OpenSearch-SQL reads its own `data_preprocess/dev.json`,
 * `fewshot/questions.json` and a pre-built BGE embedding directory, not our subset. A runner that
 * forgot to translate our subset into that shape would either run zero questions or, worse, score a
 * stale preprocessed file from a previous split. So the runner has to rebuild those inputs from
 * `BIRD_SPLIT` and the subset, and the tests say so.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const PATCH = join(ROOT, 'eval/competitors/patches/opensearch-sql-deepseek.patch');
const RUNNER = join(ROOT, '.github/competitors/opensearch-sql.sh');
const WORKFLOW = readFileSync(join(ROOT, '.github/workflows/competitors.yml'), 'utf8');
const PINS = join(ROOT, 'eval/competitors/pins.json');
const PIN_COMMIT = 'eaed67e84d8cdeb4187812a9c85528bb03914f7d';

describe('OpenSearch-SQL has a DeepSeek adapter before it can be dispatched', () => {
  it('ships a patch written against the pinned commit', () => {
    expect(existsSync(PATCH), PATCH).toBe(true);
    const text = readFileSync(PATCH, 'utf8');
    expect(text).toContain(PIN_COMMIT);
    expect(text).toMatch(/^diff --git /mu);
  });

  it('moves the endpoint, key and model name to the environment, nothing else', () => {
    const text = readFileSync(PATCH, 'utf8');
    // The two hardcoded empty strings in `gpt_req.get_ans` are the entire model coordinate.
    expect(text).toMatch(/getenv\(["']OPENAI_BASE_URL["']/);
    expect(text).toMatch(/getenv\(["']OPENAI_API_KEY["']/);
    expect(text).toMatch(/getenv\(["']LLM_MODEL["']/);
    // The method under test — the pipeline nodes and their prompts — is untouched. A patch that
    // rewrote `all_prompt.py` or a pipeline node would change the method, not the coordinate.
    expect(text).not.toMatch(/diff --git a\/src\/llm\/all_prompt\.py/);
    expect(text).not.toMatch(/diff --git a\/src\/pipeline\//);
  });

  it('keeps every pipeline node theirs: the comparison is whole-pipeline', () => {
    const text = readFileSync(PATCH, 'utf8');
    // Only the request addressing is adapted. If the patch disabled the BGE retrieval or the vote,
    // it would no longer be OpenSearch-SQL and the score would be about a different system.
    expect(text).not.toMatch(/diff --git a\/run\/run_main\.sh/);
  });
});

describe('the OpenSearch-SQL runner feeds it our questions, in its own shape', () => {
  // Read inside each case: a missing runner must fail each assertion on its own, not abort the
  // whole file at collection with an ENOENT and hide which contracts are unmet.
  const body = (): string => readFileSync(RUNNER, 'utf8');

  it('exists and refuses to write a partial prediction file', () => {
    expect(existsSync(RUNNER), RUNNER).toBe(true);
    expect(body()).toContain('set -euo pipefail');
  });

  it('rebuilds the data_preprocess/dev.json from our subset, so no stale split is scored', () => {
    expect(body()).toMatch(/data_preprocess/);
    expect(body()).toMatch(/dev\.json/);
    // The subset path is the one the workflow cut for both pipelines.
    expect(body()).toContain('${COMPETITOR}-subset.json');
  });

  it('names the model coordinate from the environment, never a literal', () => {
    expect(body()).toContain('${LLM_MODEL}');
    // Endpoint and key are read from the environment with a fallback; the assertion is about the
    // variable being consulted, not the exact `${VAR:-default}` spelling of the fallback.
    expect(body()).toMatch(/OPENAI_BASE_URL/);
    expect(body()).toMatch(/OPENAI_API_KEY/);
  });

  it('copies the voted predictions to the path the scorer reads', () => {
    expect(body()).toContain('predictions.json');
    expect(body()).toMatch(/-vote/);
  });

  // The pinned run_main.sh does not end its range line at `1`: it is `end=1  #结束行`, two spaces
  // and a trailing comment. A `$`-anchored sed silently rewrites nothing and the pipeline answers
  // exactly one question while the paired arm answers all 346 — a run that burns its BGE index and
  // every model call to produce a one-row pair. Run the runner's own sed against a copy of the real
  // line so this fails here, not after an hour on the dispatch (run 46274770789).
  const rewriteEnd = (line: string): string => {
    const cmd = body()
      .split('\n')
      .find((text) => text.includes('sed -i') && text.includes('end=1'))
      ?.trim()
      .replace(/\$\{N\}/g, '346');
    if (cmd === undefined) throw new Error('the runner has no end-line rewrite');
    const dir = mkdtempSync(join(tmpdir(), 'oss-end-'));
    try {
      execFileSync('mkdir', ['-p', join(dir, 'run')]);
      writeFileSync(join(dir, 'run/run_main.sh'), `${line}\n`);
      execFileSync('bash', ['-c', cmd], { cwd: dir });
      return readFileSync(join(dir, 'run/run_main.sh'), 'utf8').trim();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('rewrites the range end even when the pin carries a trailing comment', () => {
    expect(rewriteEnd('end=1  #结束行')).toBe('end=346  #结束行');
  });

  it('keeps a bare end=1 working, so the rewrite is not comment-specific', () => {
    expect(rewriteEnd('end=1')).toBe('end=346');
  });

  it('does not touch a neighbouring engine line while rewriting the range', () => {
    expect(rewriteEnd("engine1='gpt-4o-0513'")).toBe("engine1='gpt-4o-0513'");
  });
});

describe('the pin and the dispatch menu agree', () => {
  const pins = JSON.parse(readFileSync(PINS, 'utf8'));

  it('pins OpenSearch-SQL with an adapter, a numbering and every field the workflow reads', () => {
    const pin = pins['opensearch-sql'];
    expect(pin).toBeTruthy();
    expect(pin.repo).toBe('OpenSearch-AI/OpenSearch-SQL');
    expect(pin.commit).toBe(PIN_COMMIT);
    expect(pin.license).toBe('MIT');
    expect(pin.patch).toBe('eval/competitors/patches/opensearch-sql-deepseek.patch');
    expect(['question-id', 'position']).toContain(pin.numbering);
    expect(pin.modelHook).toBeTruthy();
    expect(pin.requirements).toBeTruthy();
  });

  it('offers opensearch-sql in the competitor menu, or no dispatch can reach it', () => {
    const block = WORKFLOW.slice(WORKFLOW.indexOf('competitor:'), WORKFLOW.indexOf('stage:'));
    expect(block).toContain('- opensearch-sql');
  });
});

describe('the table manifest is built from the split, never an empty placeholder', () => {
  // Run 46475719032 burned 80 minutes of BGE indexing and model calls for nothing: this runner
  // read Bird/dev/dev_tables.json (which does not exist in the checkout), wrote an empty [] to
  // Bird/data_preprocess/tables.json, and all 346 generate_db_schema nodes died with
  // "['column_names','table_names'] not found in axis". The split's own dev_tables.json has the
  // real schema. The preparer is standalone so it can be executed here against real fixtures.
  const PREPARER = join(ROOT, '.github/competitors/opensearch-tables.py');
  const FIXTURE = join(ROOT, 'test/fixtures/opensearch-dev-tables.json');
  const body = (): string => readFileSync(RUNNER, 'utf8');

  it('ships a standalone preparer script', () => {
    expect(existsSync(PREPARER), PREPARER).toBe(true);
  });

  it('writes a non-empty, column-complete manifest restricted to the subset databases', () => {
    expect(existsSync(PREPARER)).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), 'oss-tables-'));
    try {
      const subset = [
        { question_id: 1, db_id: 'financial', question: 'q1' },
        { question_id: 2, db_id: 'formula_1', question: 'q2' },
        { question_id: 3, db_id: 'not_in_manifest', question: 'q3' },
      ];
      const subsetPath = join(dir, 'subset.json');
      const outPath = join(dir, 'tables.json');
      writeFileSync(subsetPath, JSON.stringify(subset));
      execFileSync('python3', [PREPARER, subsetPath, FIXTURE, outPath]);
      const tables = JSON.parse(readFileSync(outPath, 'utf8'));
      expect(Array.isArray(tables)).toBe(true);
      expect(tables.length).toBe(2); // the two subset databases actually present in the manifest
      expect(tables.map((t: any) => t.db_id).sort()).toEqual(['financial', 'formula_1']);
      for (const t of tables) {
        expect(Array.isArray(t.column_names)).toBe(true);
        expect(t.column_names.length).toBeGreaterThan(0);
        expect(Array.isArray(t.table_names)).toBe(true);
        expect(t.table_names.length).toBeGreaterThan(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails loudly and writes no file when the manifest is missing, instead of emitting []', () => {
    expect(existsSync(PREPARER)).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), 'oss-tables-missing-'));
    try {
      const subsetPath = join(dir, 'subset.json');
      writeFileSync(subsetPath, JSON.stringify([{ question_id: 1, db_id: 'financial' }]));
      const outPath = join(dir, 'tables.json');
      expect(() =>
        execFileSync('python3', [PREPARER, subsetPath, join(dir, 'no-such-manifest.json'), outPath], {
          stdio: 'pipe',
        }),
      ).toThrow();
      expect(existsSync(outPath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails when no subset database is in the manifest, rather than writing an empty file', () => {
    expect(existsSync(PREPARER)).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), 'oss-tables-nomatch-'));
    try {
      const subsetPath = join(dir, 'subset.json');
      writeFileSync(subsetPath, JSON.stringify([{ question_id: 1, db_id: 'absent_db' }]));
      const outPath = join(dir, 'tables.json');
      expect(() =>
        execFileSync('python3', [PREPARER, subsetPath, FIXTURE, outPath], { stdio: 'pipe' }),
      ).toThrow();
      expect(existsSync(outPath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sources the manifest from the split cache, not the competitor checkout', () => {
    const lines = body().split('\n');
    expect(body()).toContain('${SPLIT_ROOT}/dev_tables.json');
    // The old, non-existent source must not be read. Comments may name it as history, but no
    // executable line may open it: reading it was the root cause of run 46475719032.
    const reads = lines.filter(
      (line) =>
        line.trim().startsWith('#') === false &&
        /open\(["'][^"']*Bird\/dev\/dev_tables\.json/.test(line),
    );
    expect(reads).toEqual([]);
  });

  it('guards xargs against empty input so a missing vote is a clear error, not a directory read', () => {
    const voteFind = body()
      .split('\n')
      .find((line) => line.includes('find results') && line.includes('-vote.json'));
    expect(voteFind).toBeDefined();
    expect(voteFind).toMatch(/xargs[^\n]*(--no-run-if-empty|\s-r\s|\s-r$)/);
  });
});
