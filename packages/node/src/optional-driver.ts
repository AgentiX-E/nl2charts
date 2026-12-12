/**
 * Loading an optional driver, with an absence that names the package.
 *
 * Every engine adapter in this package sits on a binding the host may not have installed: DuckDB,
 * PostgreSQL, MySQL, Oxigraph, LadybugDB. The refusal used to be written per adapter, which meant
 * it was written once well (the Cypher loader, which a test can exercise by asking for an engine
 * nobody installs) and once as a static import that failed before any of this code ran (DuckDB).
 *
 * One function, so there is one sentence and one code. `NL2C_E_ENGINE_UNAVAILABLE` is the product's
 * answer to "the host configured an engine it did not install" — the same answer `Engine.run` gives
 * after `close()`, because a caller that cannot tell those two apart has one problem, not two.
 */
import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';

/**
 * Import a driver module, or refuse with the package to install.
 *
 * `hint` is the sentence fragment after the colon, written by the caller because only the caller
 * knows which package name a user should type. The imported module is returned as `T`: its shape is
 * the adapter's business, and a shared loader cannot describe five bindings at once.
 */
export async function importOptionalDriver<T>(specifier: string, engine: string, hint: string): Promise<T> {
  try {
    return (await import(specifier)) as T;
  } catch (error) {
    throw toNl2ChartsError('NL2C_E_ENGINE_UNAVAILABLE', `${hint}: add ${specifier} as a dependency of the host`, error, {
      engine,
      driver: specifier,
    });
  }
}
