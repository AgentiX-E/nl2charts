/**
 * Types for the pre-dispatch question-set alignment guard.
 *
 * The tool stays plain JavaScript so the workflow can call it with `node` before anything is
 * built, and so it cannot import the TypeScript scorer it guards. The declaration exists only
 * for the vitest typecheck; the hash-agreement test is what keeps the two copies honest.
 */
export interface AlignmentVerdict {
  aligned: boolean;
  oursHash: string;
  coordinatesHash: string;
  oursCount: number;
  coordinatesCount: number;
}

export function questionSetHashLocal(ids: readonly number[]): string;

export function extractOursIds(report: { cases?: readonly { id: string | number }[] }): number[];

export function extractCoordinatesIds(coords: { questionIds?: readonly (string | number)[] }): number[];

export function alignmentVerdict(oursIds: readonly number[], coordinatesIds: readonly number[]): AlignmentVerdict;

export function message(verdict: AlignmentVerdict): string;

export function main(argv?: readonly string[]): number;
