export interface PairedReading {
  readonly n: number;
  readonly meanDiff: number;
  readonly sd: number;
  readonly t: number;
}
export interface McNemarReading {
  readonly both: number;
  readonly onlyFirst: number;
  readonly onlySecond: number;
  readonly neither: number;
  readonly p: number;
}
export interface PairTable {
  readonly instrument: {
    readonly endpoint: string;
    readonly model: string;
    readonly thinking: null;
    readonly decode: string;
    readonly window: string;
  };
  readonly means: { readonly rule: number; readonly lida: number; readonly advisor: number };
  readonly ruleVsLida: PairedReading;
  readonly advisorVsRule: PairedReading;
  readonly advisorVsLida: PairedReading;
  readonly goodChart: {
    readonly advisorVsRule: McNemarReading;
    readonly lidaVsAdvisor: McNemarReading;
  };
}
export function computeThreeArmPair(baseline: {
  readonly instrument: PairTable['instrument'];
  readonly arms: Record<
    'rule' | 'lida' | 'advisor',
    { readonly rows: Record<string, readonly [number, number]>; readonly [key: string]: unknown }
  >;
}): PairTable;
export function formatPairTable(table: PairTable): string;
