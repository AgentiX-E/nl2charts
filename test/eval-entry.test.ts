/**
 * The entry guard every tool under `eval/` shares.
 *
 * It exists as a function so that both answers to "was this the entry point" are a call a test can
 * make. The shape it replaced — a module-scope `if` — was taken exactly once per process, in the
 * one context no test can enter, and the coverage ledger recorded the two uncovered lines for
 * `probe.ts` and `score.ts` rather than a behaviour anyone had checked.
 *
 * The generic parameter is the whole reason one guard serves three tools: `T` is a number for the
 * synchronous ones and a promise of one for `score.ts`, which awaits the model.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { applyExit, isEntry, runIfEntry } from '../eval/entry.js';

afterEach(() => {
  // A code left behind would fail the run for a reason about this test rather than the code.
  process.exitCode = undefined;
});

describe('the entry guard', () => {
  it('matches only the module that is being run, not the module being imported', () => {
    // No command line at all: the module was imported.
    expect(isEntry(undefined, 'file:///a/tool.ts')).toBe(false);
    // A command line, but for another script.
    expect(isEntry('/a/other.ts', 'file:///a/tool.ts')).toBe(false);
    // A relative path is not the module's URL, even when it would resolve to it: the runtime
    // passes the path it was given, and a guard that guessed would run twice.
    expect(isEntry('tool.ts', 'file:///a/tool.ts')).toBe(false);
    expect(isEntry('/a/tool.ts', 'file:///a/tool.ts')).toBe(true);
  });

  it('does the work when it is the entry point, and returns nothing when it is not', () => {
    let ran = 0;
    const run = (): number => {
      ran += 1;
      return 7;
    };
    expect(runIfEntry(undefined, 'file:///a/tool.ts', run)).toBeUndefined();
    expect(runIfEntry('/a/other.ts', 'file:///a/tool.ts', run)).toBeUndefined();
    // Imported, the guard leaves the process exit code alone.
    expect(process.exitCode).toBeUndefined();
    // Not started, rather than started and discarded: importing a tool must not call a model.
    expect(ran).toBe(0);
    expect(runIfEntry('/a/tool.ts', 'file:///a/tool.ts', run)).toBe(7);
    expect(ran).toBe(1);
  });

  it('adopts the exit code of the work it ran rather than trusting the caller to keep it', () => {
    // A refusal that returns 2 and is dropped is a green workflow step with no artifact — the
    // shape that let the round-517 reasoner dispatch exit zero while the quote refused it.
    expect(runIfEntry('/a/tool.ts', 'file:///a/tool.ts', () => 2)).toBe(2);
    expect(process.exitCode).toBe(2);
  });

  it('carries an asynchronous exit code without awaiting it itself', async () => {
    // `score.ts` awaits what this returns; the guard must hand back the promise rather than a
    // resolved number, or the assignment at the end of that module would race the scoring run.
    const pending = runIfEntry('/a/tool.ts', 'file:///a/tool.ts', () => Promise.resolve(1));
    expect(pending).toBeInstanceOf(Promise);
    await expect(pending).resolves.toBe(1);
    await Promise.resolve();
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    // Imported, the async tool returns nothing at all rather than a resolved `undefined`: the
    // module's `process.exitCode` is then left unset, which is what "no exit code" means.
    expect(runIfEntry(undefined, 'file:///a/tool.ts', () => Promise.resolve(1))).toBeUndefined();
    expect(process.exitCode).toBeUndefined();
  });

  it('leaves the process alone when the work has no exit code to adopt', async () => {
    // The `async () => {}` tools resolve to nothing, and the synchronous void tools return nothing.
    const pending = runIfEntry('/a/tool.ts', 'file:///a/tool.ts', () => Promise.resolve(undefined));
    expect(pending).toBeInstanceOf(Promise);
    await Promise.resolve();
    expect(process.exitCode).toBeUndefined();
    expect(runIfEntry('/a/tool.ts', 'file:///a/tool.ts', () => undefined)).toBeUndefined();
    expect(process.exitCode).toBeUndefined();
  });
});

describe('the exit code', () => {
  it('writes a code when there is one, and leaves the process alone when there is not', () => {
    // The branch this replaces sat at module scope in three tools, where the true answer is only ever
    // taken by the process running the tool. Restored afterwards: a test that left 3 behind would fail
    // the run it was part of, for a reason about the test harness rather than about the code.
    const before = process.exitCode;
    applyExit(undefined);
    expect(process.exitCode).toBe(before);
    applyExit(3);
    expect(process.exitCode).toBe(3);
    process.exitCode = before;
  });
});
