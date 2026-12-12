/**
 * The two ways an optional driver can be absent, which need different sentences.
 *
 * Round 345 installed `lbug@0.14.3` into a clean directory with install scripts blocked — the pnpm
 * default, from major version ten, for a package nobody has allow-listed — and imported it. The
 * package was there and its entry point was not: `install.js` writes `index.mjs`, `index.js` and
 * `lbugjs.node` into place, and the published tarball ships none of the three.
 *
 * The old refusal said "not installed: add lbug as a dependency of the host" for that case, which
 * is the one piece of advice that cannot help. So the message is now split, and the split is decided
 * by the error text: a resolution failure that names a path under `node_modules/<package>/` means
 * the package was found, and a failure that names only the package means it was not.
 *
 * Both `message` shapes below are copied from Node's own output rather than written by hand — a
 * predicate tested against invented strings would pass here and meet a different reality in the
 * field, which is the whole failure mode this function exists to end.
 */
import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { importOptionalDriver, refusalFor, withoutItsInstallScript } from '../src/optional-driver.js';

/** Measured on Node 22.13: `import('lbug')` from a directory where the install script was skipped. */
function unpreparedError(specifier: string): Error {
  const error = new Error(
    `Cannot find module '/tmp/host/node_modules/${specifier}/index.mjs' imported from /tmp/host/probe.mjs`,
  );
  (error as { code?: string }).code = 'ERR_MODULE_NOT_FOUND';
  return error;
}

/** Measured on the same Node: `import('lbug')` where nothing by that name is installed. */
function absentError(specifier: string): Error {
  const error = new Error(`Cannot find package '${specifier}' imported from /tmp/host/probe.mjs`);
  (error as { code?: string }).code = 'ERR_MODULE_NOT_FOUND';
  return error;
}

describe('withoutItsInstallScript', () => {
  it('recognises a package that is present and missing the file its install script writes', () => {
    expect(withoutItsInstallScript(unpreparedError('lbug'), 'lbug')).toBe(true);
  });

  it('does not read an absent package as an unprepared one', () => {
    // The name with no path around it: nothing was found, so nothing is there to prepare.
    expect(withoutItsInstallScript(absentError('lbug'), 'lbug')).toBe(false);
  });

  it('reads a native binary that will not load as the same defect', () => {
    // A prebuilt `.node` built for another platform loads and then fails to dlopen; the path in the
    // message is the one that identifies the package, and the fix is the same install script.
    const error = new Error('/tmp/host/node_modules/lbug/lbugjs.node: invalid ELF header');
    (error as { code?: string }).code = 'ERR_DLOPEN_FAILED';
    expect(withoutItsInstallScript(error, 'lbug')).toBe(true);
  });

  it('reads a Windows path, because the message is Node’s and not this package’s', () => {
    const error = new Error("Cannot find module 'C:\\host\\node_modules\\lbug\\index.js'");
    expect(withoutItsInstallScript(error, 'lbug')).toBe(true);
  });

  it('does not confuse one package for another that shares a prefix', () => {
    expect(withoutItsInstallScript(unpreparedError('lbug-extra'), 'lbug')).toBe(false);
  });

  it('says no to something that is not an error at all', () => {
    expect(withoutItsInstallScript('Cannot find module', 'lbug')).toBe(false);
  });

  it('says no when the error carries no code', () => {
    expect(withoutItsInstallScript(new Error('something else entirely'), 'lbug')).toBe(false);
  });
});

describe('refusalFor', () => {
  it('sends a host to the dependency it has not added', () => {
    expect(refusalFor('lbug', 'the lbug Cypher driver', false)).toEqual({
      message: 'the lbug Cypher driver is not installed: add lbug as a dependency of the host',
      missing: 'package',
    });
  });

  it('sends a host that has the package to the install script instead', () => {
    // The failure this sentence was written for: the package is in `node_modules` and its entry
    // point is not, so "add it as a dependency" is advice that cannot work.
    const refusal = refusalFor('lbug', 'the lbug Cypher driver', true);
    expect(refusal.missing).toBe('prepared-files');
    expect(refusal.message).toContain('is installed but was never prepared');
    expect(refusal.message).toContain('install script');
    expect(refusal.message).not.toContain('add lbug as a dependency');
  });
});

describe('importOptionalDriver', () => {
  it('returns the module when the driver is there', async () => {
    const loaded = await importOptionalDriver<{ join: unknown }>('node:path', 'probe', 'the probe driver');
    expect(typeof loaded.join).toBe('function');
  });

  it('refuses an absent package with the dependency to add', async () => {
    expect.assertions(4);
    try {
      await importOptionalDriver('nl2charts-no-such-driver', 'probe', 'the probe driver');
    } catch (error) {
      expect(isNl2ChartsError(error)).toBe(true);
      expect((error as { code: string }).code).toBe('NL2C_E_ENGINE_UNAVAILABLE');
      expect((error as { message: string }).message)
        .toBe('the probe driver is not installed: add nl2charts-no-such-driver as a dependency of the host');
      expect((error as { details: { missing: string } }).details.missing).toBe('package');
    }
  });

  it('keeps the original failure as the cause, so a reader can still see Node’s sentence', async () => {
    // A refusal that swallowed the underlying error would leave a host with one sentence and no way
    // to check it — and the sentence is a conclusion about the error, which a reader may disagree with.
    expect.assertions(2);
    try {
      await importOptionalDriver('nl2charts-no-such-driver', 'probe', 'the probe driver');
    } catch (error) {
      const cause = (error as { cause?: { code?: string } }).cause;
      expect(cause?.code).toBe('ERR_MODULE_NOT_FOUND');
      expect((error as { details: { driver: string } }).details.driver).toBe('nl2charts-no-such-driver');
    }
  });
});
