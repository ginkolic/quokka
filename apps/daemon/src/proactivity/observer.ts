// Universal Tool-Diff Observer (ARCHITECTURE 10).
// Invokes any enabled `effect === 'read-only'` plugin/product tool directly (zero LLM tokens),
// deterministically normalizes its output by stripping volatile transport keys and sorting keys,
// hashes it with SHA-256, and emits an `observer_delta` event into `event_inbox` ONLY when the
// world state fingerprint actually changed.
import { createHash } from 'node:crypto';
import type { Ledger } from '../platform/ledger.ts';
import type { PluginHost } from '../plugins/host.ts';
import { redact } from '../shared/redact.ts';
import { boundStateJson, diffExcerpts, stateExcerpt } from './state-diff.ts';
import type { ActivationCue } from './store.ts';

const STATE_JSON_MAX = 16_384;
const DELTA_EXCERPT_MAX = 1_500;
export const DEFAULT_OBSERVER_CADENCE_MS = 15 * 60_000;
const MAX_BACKOFF_CADENCE_MS = 4 * 60 * 60_000;
const MAX_INFERRED_CUES = 3;
const LOCAL_PATH_OWNERS = new Set([
  'apps',
  'packages',
  'plugins',
  'src',
  'docs',
  'test',
  'tests',
  'scripts',
  'dist',
  'build',
  'node_modules',
  'home',
  'tmp',
  'var',
  'etc',
  'usr',
  'opt',
]);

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

export class ReadOnlyViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReadOnlyViolationError';
  }
}

/** Recursively normalize JSON-like data for deterministic diffing (sorted keys, volatile fields removed). */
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

export interface ToolDiffProbeInput {
  entityUri: string;
  /** Name of the read-only plugin tool (`tool.name`) or custom probe registered on the observer. */
  toolName: string;
  /** Optional explicit plugin id when disambiguating plugin tools. */
  plugin?: string;
  args?: Record<string, unknown>;
  loopId?: string;
  /** Emit an `observer_delta` even on the very first baseline observation. Default false. */
  emitOnInitial?: boolean;
  now?: number;
}

export interface ToolDiffProbeResult {
  entityUri: string;
  changed: boolean;
  isInitial: boolean;
  fingerprint: string;
  prevFingerprint?: string;
  inboxSeq?: number;
}

/** The part of a delta that says what changed, with the state it is measured from. */
function changeSince(prevStateJson: string, nextStateJson: string) {
  const { prev, next } = diffExcerpts(prevStateJson, nextStateJson, DELTA_EXCERPT_MAX);
  return { prevStateJson, prevStateExcerpt: prev, nextStateExcerpt: next };
}

export type CustomReadOnlyProbe = (args: Record<string, unknown>) => unknown | Promise<unknown>;

export interface ToolDiffObserverOptions {
  ledger: Ledger;
  plugins?: PluginHost;
  now?: () => number;
}

export class ToolDiffObserver {
  private readonly options: ToolDiffObserverOptions;
  private readonly customProbes = new Map<string, CustomReadOnlyProbe>();

  constructor(options: ToolDiffObserverOptions) {
    this.options = options;
  }

  /** Register a strictly read-only in-process probe (e.g. ledger or product read probe). */
  registerReadOnlyProbe(toolName: string, probe: CustomReadOnlyProbe): void {
    this.customProbes.set(toolName, probe);
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  /**
   * Execute one strictly read-only tool call, compare its normalized SHA-256 fingerprint against
   * `observation_snapshot`, and enqueue `observer_delta` only when state changed.
   */
  async probe(input: ToolDiffProbeInput): Promise<ToolDiffProbeResult> {
    const now = input.now ?? this.now();
    const rawResult = await this.invokeReadOnly(input.toolName, input.args ?? {}, input.plugin);
    return this.recordObservation({
      entityUri: input.entityUri,
      observerKind: 'tool_diff',
      rawResult,
      toolName: input.toolName,
      ...(input.plugin ? { plugin: input.plugin } : {}),
      ...(input.loopId ? { loopId: input.loopId } : {}),
      ...(input.emitOnInitial ? { emitOnInitial: true } : {}),
      now,
    });
  }

  /**
   * Compare an already-fetched read-only snapshot (for example from a plugin event source or
   * PR watch reconciler) against `observation_snapshot`, emitting `observer_delta` on change.
   */
  recordObservation(input: {
    entityUri: string;
    observerKind: 'tool_diff' | 'plugin_source' | 'ledger';
    rawResult: unknown;
    toolName?: string;
    plugin?: string;
    loopId?: string;
    emitOnInitial?: boolean;
    now?: number;
  }): ToolDiffProbeResult {
    const now = input.now ?? this.now();
    const { normalizedJson, fingerprint } = fingerprintObservation(input.rawResult);
    const boundedState = boundStateJson(normalizedJson, STATE_JSON_MAX);

    const { ledger } = this.options;
    const prev = ledger.proactivity.snapshots.get(input.entityUri);

    if (!prev) {
      let inboxSeq: number | undefined;
      ledger.atomic(() => {
        ledger.proactivity.snapshots.upsert({
          entityUri: input.entityUri,
          observerKind: input.observerKind,
          fingerprint,
          stateJson: boundedState,
          observedAt: now,
          changedAt: now,
        });
        if (input.emitOnInitial) {
          const enqueued = ledger.inbox.enqueue({
            kind: 'observer_delta',
            trustLevel: input.observerKind === 'ledger' ? 'first_party' : 'untrusted_external',
            dedupeKey: `delta:${input.entityUri}:${fingerprint.slice(0, 16)}`,
            coalesceKey: `entity:${input.entityUri}`,
            payload: {
              entityUri: input.entityUri,
              ...(input.loopId ? { loopId: input.loopId } : {}),
              ...(input.plugin ? { plugin: input.plugin } : {}),
              ...(input.toolName ? { toolName: input.toolName } : {}),
              prevFingerprint: null,
              nextFingerprint: fingerprint,
              prevStateExcerpt: null,
              nextStateExcerpt: stateExcerpt(boundedState, DELTA_EXCERPT_MAX),
              changedAt: now,
            },
            now,
          });
          inboxSeq = enqueued.seq;
        }
      });
      return {
        entityUri: input.entityUri,
        changed: Boolean(input.emitOnInitial),
        isInitial: true,
        fingerprint,
        ...(inboxSeq === undefined ? {} : { inboxSeq }),
      };
    }

    if (prev.fingerprint === fingerprint) {
      // Zero tokens, zero inbox noise: only refresh observed_at.
      ledger.proactivity.snapshots.touchObserved(input.entityUri, now);
      return {
        entityUri: input.entityUri,
        changed: false,
        isInitial: false,
        fingerprint,
        prevFingerprint: prev.fingerprint,
      };
    }

    let inboxSeq: number | undefined;
    ledger.atomic(() => {
      ledger.proactivity.snapshots.upsert({
        entityUri: input.entityUri,
        observerKind: input.observerKind,
        fingerprint,
        stateJson: boundedState,
        observedAt: now,
        changedAt: now,
      });
      const enqueued = ledger.inbox.enqueue({
        kind: 'observer_delta',
        trustLevel: input.observerKind === 'ledger' ? 'first_party' : 'untrusted_external',
        dedupeKey: `delta:${input.entityUri}:${fingerprint.slice(0, 16)}`,
        coalesceKey: `entity:${input.entityUri}`,
        payload: {
          entityUri: input.entityUri,
          ...(input.loopId ? { loopId: input.loopId } : {}),
          ...(input.plugin ? { plugin: input.plugin } : {}),
          ...(input.toolName ? { toolName: input.toolName } : {}),
          prevFingerprint: prev.fingerprint,
          nextFingerprint: fingerprint,
          ...changeSince(prev.stateJson, boundedState),
          changedAt: now,
        },
        // A burst is one change from the state before it, not from its last step.
        mergePayload: (pending, latest) => {
          if (pending['prevFingerprint'] === null)
            return {
              ...latest,
              prevFingerprint: null,
              prevStateExcerpt: null,
              prevStateJson: null,
              nextStateExcerpt: stateExcerpt(boundedState, DELTA_EXCERPT_MAX),
            };
          const base = pending['prevStateJson'];
          if (typeof base !== 'string') return latest;
          return {
            ...latest,
            prevFingerprint: pending['prevFingerprint'],
            ...changeSince(base, boundedState),
          };
        },
        now,
      });
      inboxSeq = enqueued.seq;
    });

    return {
      entityUri: input.entityUri,
      changed: true,
      isInitial: false,
      fingerprint,
      prevFingerprint: prev.fingerprint,
      ...(inboxSeq === undefined ? {} : { inboxSeq }),
    };
  }

  /**
   * Poll all active `open_loop` rows whose `next_eval_at <= now` and that carry `tool_diff` cues.
   * Unchanged observations apply gentle cadence backoff and consume zero LLM tokens.
   */
  async probeDueLoops(now = this.now()): Promise<ToolDiffProbeResult[]> {
    const { ledger } = this.options;
    const dueLoops = ledger.proactivity.loops.due(now, 30);
    const results: ToolDiffProbeResult[] = [];
    for (const loop of dueLoops) {
      const cues = loop.activationCues.filter((c) => c.kind === 'tool_diff' && c.toolName);
      if (cues.length === 0) continue;
      let anyChanged = false;
      let minCadence = DEFAULT_OBSERVER_CADENCE_MS;
      for (const cue of cues) {
        if (cue.cadenceMs && cue.cadenceMs > 0) {
          minCadence = Math.min(minCadence, cue.cadenceMs);
        }
        if (!this.hasTool(cue.toolName!)) continue;
        try {
          const res = await this.probe({
            entityUri: cue.entityUri,
            toolName: cue.toolName!,
            ...(cue.args ? { args: cue.args } : {}),
            loopId: loop.id,
            now,
          });
          results.push(res);
          if (res.changed) anyChanged = true;
        } catch (err) {
          console.error(redact(err instanceof Error ? err.message : String(err)));
        }
      }
      // Reset to base cadence on change; back off gently (up to 4h) while steady.
      const prevSpan = loop.nextEvalAt ? Math.max(minCadence, now - loop.updatedAt) : minCadence;
      const nextCadence = anyChanged
        ? minCadence
        : Math.min(MAX_BACKOFF_CADENCE_MS, Math.max(minCadence, Math.round(prevSpan * 1.5)));
      ledger.proactivity.loops.update(loop.id, { nextEvalAt: now + nextCadence }, now);
    }
    return results;
  }

  private hasTool(toolName: string, pluginId?: string): boolean {
    if (this.customProbes.has(toolName)) return true;
    const plugins = this.options.plugins;
    if (!plugins) return false;
    return plugins
      .tools()
      .some((entry) => entry.tool.name === toolName && (!pluginId || entry.plugin === pluginId));
  }

  /**
   * Hard read-only capability wall: only invokes tools that explicitly return a `read` plan with
   * `plan.op.effect === 'read-only'`. Write tools are unconditionally rejected before execution.
   */
  private async invokeReadOnly(
    toolName: string,
    args: Record<string, unknown>,
    pluginId?: string,
  ): Promise<unknown> {
    const custom = this.customProbes.get(toolName);
    if (custom) return await custom(args);

    const plugins = this.options.plugins;
    if (!plugins) {
      throw new ReadOnlyViolationError(`Read-only observer tool not available: ${toolName}`);
    }
    const found = plugins
      .tools()
      .find((entry) => entry.tool.name === toolName && (!pluginId || entry.plugin === pluginId));
    if (!found) {
      throw new ReadOnlyViolationError(
        `Read-only observer tool not found or disabled: ${toolName}`,
      );
    }
    const plan = await plugins.guard(found.plugin, () => found.tool.plan(args));
    if (!('read' in plan) || plan.op.effect !== 'read-only') {
      throw new ReadOnlyViolationError(
        `Refused non-read-only tool in ToolDiffObserver: ${found.plugin}.${toolName} (${plan.op.effect})`,
      );
    }
    return await plugins.guard(found.plugin, () => plan.read());
  }
}

/**
 * Deterministically infer bounded read-only `tool_diff` cues from natural-language follow-up or
 * routine descriptions (e.g., `ginkolic/quokka#33`, `ginkolic/quokka PR #81`, GitHub URLs, or
 * repository CI checks) so active `open_loop` entries automatically feed `ToolDiffObserver` and
 * `ProactiveDecisionEngine` when the corresponding plugin is enabled.
 */
export function inferToolDiffCues(text: string): ActivationCue[] {
  const sample = text.slice(0, 4000);
  if (!sample.trim()) return [];

  const cues: ActivationCue[] = [];
  const seen = new Set<string>();
  const addCue = (cue: ActivationCue) => {
    if (cues.length >= MAX_INFERRED_CUES || seen.has(cue.entityUri)) return;
    seen.add(cue.entityUri);
    cues.push(cue);
  };

  const isLikelyRepo = (owner: string, repo: string): boolean => {
    if (LOCAL_PATH_OWNERS.has(owner.toLowerCase())) return false;
    if (
      repo.endsWith('.ts') ||
      repo.endsWith('.tsx') ||
      repo.endsWith('.js') ||
      repo.endsWith('.md')
    ) {
      return false;
    }
    return true;
  };

  // 1. Explicit GitHub PR/Issue URLs: https://github.com/owner/repo/pull/81 or /issues/33
  const urlRe =
    /https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{1,100})\/(?:pull|issues)\/(\d{1,8})\b/g;
  for (const m of sample.matchAll(urlRe)) {
    const owner = m[1]!;
    const repo = m[2]!;
    const num = Number(m[3]);
    if (!Number.isSafeInteger(num) || num <= 0) continue;
    const repository = `${owner}/${repo}`;
    addCue({
      entityUri: `github:${repository}#${num}`,
      kind: 'tool_diff',
      toolName: 'read_github_item',
      args: { repository, number: num },
      cadenceMs: DEFAULT_OBSERVER_CADENCE_MS,
    });
  }

  // 2. Shorthand owner/repo#123
  const hashRe =
    /(?<![A-Za-z0-9_./-])([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{1,100})#(\d{1,8})\b/g;
  for (const m of sample.matchAll(hashRe)) {
    const owner = m[1]!;
    const repo = m[2]!;
    const num = Number(m[3]);
    if (!isLikelyRepo(owner, repo) || !Number.isSafeInteger(num) || num <= 0) continue;
    const repository = `${owner}/${repo}`;
    addCue({
      entityUri: `github:${repository}#${num}`,
      kind: 'tool_diff',
      toolName: 'read_github_item',
      args: { repository, number: num },
      cadenceMs: DEFAULT_OBSERVER_CADENCE_MS,
    });
  }

  // 3. Natural phrasing: "owner/repo 的 PR #81" or "owner/repo Issue #33"
  const repoRe = /(?<![A-Za-z0-9_./-])([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{1,100})\b/g;
  const itemAfterRepoRe =
    /^(?:[\s的里的与和:：-]{0,8})(?:PR|Issue|pull request|拉取请求|议题)\s*#?(\d{1,8})\b/i;
  const repoMatches: Array<{ repository: string; endIndex: number }> = [];
  for (const m of sample.matchAll(repoRe)) {
    const owner = m[1]!;
    const repo = m[2]!;
    if (!isLikelyRepo(owner, repo)) continue;
    const repository = `${owner}/${repo}`;
    const endIndex = (m.index ?? 0) + m[0].length;
    repoMatches.push({ repository, endIndex });
    const tail = sample.slice(endIndex, endIndex + 36);
    const itemMatch = tail.match(itemAfterRepoRe);
    if (itemMatch) {
      const num = Number(itemMatch[1]);
      if (Number.isSafeInteger(num) && num > 0) {
        addCue({
          entityUri: `github:${repository}#${num}`,
          kind: 'tool_diff',
          toolName: 'read_github_item',
          args: { repository, number: num },
          cadenceMs: DEFAULT_OBSERVER_CADENCE_MS,
        });
      }
    }
  }

  // 4. Repository CI / GitHub Actions watch (when no specific PR/Issue number was matched)
  if (cues.length === 0 && repoMatches.length > 0) {
    const hasCiSignal = /\b(?:ci|actions|workflow|checks)\b|流水线|构建状态/i.test(sample);
    if (hasCiSignal) {
      const repository = repoMatches[0]!.repository;
      addCue({
        entityUri: `github:${repository}:runs`,
        kind: 'tool_diff',
        toolName: 'list_github_runs',
        args: { repository, limit: 5 },
        cadenceMs: DEFAULT_OBSERVER_CADENCE_MS,
      });
    }
  }

  return cues;
}
