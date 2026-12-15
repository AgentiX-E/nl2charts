/** Types for the closed-lever registry guard. */

export interface LeverEntry {
  id: string;
  aliases?: string[];
  domain: 'text2sql' | 'text2viz' | 'text2cypher' | 'text2sparql';
  verdict: 'closed' | 'open';
  evidence?: string;
  reason: string;
}

export interface LeverRegistry {
  note: string;
  levers: LeverEntry[];
}

export interface LeverVerdict {
  allowed: boolean;
  unregistered: boolean;
  reason: string;
}

export function normalizeName(name: string): string;

export function validateRegistry(registry: LeverRegistry): string[];

export function assertNotClosed(name: string, registry: LeverRegistry): LeverVerdict;
