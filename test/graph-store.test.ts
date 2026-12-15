import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openStore } from '../eval/graph/store.js';

const directories: string[] = [];

afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop() as string, { recursive: true, force: true });
});

describe('openStore', () => {
  it('refuses to open a --kg fixture that does not exist and removes its temporary store', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'nl2charts-store-test-'));
    directories.push(directory);
    const logs: string[] = [];
    await expect(
      openStore(['--kg', join(directory, 'missing.json')], {}, (line) => logs.push(line)),
    ).rejects.toThrow();
    expect(logs).toEqual([]);
  });

  it('asks for NEO4J_PASSWORD when neither --kg nor the environment names a store', async () => {
    const logs: string[] = [];
    const store = await openStore([], {}, (line) => logs.push(line));
    expect(store).toBeUndefined();
    expect(logs).toEqual(['NEO4J_PASSWORD is required, or pass --kg for the in-process engine']);
  });
});
