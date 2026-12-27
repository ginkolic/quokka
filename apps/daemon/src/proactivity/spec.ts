// Versioned Typed Proactive Spec & Boundary Governance (ARCHITECTURE 10, PRODUCT 3.3).
// Represents all tunable proactive timing, focus, interruption, and triage policy parameters as
// one strictly bounded, schema-validated object. Distinguishes safe tightening/quietening
// refinements from boundary-expanding changes (which require explicit Confirm-Floor approval).
import type { ProactiveSpecConfig } from '@quokka/protocol';
import { sanitizeUntrustedPlainText } from './camel.ts';

export type TypedProactiveSpec = ProactiveSpecConfig;

export interface NumericBound {
  readonly min: number;
  readonly max: number;
  readonly integer?: boolean;
  /**
   * Direction that expands proactive autonomy / interruption surface:
   * - `'higher'`: raising this number makes Quokka interrupt/act more frequently (e.g. maxDailyInterrupts)
   * - `'lower'`: lowering this number lowers the bar to interrupt/act or shrinks focus/suppression protection
   */
  readonly expandsWhen: 'higher' | 'lower';
}

export const SPEC_NUMERIC_FIELDS = [
  'focusWindowMs',
  'waitBaseMs',
  'maxConsecutiveWaits',
  'burstWaitThreshold',
  'maxDailyInterrupts',
  'maxDailyPreps',
  'maxDailyInquiries',
  'interruptUtilityThreshold',
  'prepMinPAct',
  'inquireMinPAct',
  'digestMinPAct',
  'baseInterruptCost',
  'activeFocusPenalty',
  'suppressBaseHours',
] as const;

export type SpecNumericField = (typeof SPEC_NUMERIC_FIELDS)[number];

export const SPEC_BOUNDS: Record<SpecNumericField, NumericBound> = {
  focusWindowMs: { min: 60_000, max: 15 * 60_000, integer: true, expandsWhen: 'lower' },
  waitBaseMs: { min: 60_000, max: 15 * 60_000, integer: true, expandsWhen: 'lower' },
  maxConsecutiveWaits: { min: 1, max: 5, integer: true, expandsWhen: 'lower' },
  burstWaitThreshold: { min: 2, max: 6, integer: true, expandsWhen: 'higher' },
  maxDailyInterrupts: { min: 1, max: 10, integer: true, expandsWhen: 'higher' },
  maxDailyPreps: { min: 1, max: 8, integer: true, expandsWhen: 'higher' },
  maxDailyInquiries: { min: 1, max: 8, integer: true, expandsWhen: 'higher' },
  interruptUtilityThreshold: { min: 0.05, max: 0.65, expandsWhen: 'lower' },
  prepMinPAct: { min: 0.25, max: 0.8, expandsWhen: 'lower' },
  inquireMinPAct: { min: 0.2, max: 0.75, expandsWhen: 'lower' },
  digestMinPAct: { min: 0.15, max: 0.7, expandsWhen: 'lower' },
  baseInterruptCost: { min: 0.1, max: 0.5, expandsWhen: 'lower' },
  activeFocusPenalty: { min: 0.1, max: 0.5, expandsWhen: 'lower' },
  suppressBaseHours: { min: 12, max: 72, integer: true, expandsWhen: 'lower' },
};

export const TRIAGE_GUIDANCE_MAX = 300;

/**
 * Default conservative proactive policy (v1). With no history yet a high-severity change is worth
 * 0.19, so the threshold lets it through; one dismissal brings it to 0.11, below it.
 */
export const DEFAULT_PROACTIVE_SPEC: Readonly<TypedProactiveSpec> = Object.freeze({
  focusWindowMs: 3 * 60_000,
  waitBaseMs: 5 * 60_000,
  maxConsecutiveWaits: 3,
  burstWaitThreshold: 2,
  maxDailyInterrupts: 6,
  maxDailyPreps: 4,
  maxDailyInquiries: 4,
  interruptUtilityThreshold: 0.15,
  prepMinPAct: 0.35,
  inquireMinPAct: 0.3,
  digestMinPAct: 0.3,
  baseInterruptCost: 0.2,
  activeFocusPenalty: 0.25,
  suppressBaseHours: 24,
});

export interface SpecFieldDiff {
  field: SpecNumericField | 'triageGuidance';
  before: number | string | undefined;
  after: number | string | undefined;
  expandsBoundary: boolean;
}

export type SpecValidationResult =
  { ok: true; spec: TypedProactiveSpec } | { ok: false; errors: string[] };

/**
 * Strictly validate an arbitrary JSON candidate against `SPEC_BOUNDS`.
 * Rejects NaN, out-of-range numbers, unknown non-numeric fields, or oversized guidance text.
 */
export function validateProactiveSpec(raw: unknown): SpecValidationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['spec must be a JSON object'] };
  }
  const input = raw as Record<string, unknown>;
  const errors: string[] = [];
  const out: Record<string, unknown> = {};

  for (const field of SPEC_NUMERIC_FIELDS) {
    const val = input[field];
    const bound = SPEC_BOUNDS[field];
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      errors.push(`${field} must be a finite number`);
      continue;
    }
    if (bound.integer && !Number.isInteger(val)) {
      errors.push(`${field} must be an integer`);
      continue;
    }
    if (val < bound.min || val > bound.max) {
      errors.push(`${field} (${val}) out of bounds [${bound.min}, ${bound.max}]`);
      continue;
    }
    out[field] = bound.integer ? val : Number(val.toFixed(4));
  }

  if (input['triageGuidance'] !== undefined && input['triageGuidance'] !== null) {
    if (typeof input['triageGuidance'] !== 'string') {
      errors.push('triageGuidance must be a string');
    } else {
      const cleaned = sanitizeUntrustedPlainText(input['triageGuidance'], TRIAGE_GUIDANCE_MAX);
      if (cleaned) out['triageGuidance'] = cleaned;
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, spec: out as unknown as TypedProactiveSpec };
}

/** Merge a partial patch onto `baseline` and validate the resulting `TypedProactiveSpec`. */
export function applySpecPatch(
  baseline: TypedProactiveSpec,
  patch: Partial<TypedProactiveSpec>,
): SpecValidationResult {
  const merged: Record<string, unknown> = { ...baseline };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    merged[k] = v;
  }
  return validateProactiveSpec(merged);
}

/** Compute exact field-level differences between `before` and `after`, tagging boundary expansions. */
export function diffProactiveSpecs(
  before: TypedProactiveSpec,
  after: TypedProactiveSpec,
): SpecFieldDiff[] {
  const diffs: SpecFieldDiff[] = [];
  for (const field of SPEC_NUMERIC_FIELDS) {
    const a = before[field];
    const b = after[field];
    if (a === b) continue;
    const bound = SPEC_BOUNDS[field];
    const expandsBoundary = bound.expandsWhen === 'higher' ? b > a : b < a;
    diffs.push({ field, before: a, after: b, expandsBoundary });
  }
  const gBefore = before.triageGuidance?.trim() || undefined;
  const gAfter = after.triageGuidance?.trim() || undefined;
  if (gBefore !== gAfter) {
    // Changing triage prompt guidance can influence severity/actionableHint -> treat conservatively
    // as boundary-expanding whenever non-empty guidance is added or rewritten.
    diffs.push({
      field: 'triageGuidance',
      before: gBefore,
      after: gAfter,
      expandsBoundary: gAfter !== undefined,
    });
  }
  return diffs;
}

/**
 * True if ANY modified field widens proactive interruption, preparation, or prompt boundaries.
 * Boundary-expanding specs MUST go through explicit user approval instead of auto-adoption.
 */
export function isBoundaryExpanding(
  before: TypedProactiveSpec,
  after: TypedProactiveSpec,
): boolean {
  return diffProactiveSpecs(before, after).some((d) => d.expandsBoundary);
}

/** Render a compact, auditable plain-text diff preview suitable for a Confirm-Floor approval card. */
export function formatSpecDiffPreview(
  diffs: readonly SpecFieldDiff[],
  summaryLines: readonly string[],
): string {
  const lines = [
    ...summaryLines,
    ...diffs.map(
      (d) =>
        `- ${d.field}: ${String(d.before ?? '(none)')} -> ${String(d.after ?? '(none)')}` +
        (d.expandsBoundary ? ' [expands boundary]' : ' [tightens]'),
    ),
  ];
  return lines.join('\n').slice(0, 1800);
}
