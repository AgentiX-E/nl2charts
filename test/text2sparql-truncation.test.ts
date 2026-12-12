/**
 * A graph whose file ends inside its last statement, read the way the board reads graphs.
 *
 * The unit tests say the cut is computed correctly and the product tests say the in-process engine
 * applies it. This file says the *harness* applies it, in the worker, and says so in the log — which
 * is the only place the 62 questions on `wta_1` could have been recovered from, because that is the
 * path the board actually takes.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openIsolatedKg } from '../eval/text2sparql/isolate.js';
import type { KgFile } from '../eval/text2sparql/kg.js';

function graphOnDisk(text: string): KgFile {
  const dir = mkdtempSync(join(tmpdir(), 'sparql-truncation-'));
  const path = join(dir, 'spider_cut.ttl');
  writeFileSync(path, text);
  return { name: 'cut', path, format: 'ttl' };
}

const KEPT = '<http://valuenet/ontop/singer/singer_id=1> <http://valuenet/ontop/singer#name> "Alice" .';
const WHOLE = `${KEPT}\n<http://valuenet/ontop/singer/singer_id=2> <http://valuenet/ontop/singer#name> "Bob" .`;
const CUT = `${KEPT}\n<http://valuenet/ontop/singer/singer_id=2> <http://valuenet/ontop/singer#na`;

describe('openIsolatedKg on a document that ends inside a statement', () => {
  it('loads the statements before the cut, runs them, and logs what it dropped', async () => {
    const lines: string[] = [];
    const engine = await openIsolatedKg(graphOnDisk(CUT), { log: (line) => lines.push(line) });
    try {
      const result = await engine.run('SELECT ?name WHERE { ?s <http://valuenet/ontop/singer#name> ?name }');
      expect(result.rows).toEqual([{ name: 'Alice' }]);
    } finally {
      await engine.close();
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('repaired:');
    expect(lines[0]).toContain(`dropped ${String(CUT.length - KEPT.length)} characters`);
  });

  it('says nothing about a document that loads whole', async () => {
    const lines: string[] = [];
    const engine = await openIsolatedKg(graphOnDisk(WHOLE), { log: (line) => lines.push(line) });
    await engine.close();
    expect(lines).toEqual([]);
  });

  it('still refuses a document that cannot be read even after the cut', async () => {
    // No statement ended, so there is no prefix to keep. A repair that loaded an empty graph would
    // score every question on it as a wrong answer, which is a measurement of nothing.
    await expect(openIsolatedKg(graphOnDisk('<http://valuenet/ontop/singer> <http://x> "a"')))
      .rejects.toThrow(/did not load/u);
  });

  it('still refuses a document whose defect is not the end of the file', async () => {
    const lines: string[] = [];
    await expect(openIsolatedKg(graphOnDisk(`${KEPT}\n<http://valuenet/ontop/singer> <http://x> .`), {
      log: (line) => lines.push(line),
    })).rejects.toThrow(/did not load/u);
    expect(lines).toEqual([]);
  });

  it('tries a shorter prefix when the longest one is not a document either', async () => {
    // The text layer offers every line that ends with a full stop, and a full stop inside a string
    // is still a full stop on that line. The longest candidate here opens a quote it never closes,
    // so the parser refuses it for the same reason it refused the whole file — and the loader has to
    // treat that refusal as "not this prefix" rather than as "this file cannot be read".
    const longest = `${KEPT}\n<http://valuenet/ontop/singer/singer_id=2> <http://valuenet/ontop/singer#nick> "unterminated.`;
    const file = `${longest}\n<http://valuenet/ontop/singer/singer_id=3> <http://valuenet/ontop/singer#na`;
    const lines: string[] = [];
    const engine = await openIsolatedKg(graphOnDisk(file), { log: (line) => lines.push(line) });
    try {
      const result = await engine.run('SELECT ?name WHERE { ?s <http://valuenet/ontop/singer#name> ?name }');
      expect(result.rows).toEqual([{ name: 'Alice' }]);
    } finally {
      await engine.close();
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`dropped ${String(file.length - KEPT.length)} characters`);
  });
});
