/**
 * The entry guard, and the failure it exists for.
 *
 * Round 314's first dispatch reported thirteen green steps and produced no artifact: `load.ts` and
 * `real.ts` exported `main` and never called it, so `tsx file.ts` imported a module and exited zero.
 * These cases pin the line between the two callers, and the workflow case pins the reason nobody
 * noticed — an upload step configured to warn.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { isEntry, runIfEntry } from '../eval/graph/entry.js';

afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe('isEntry', () => {
  it('is true only when the module is the program', () => {
    expect(isEntry(undefined, 'file:///anything')).toBe(false);
    expect(isEntry('/tmp/a.ts', 'file:///tmp/a.ts')).toBe(true);
    expect(isEntry('/tmp/a.ts', 'file:///tmp/b.ts')).toBe(false);
  });
});

describe('runIfEntry', () => {
  it('does nothing when the file was imported rather than executed', async () => {
    const program = vi.fn(() => 0);
    runIfEntry(undefined, 'file:///anything', program);
    await Promise.resolve();
    expect(program).not.toHaveBeenCalled();
  });

  it('runs the program and adopts the exit code it returns', async () => {
    runIfEntry('/tmp/a.ts', 'file:///tmp/a.ts', () => 3);
    await vi.waitFor(() => expect(process.exitCode).toBe(3));
  });

  it('turns a thrown refusal into a non-zero exit and one printed line', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    runIfEntry('/tmp/a.ts', 'file:///tmp/a.ts', () => {
      throw new Error('--kg is required');
    });
    await vi.waitFor(() => expect(process.exitCode).toBe(1));
    expect(spy).toHaveBeenCalledWith('--kg is required');
  });

  it('prints a thrown value that is not an Error rather than crashing the reporter', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    runIfEntry('/tmp/a.ts', 'file:///tmp/a.ts', () => {
      // A transport that rejects with a string is reachable from user code.
      throw 'plain refusal';
    });
    await vi.waitFor(() => expect(process.exitCode).toBe(1));
    expect(spy).toHaveBeenCalledWith('plain refusal');
  });
});

describe('the benchmark workflow treats a missing artifact as a failure', () => {
  it('refuses a dispatch that produced no artifact, and merges only when all seven arrived', () => {
    // The upload step that hid round 314's no-op was `if-no-files-found: warn`: a job that measured
    // nothing uploaded nothing and passed. A missing artifact is a failed measurement.
    const workflow = readFileSync(new URL('../.github/workflows/graph-real.yml', import.meta.url), 'utf8');
    const uploads = workflow.split('uses: actions/upload-artifact').slice(1);
    expect(uploads).toHaveLength(2);
    for (const block of uploads) {
      expect(block.split('steps:')[0]).toContain('if-no-files-found: error');
    }
  });

  it('measures the subgraph column, and writes it where the merge cannot read it as a shard', () => {
    // Two ways for this wiring to go quietly wrong: the step never runs (the column is claimed and
    // not produced), or its file lands beside the readings (the merge reads every `*.json` there as
    // a shard, and a psjs report has no `graph` to merge under — it would look like a corrupt shard).
    const workflow = readFileSync(new URL('../.github/workflows/graph-real.yml', import.meta.url), 'utf8');
    expect(workflow).toContain('eval/graph/psjs.ts');
    expect(workflow).toContain('--out eval/out/psjs/psjs-${{ matrix.graph }}.json');
  });

  it('pools the subgraph column in the merge job, and uploads the two columns together', () => {
    // A per-graph column with no pool is a column the board cannot show: the overall row is the only
    // place the number sits beside EX. And the pair is uploaded by one step because the merge refuses
    // to write the second file unless the two agree — a pair that arrived separately could not be
    // told apart from a pair that had been checked.
    const workflow = readFileSync(new URL('../.github/workflows/graph-real.yml', import.meta.url), 'utf8');
    const merge = workflow.slice(workflow.indexOf('Pool the shards'));
    expect(merge).toContain('--psjs eval/out/shards/psjs');
    expect(merge).toContain('--psjs-out eval/out/psjs-pooled.json');
    const pooledUpload = merge.slice(merge.indexOf('uses: actions/upload-artifact'));
    expect(pooledUpload).toContain('eval/out/psjs-pooled.json');
  });

  it('measures the executable column in the same job, and pools it beside the other two', () => {
    // The column is only worth having beside the other two: alone it says the engine accepted a
    // statement, which EX already implies for every question it scored. It is measured on the store
    // the reading just ran on, so it costs job time and no tokens.
    const workflow = readFileSync(new URL('../.github/workflows/graph-real.yml', import.meta.url), 'utf8');
    expect(workflow).toContain('eval/graph/executable.ts');
    expect(workflow).toContain('--out eval/out/executable/executable-${{ matrix.graph }}.json');
    const merge = workflow.slice(workflow.indexOf('Pool the shards'));
    expect(merge).toContain('--executable eval/out/shards/executable');
    expect(merge).toContain('--executable-out eval/out/executable-pooled.json');
  });

  it('asks the endpoint one question before it pays for a graph, and only on an arm that needs one', () => {
    // Round 327's two batches were both refused *at the end*: fifty minutes of job time and nine yuan
    // to learn that the provider had gone. The probe is only worth having before the fetch, because
    // everything after it — corpus, image, load — is the money. And it is gated on the arm, because
    // the rule arm calls no model and a probe it cannot pass would refuse a reading that needs none.
    const workflow = readFileSync(new URL('../.github/workflows/graph-real.yml', import.meta.url), 'utf8');
    const probe = workflow.indexOf('npx tsx eval/graph/probe.ts');
    expect(probe).toBeGreaterThan(-1);
    expect(probe).toBeLessThan(workflow.indexOf('cypherbench-fetch.mjs --dir /tmp/cb --graph'));
    expect(workflow.slice(workflow.lastIndexOf('- name:', probe), probe)).toContain("if: inputs.arm != 'rules'");
  });

  it('dispatches the arm and the example count the ledger names, when nobody chooses', () => {
    // The product default now lives in three files: the ledger the gate writes, the runner that reads
    // it, and the input defaults in this workflow. The first two are one file apart and are checked
    // by `promote.ts` on every push; the third is a literal in YAML that nothing read, so a promotion
    // could leave the manual dispatch measuring the arm that had just been superseded — and the
    // number a dispatch reports would be right about the wrong arm.
    const workflow = readFileSync(new URL('../.github/workflows/graph-real.yml', import.meta.url), 'utf8');
    const ledger = JSON.parse(
      readFileSync(new URL('../eval/graph/default-arm.json', import.meta.url), 'utf8'),
    ) as { arm: string; evidence: { shots?: number } };
    expect(inputDefault(workflow, 'arm')).toBe(ledger.arm);
    expect(Number(inputDefault(workflow, 'exemplars'))).toBe(ledger.evidence.shots);
    // The count and the fetch are one switch: an arm that reads examples needs the split on disk,
    // and the step that fetches it is gated on the same input.
    expect(workflow).toContain("if: inputs.exemplars != '0'");
    expect(workflow).toContain('cypherbench-fetch.mjs --dir /tmp/cb --train');
  });
});

/** The `default:` of one `workflow_dispatch` input, as the YAML spells it. */
function inputDefault(workflow: string, name: string): string {
  const block = new RegExp(`^ {6}${name}:\\n(?: {8}.*\\n)*? {8}default: (\\S+)$`, 'm').exec(workflow);
  if (block === null) throw new Error(`the workflow has no ${name} input with a default, so this test is blind`);
  return (block[1] as string).replace(/^'|'$/g, '');
}
