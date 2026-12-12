/**
 * Loading an optional driver, with an absence that names the package — and a package that is there
 * but was never prepared.
 *
 * Every engine adapter in this package sits on a binding the host may not have installed: DuckDB,
 * PostgreSQL, MySQL, Oxigraph, LadybugDB. The refusal used to be written per adapter, which meant
 * it was written once well (the Cypher loader, which a test can exercise by asking for an engine
 * nobody installs) and once as a static import that failed before any of this code ran (DuckDB).
 *
 * ## The two absences that are not the same absence
 *
 * Round 345 measured what a host actually sees when it installs `lbug` and blocks install scripts —
 * which is what pnpm, from major version ten, does by default for any package it has not been told
 * to trust. The published tarball holds `prebuilt/lbugjs-linux-x64.node` and an `install.js`, and no
 * entry point at all: `install.js` is what copies the JS and the binary into place. With the script
 * blocked, `import('lbug')` fails with
 *
 *     Cannot find module '/…/node_modules/lbug/index.mjs' imported from /…/probe.mjs
 *
 * — a file *inside* a package that is present. The old sentence for that case was "the lbug Cypher
 * driver is not installed: add lbug as a dependency of the host", which is advice the caller has
 * already followed. A message that sends someone to re-add a package they have is worse than no
 * message: it hides a one-line fix (allow the install script) behind a step that cannot work.
 *
 * So the failure is classified by what is missing, and the classification is a function of the error
 * text rather than of the package name, because the same defect belongs to any binding that ships
 * an install step.
 *
 * `NL2C_E_ENGINE_UNAVAILABLE` stays the code for both: the capability is unavailable either way,
 * and a caller that had to tell "install me" from "prepare me" to decide what to do would be reading
 * a message anyway. `details.missing` carries the distinction for a caller that wants it.
 */
import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';

/**
 * Whether the import found the package and lost something inside it.
 *
 * Two measured shapes, and one rule that covers both: a resolution failure names a path under
 * `node_modules/<package>/`, and a dlopen failure names the `.node` file under the same directory.
 * A package that is genuinely absent produces `Cannot find package '<name>'` — the name and no path
 * — so the two are distinguishable without reading a stack.
 *
 * The Windows separator is checked because the message comes from Node, not from this package: a
 * `.node` file that fails to load reports the path the loader was handed.
 */
export function withoutItsInstallScript(error: unknown, specifier: string): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  const text = `${typeof code === 'string' ? code : ''} ${error.message}`;
  return text.includes(`node_modules/${specifier}/`) || text.includes(`node_modules\\${specifier}\\`);
}

/** What an absence is missing, as a value a caller can branch on instead of reading a sentence. */
export type AbsenceKind = 'package' | 'prepared-files';

/** The sentence for one kind of absence, and the kind itself. */
export interface Refusal {
  readonly message: string;
  readonly missing: AbsenceKind;
}

/**
 * The sentence for one kind of absence.
 *
 * A function rather than a ternary inside the loader so both sentences are reachable from a test
 * without building a `node_modules` directory the package manager owns: the classification is tested
 * against Node's own error strings, and the sentences are tested as the strings they are. The kind
 * is returned beside the sentence because it is the same decision, and a caller that had to re-read
 * the message to recover it would be parsing its own error.
 */
export function refusalFor(specifier: string, hint: string, unprepared: boolean): Refusal {
  if (!unprepared) {
    return { message: `${hint} is not installed: add ${specifier} as a dependency of the host`, missing: 'package' };
  }
  return {
    message: `${hint} is installed but was never prepared: ${specifier} writes its entry point and its native`
      + ' binary from an install script, and that script has not run. Allow it to run and reinstall'
      + ' — pnpm, from major version ten, runs install scripts only for packages it is told to trust.',
    missing: 'prepared-files',
  };
}

/**
 * Import a driver module, or refuse with the package to install — or the script to allow.
 *
 * `hint` names the capability, not the absence: "the lbug Cypher driver", not "the lbug Cypher
 * driver is not installed". The loader writes the verb, because the verb depends on which of the
 * two absences it found and only the loader looked.
 *
 * The imported module is returned as `T`: its shape is the adapter's business, and a shared loader
 * cannot describe five bindings at once.
 */
export async function importOptionalDriver<T>(specifier: string, engine: string, hint: string): Promise<T> {
  try {
    return (await import(specifier)) as T;
  } catch (error) {
    const refusal = refusalFor(specifier, hint, withoutItsInstallScript(error, specifier));
    throw toNl2ChartsError('NL2C_E_ENGINE_UNAVAILABLE', refusal.message, error, {
      engine,
      driver: specifier,
      missing: refusal.missing,
    });
  }
}
