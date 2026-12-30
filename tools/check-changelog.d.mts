/**
 * The changelog-coverage gate's test surface.
 *
 * The tool stays plain JavaScript because `gate:all` runs it before anything is built, so it
 * cannot import the TypeScript it checks.
 */
export const FIRST_UNRELEASED_ROUND: number;
export interface ChangelogEntry {
  line: number;
  from: number;
  to: number;
  header: string;
  hasBody: boolean;
}
export function parseEntries(markdown: string): ChangelogEntry[];
export function recordedRounds(root: string): number[];
export function audit(markdown: string, latestRound: number): string[];
export function main(argv?: readonly string[], root?: string): number;
