/**
 * The line between "a module" and "a program".
 *
 * Every runner in this directory is imported by a test and executed by a workflow, and the two
 * callers want different things: a test wants `main` to be a function it can hand arguments to, and
 * a dispatch wants the file to *do* something when node runs it.
 *
 * Round 314 shipped without this line. `pnpm tsx eval/graph/load.ts` imported the module, defined
 * `main`, and exited zero — and the workflow reported a successful load of a graph that had not been
 * loaded, then a successful measurement that wrote no artifact. Nothing failed, because nothing ran.
 * The step that hid it was `if-no-files-found: warn`.
 *
 * So the guard is a factory rather than a copied `if`: one definition, and a failure inside `main`
 * becomes a non-zero exit instead of an unhandled rejection that some shells report as success.
 */
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

/** True when this module is the program, rather than a module a test imported. */
export function isEntry(argv1: string | undefined, moduleUrl: string): boolean {
  return argv1 !== undefined && moduleUrl === pathToFileURL(resolve(argv1)).href;
}

/**
 * Run `program` when — and only when — this file is what node was asked to execute.
 *
 * The exit code is set rather than thrown so a refusal prints its message once and leaves the
 * process to finish what it was doing; a thrown error would add a stack trace to every refusal,
 * which is noise for the operator and hides the sentence that says what is wrong.
 */
export function runIfEntry(
  argv1: string | undefined,
  moduleUrl: string,
  program: () => number | Promise<number>,
): void {
  if (!isEntry(argv1, moduleUrl)) return;
  void Promise.resolve()
    .then(program)
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
