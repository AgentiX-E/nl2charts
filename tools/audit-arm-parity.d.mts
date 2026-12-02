/** Types for the same-model arm-parity audit. */

export interface ParityAudit {
  readonly oursArm: string;
  readonly shippedArm: string;
  readonly oursArmIsShipped: boolean;
  readonly sameModel: boolean;
  readonly sameQuestions: boolean;
  readonly competitorMechanisms: readonly string[];
  readonly oursCapabilities: readonly string[];
  readonly missingMechanisms: readonly string[];
  readonly atMechanismParity: boolean;
  readonly supportsExhaustionClaim: boolean;
}

export const COMPETITOR_MECHANISMS: readonly string[];
export const ARM_CAPABILITIES: Readonly<Record<string, readonly string[]>>;

export function auditParity(
  baseline: {
    readonly reference: {
      readonly arm: string;
      readonly model: string;
      readonly questionIds: readonly number[];
    };
    readonly competitor: {
      readonly model: string;
      readonly questionIds: readonly number[];
    };
  },
  shippedArm: string,
): ParityAudit;

export function formatParity(audit: ParityAudit): string;
