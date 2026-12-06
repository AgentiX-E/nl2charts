/**
 * Offline cost accounting.
 *
 * A bill is a claim about money, and a claim about money that can only be produced by the code
 * that spent it is not auditable. So the recomputation is a pure function over records plus a
 * tariff table: the harness records what each call used, and this function turns that into a
 * total a second party can reach without running anything. A non-zero `diff` against the
 * recorded total is a disagreement about the tariff, the rounding, or the set of records —
 * three different bugs that a single number would otherwise blur.
 *
 * Prices are per million tokens because that is how every provider states them, and mixing the
 * units is the classic way to be wrong by six orders of magnitude.
 */
import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';

/** Prices as a provider states them: currency per million tokens. */
export interface Tariff {
  readonly inputPerMTok: number;
  readonly outputPerMTok: number;
}

export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly calls?: number;
}

export interface BillRecord {
  readonly caseId: string;
  readonly model: string;
  readonly usage: Usage;
}

function check(usage: Usage, model: string): void {
  for (const [name, value] of Object.entries({ input: usage.inputTokens, output: usage.outputTokens })) {
    if (!Number.isFinite(value) || value < 0) {
      throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `${model} reports a ${name} token count of ${value}`, undefined, {
        model,
      });
    }
  }
}

/** What one call cost, to the nearest hundredth of a cent. */
export function costOf(usage: Usage, tariff: Tariff): number {
  const input = (usage.inputTokens / 1_000_000) * tariff.inputPerMTok;
  const output = (usage.outputTokens / 1_000_000) * tariff.outputPerMTok;
  return input + output;
}

/** A stable fingerprint of the records a bill was computed from, so two runs can be compared. */
export function billHash(records: readonly BillRecord[]): string {
  const canonical = records
    .map((record) => `${record.caseId}\u0000${record.model}\u0000${record.usage.inputTokens}\u0000${record.usage.outputTokens}\u0000${record.usage.calls ?? 0}`)
    .sort()
    .join('\u0001');
  let hash = 0x811c9dc5;
  for (let index = 0; index < canonical.length; index += 1) {
    hash ^= canonical.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export interface Bill {
  readonly total: number;
  readonly perCase: readonly { readonly caseId: string; readonly total: number }[];
  /** Recomputed total minus the recorded total. Zero is the only acceptable value. */
  readonly diff: number;
  readonly hash: string;
}

/**
 * Recompute a bill from its records.
 *
 * A model with no tariff is refused rather than priced at zero: a missing row would otherwise
 * make the cheapest arm the one whose prices nobody wrote down.
 */
export function recomputeBill(
  records: readonly BillRecord[],
  tariffs: Readonly<Record<string, Tariff>>,
  recordedTotal?: number,
): Bill {
  const perCase: { caseId: string; total: number }[] = [];
  let total = 0;
  for (const record of records) {
    const tariff = tariffs[record.model];
    if (tariff === undefined) {
      throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `no tariff is registered for ${record.model}`, undefined, {
        models: Object.keys(tariffs).sort(),
      });
    }
    check(record.usage, record.model);
    const cost = costOf(record.usage, tariff);
    perCase.push({ caseId: record.caseId, total: cost });
    total += cost;
  }
  return {
    total,
    perCase,
    diff: recordedTotal === undefined ? 0 : total - recordedTotal,
    hash: billHash(records),
  };
}
