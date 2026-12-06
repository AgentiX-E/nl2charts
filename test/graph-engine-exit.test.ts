import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// What this file measures is an exit code, not an assertion inside the run.
//
// The defect it guards against was found by pricing the graph engines rather than by reading
// them: `connection.query` hands back a native result set even for a `CREATE`, and a result set
// that is never closed is freed a second time when the process tears down. Every test in
// `packages/node/test/graph-engines.test.ts` passed while the process died with SIGSEGV (exit
// 139) afterwards, so a suite that only asserted rows would have reported a green run for a
// crashing engine for as long as nobody ran it as a program.

const ROOT = process.cwd();
const FIXTURE = join(ROOT, 'test/fixtures/graph-engine-exit.ts');

/** Run the fixture as its own process, the way a host would. */
function runFixture(...args: string[]): { status: number | null; signal: string | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ['--import', 'tsx', FIXTURE, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr };
}

describe('the Cypher engine as a program that exits', () => {
  it('exits zero after loading a fixture, counting rows and traversing an edge', () => {
    const run = runFixture();
    expect(run.signal, `killed by ${run.signal}: ${run.stderr}`).toBeNull();
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({
      counted: [{ n: 2 }],
      traversed: [{ km: 1067, name: 'Shanghai' }],
    });
  });

  it('exits zero when the fixture itself is refused, so a failed load does not strand a process', () => {
    const run = runFixture('collide');
    expect(run.signal, `killed by ${run.signal}: ${run.stderr}`).toBeNull();
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe('NL2C_E_INVALID_INPUT');
  });
});
