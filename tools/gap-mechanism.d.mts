/** Types for the gap-mechanism decomposition reader. */

export interface MechanismTable {
  competitorExclusive: number;
  oursExclusive: number;
  netExclusive: number;
  deltaPp: number;
  both: number;
  neither: number;
  judged: number;
  unattributedTail: number;
  competitorAnsweredSetAccuracy: number;
  sameCoordinates: string[];
  differingCoordinate: string;
  p: number;
}

export function decomposeGap(baseline: {
  paired: { competitorOnly: number; oursOnly: number; both: number; neither: number; delta: number; p: number };
  execution: { executable: number; passed: number };
  scope: { judged: number };
}): MechanismTable;

export function formatMechanismTable(table: MechanismTable): string;
