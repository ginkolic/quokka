// Structured zero-token change pre-gate for check routines and follow-ups (ARCHITECTURE 5).
// When a check routine carries an explicit read-only `watchProbe` (`{ toolName, plugin?, args }`),
// this gate invokes that tool directly under a hard read-only capability wall (zero LLM tokens),
// normalizes and SHA-256 hashes its output, and compares against `observation_snapshot`:
// - Unchanged scheduled `quietWhenOk` run -> short-circuits cleanly with 0 LLM calls / 0 tokens.
// - Changed (or first run / manual runNow / non-quiet run) -> extracts compact field-level diff
//   excerpts via `state-diff.ts` for the check prompt, committing the updated snapshot ONLY after
//   the check finishes successfully (`status === 'done'`) so transient model errors never drop a
//   change.
import { createHash } from 'node:crypto';
import type { Routine } from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { Ledger } from '../platform/ledger.ts';
import type { PluginHost } from '../plugins/host.ts';
import { redact } from '../shared/redact.ts';
import { boundStateJson, diffExcerpts, stateExcerpt } from './state-diff.ts';

const STATE_JSON_MAX = 16_384;
const DELTA_EXCERPT_MAX = 1_500;
const TOOL_NAME_MAX = 120;
const PLUGIN_ID_MAX = 80;
const PROBE_JSON_MAX = 4_096;

/** Volatile transport/telemetry keys stripped before deterministic hashing so noise never triggers false deltas. */
const VOLATILE_KEYS = new Set([
  'requestid',
  'request_id',
  'traceid',
  'trace_id',
  'fetchedat',
  'fetched_at',
  'observedat',
  'observed_at',
  'durationms',
  'duration_ms',
  'latencyms',
  'latency_ms',
  'ratelimitremaining',
  'rate_limit_remaining',
  'ratelimitreset',
  'rate_limit_reset',
]);

/** Structured read-only probe persisted on `routine.watch_probe`. */
export interface RoutineWatchProbe {
  toolName: string;
  plugin?: string;
  args: Record<string, unknown>;
}

/** Observed probe snapshot or field-level diff passed into a routine check run. */
export interface RoutineObservedDelta {
  toolName: string;
  isInitial: boolean;
  /** Previous changed fields excerpt (present when an existing baseline changed). */
  prevExcerpt?: string;
  /** Current changed fields excerpt (or initial state excerpt on the very first observation). */
  nextExcerpt: string;
}

export class ReadOnlyProbeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReadOnlyProbeError';
  }
}

export const routineSnapshotUri = (routineId: string): string => `routine:${routineId}`;

/** Validate and normalize an untrusted `watchProbe` payload into a bounded `RoutineWatchProbe`. */
export function normalizeWatchProbeInput(raw: unknown): RoutineWatchProbe | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const toolName = typeof rec['toolName'] === 'string' ? rec['toolName'].trim() : '';
  if (!toolName || toolName.length > TOOL_NAME_MAX) return undefined;
  const plugin =
    typeof rec['plugin'] === 'string' && rec['plugin'].trim()
      ? rec['plugin'].trim().slice(0, PLUGIN_ID_MAX)
      : undefined;
  const rawArgs = rec['args'];
  let args: Record<string, unknown> = {};
  if (rawArgs !== undefined) {
    if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return undefined;
    args = rawArgs as Record<string, unknown>;
  }
  const normalized: RoutineWatchProbe = {
    toolName,
    ...(plugin ? { plugin } : {}),
    args,
  };
  let serialized: string;
  try {
    serialized = JSON.stringify(normalized);
  } catch {
    return undefined;
  }
  if (serialized.length > PROBE_JSON_MAX) return undefined;
  return JSON.parse(serialized) as RoutineWatchProbe;
}

export function parseRoutineWatchProbe(
  raw: string | null | undefined,
): RoutineWatchProbe | undefined {
  if (!raw) return undefined;
  try {
    return normalizeWatchProbeInput(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

/** Recursively normalize JSON-like data for deterministic diffing (sorted keys, volatile fields stripped). */
export function normalizeForDiff(value: unknown, depth = 0): unknown {
  if (depth > 16) return '[depth-limit]';
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) {
    return value.map((item) => normalizeForDiff(item, depth + 1));
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(record).sort();
    for (const key of keys) {
      if (VOLATILE_KEYS.has(key.toLowerCase())) continue;
      const v = record[key];
      if (v === undefined) continue;
      sorted[key] = normalizeForDiff(v, depth + 1);
    }
    return sorted;
  }
  return String(value);
}

/** Deterministic JSON string + SHA-256 fingerprint for an observation payload. */
export function fingerprintObservation(value: unknown): {
  normalizedJson: string;
  fingerprint: string;
} {
  const normalized = normalizeForDiff(value);
  const normalizedJson = JSON.stringify(normalized);
  const fingerprint = createHash('sha256').update(normalizedJson).digest('hex');
  return { normalizedJson, fingerprint };
}

interface SnapshotRow {
  entity_uri: string;
  fingerprint: string;
  state_json: string;
  observed_at: number;
  changed_at: number;
}

export type PreGateEvaluation =
  | { kind: 'unchanged'; summary: string }
  | {
      kind: 'run';
      observed?: RoutineObservedDelta;
      /** Call only after the check routine finishes with `status === 'done'`. */
      commitSnapshot?: (commitNow?: number) => void;
    };

export type CustomReadOnlyProbe = (args: Record<string, unknown>) => unknown | Promise<unknown>;

export interface RoutineCheckPreGateOptions {
  ledger: Ledger;
  plugins?: PluginHost;
}

export class RoutineCheckPreGate {
  private readonly ledger: Ledger;
  private readonly plugins: PluginHost | undefined;
  private readonly customProbes = new Map<string, CustomReadOnlyProbe>();

  constructor(options: RoutineCheckPreGateOptions) {
    this.ledger = options.ledger;
    this.plugins = options.plugins;
  }

  /** Register a strictly read-only in-process probe (used in tests or internal read probes). */
  registerReadOnlyProbe(toolName: string, probe: CustomReadOnlyProbe): void {
    this.customProbes.set(toolName, probe);
  }

  /**
   * Verify that a `watchProbe` resolves to an enabled plugin tool (or registered custom probe)
   * whose plan is strictly `effect === 'read-only'`. Throws `ReadOnlyProbeError` otherwise.
   */
  async assertReadOnly(probe: RoutineWatchProbe): Promise<void> {
    if (this.customProbes.has(probe.toolName)) return;
    await this.planReadOnly(probe);
  }

  /**
   * Run a routine's `watchProbe` (if configured) before invoking the assistant check.
   * Never throws: transient plugin/network errors fail open so the check still runs normally.
   */
  async evaluate(
    routine: Routine,
    options: { manual: boolean; now?: number },
  ): Promise<PreGateEvaluation> {
    const probe = this.ledger.routines.getWatchProbe(routine.id);
    if (!probe) return { kind: 'run' };
    const now = options.now ?? Date.now();
    let rawResult: unknown;
    try {
      rawResult = await this.invokeReadOnly(probe);
    } catch (err) {
      console.error(redact(err instanceof Error ? err.message : String(err)));
      return { kind: 'run' };
    }

    const { normalizedJson, fingerprint } = fingerprintObservation(rawResult);
    const boundedState = boundStateJson(normalizedJson, STATE_JSON_MAX);
    const entityUri = routineSnapshotUri(routine.id);
    const prev = this.getSnapshot(entityUri);

    if (
      !options.manual &&
      routine.quietWhenOk === true &&
      prev &&
      prev.fingerprint === fingerprint
    ) {
      this.touchObserved(entityUri, now);
      return { kind: 'unchanged', summary: t('routine.check.unchangedQuiet') };
    }

    const changed = Boolean(prev && prev.fingerprint !== fingerprint);
    let observed: RoutineObservedDelta;
    if (!prev) {
      observed = {
        toolName: probe.toolName,
        isInitial: true,
        nextExcerpt: stateExcerpt(boundedState, DELTA_EXCERPT_MAX),
      };
    } else if (changed) {
      const diff = diffExcerpts(prev.state_json, boundedState, DELTA_EXCERPT_MAX);
      observed = {
        toolName: probe.toolName,
        isInitial: false,
        prevExcerpt: diff.prev,
        nextExcerpt: diff.next,
      };
    } else {
      // Unchanged but running anyway (manual runNow or non-quiet routine): still hand the current
      // snapshot to the check so it does not have to burn an extra tool round-trip.
      observed = {
        toolName: probe.toolName,
        isInitial: false,
        nextExcerpt: stateExcerpt(boundedState, DELTA_EXCERPT_MAX),
      };
    }

    return {
      kind: 'run',
      observed,
      commitSnapshot: (commitNow = Date.now()) => {
        this.upsertSnapshot({
          entityUri,
          fingerprint,
          stateJson: boundedState,
          observedAt: commitNow,
          changedAt: !prev || changed ? commitNow : prev.changed_at,
        });
      },
    };
  }

  private async planReadOnly(probe: RoutineWatchProbe) {
    if (!this.plugins) {
      throw new ReadOnlyProbeError(`Read-only probe tool not available: ${probe.toolName}`);
    }
    const found = this.plugins
      .tools()
      .find(
        (entry) =>
          entry.tool.name === probe.toolName && (!probe.plugin || entry.plugin === probe.plugin),
      );
    if (!found) {
      throw new ReadOnlyProbeError(`Read-only probe tool not found or disabled: ${probe.toolName}`);
    }
    const plan = await this.plugins.guard(found.plugin, () => found.tool.plan(probe.args));
    if (!('read' in plan) || plan.op.effect !== 'read-only') {
      throw new ReadOnlyProbeError(
        `Refused non-read-only tool in watchProbe: ${found.plugin}.${probe.toolName} (${plan.op.effect})`,
      );
    }
    return { found, plan };
  }

  private async invokeReadOnly(probe: RoutineWatchProbe): Promise<unknown> {
    const custom = this.customProbes.get(probe.toolName);
    if (custom) return await custom(probe.args);
    const { found, plan } = await this.planReadOnly(probe);
    return await this.plugins!.guard(found.plugin, () => plan.read());
  }

  private getSnapshot(entityUri: string): SnapshotRow | undefined {
    return this.ledger.db
      .prepare('SELECT * FROM observation_snapshot WHERE entity_uri = ?')
      .get(entityUri) as SnapshotRow | undefined;
  }

  private touchObserved(entityUri: string, observedAt: number): void {
    this.ledger.db
      .prepare('UPDATE observation_snapshot SET observed_at = ? WHERE entity_uri = ?')
      .run(observedAt, entityUri);
  }

  private upsertSnapshot(input: {
    entityUri: string;
    fingerprint: string;
    stateJson: string;
    observedAt: number;
    changedAt: number;
  }): void {
    this.ledger.db
      .prepare(
        `INSERT INTO observation_snapshot
           (entity_uri, observer_kind, fingerprint, state_json, observed_at, changed_at)
         VALUES (?, 'tool_diff', ?, ?, ?, ?)
         ON CONFLICT(entity_uri) DO UPDATE SET
           fingerprint = excluded.fingerprint,
           state_json = excluded.state_json,
           observed_at = excluded.observed_at,
           changed_at = excluded.changed_at`,
      )
      .run(input.entityUri, input.fingerprint, input.stateJson, input.observedAt, input.changedAt);
  }
}
