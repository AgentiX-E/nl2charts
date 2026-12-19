/**
 * The package-inventory gate's test surface.
 *
 * The tool stays plain JavaScript because `gate:all` runs it before anything is built, so it
 * cannot import the TypeScript it checks.
 */
export const INVENTORY_DOCS: readonly string[];
export const COUNT_DOCS: readonly string[];
export function packagesOf(root: string): string[];
export function countIssues(file: string, text: string, packageCount: number): string[];
export function pubRules(root: string): string[];
export function audit(root?: string): { packages: string[]; issues: string[] };
export function main(argv?: readonly string[], root?: string): number;
