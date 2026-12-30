/**
 * The surface `multi-turn-fetch.mjs` exports for tests.
 *
 * The script stays plain JavaScript so it can run before `pnpm install` completes on a fresh
 * runner, exactly like `eval/bird/fetch.mjs`; its contract is declared here.
 */
export interface FetchSource {
  file: string;
  url: string;
  bytes: number;
  sha256: string;
}

export interface FetchManifest {
  sparc: { sha256: string; bytes: number };
  cosql: { sha256: string; bytes: number };
  spiderZip: { sha256: string; bytes: number };
  databases: string[];
  files: Record<string, number>;
}

export const CACHE: string;
export const SOURCES: Record<'sparc' | 'cosql' | 'spider', FetchSource>;
export const DATABASE_ROOT: string;
export function devDatabases(sparcPath: string): string[];
export function main(
  argv?: string[],
  cache?: string,
): Promise<{ cache: string; databases: string[]; fetched: boolean }>;
