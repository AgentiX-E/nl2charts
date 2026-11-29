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
import { existsSync, readFileSync } from 'node:fs';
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
