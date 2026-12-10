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
});
