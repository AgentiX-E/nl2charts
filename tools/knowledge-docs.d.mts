/** Types for the knowledge-page generator, so the suite can drive it without a build of the tool. */

export const PAGES: string[];

export interface KnowledgeTables {
  seriesTypes: readonly string[];
  marks: Record<string, { channels: readonly string[]; tuple?: number; requiresGeo: boolean; requiresRenderItem: boolean }>;
  markChoice: Record<string, { when: string; pitfall: string }>;
  rules: readonly string[];
  ruleKnowledge: Record<string, { catches: string; fix: string }>;
  errorCodes: readonly string[];
  errorMap: Record<string, { message: string; repair: string; retryable: boolean }>;
  presentationCodes: readonly string[];
  /** Read from `chart`'s build rather than re-implemented here: the MCP tool answers with the same clause. */
  needsClause(spec: KnowledgeTables['marks'][string]): string;
}
export function renderReadme(tables: KnowledgeTables): string;
export function renderMarks(tables: KnowledgeTables): string;
export function renderRules(tables: KnowledgeTables): string;
export function renderErrors(tables: KnowledgeTables): string;
export function renderPages(tables: KnowledgeTables): Record<string, string>;
export function diffPages(pages: Record<string, string>, read: (name: string) => string): string[];
export function unexpectedPages(files: readonly string[]): string[];
