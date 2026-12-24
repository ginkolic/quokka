// Token usage recording and aggregation in the local ledger (no billing or cost estimation).
// Normalizes provider/runtime token counts so `input` is always non-cached input, `cacheRead` is
// cached prompt read, `cacheWrite` is cache creation, `output` is output (including reasoning),
// and `total = input + cacheRead + cacheWrite + output`.
import type {
  TaskUsageSummary,
  TokenUsage,
  UsageBucket,
  UsageGranularity,
  UsageModelItem,
  UsageRange,
  UsageSource,
  UsageSourceGroup,
  UsageSourceItem,
  UsageSubSourceItem,
  UsageSummary,
  UsageTaskItem,
} from '@quokka/protocol';
import type { Ledger } from '../platform/ledger.ts';
import { sameRoundSql } from '../tasks/store.ts';

export const BACKGROUND_USAGE_SOURCES: readonly UsageSource[] = [
  'routine-check',
  'dreaming',
  'warm-precompute',
  'approval-judge',
  'epoch-summary',
];

const HOUR_MS = 60 * 60_000;
const FOUR_HOURS_MS = 4 * HOUR_MS;
const DAY_MS = 24 * HOUR_MS;

export interface NormalizedTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  calls: number;
}

export interface NewUsageRow {
  at?: number;
  source: UsageSource;
  runtime: string;
  provider?: string;
  model?: string;
  taskId?: string;
  turnNum?: number;
  routineId?: string;
  reported: boolean;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  total?: number;
  calls?: number;
}

export interface UsageQueryOptions {
  range?: UsageRange;
  /** Client's `Date.prototype.getTimezoneOffset()` (UTC - local, in minutes). */
  tzOffsetMinutes?: number;
  now?: number;
  /** Known default model per runtime so null-model rows merge with their actual model (#210). */
  defaultModels?: Record<string, string>;
}

function nonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
}

function firstInt(obj: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return Math.round(val);
    }
  }
  return undefined;
}

export function emptyTokenUsage(): TokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
}

/**
 * Normalize a pi-ai / pi-agent-core `AssistantMessage.usage` object.
 * In pi-ai, `input` is already non-cached input, separate from `cacheRead` and `cacheWrite`.
 */
export function normalizePiUsage(raw: unknown, calls = 1): NormalizedTokens | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  const input = firstInt(rec, ['input', 'inputTokens', 'input_tokens']) ?? 0;
  const output = firstInt(rec, ['output', 'outputTokens', 'output_tokens']) ?? 0;
  const cacheRead = firstInt(rec, ['cacheRead', 'cacheReadTokens', 'cache_read_tokens']) ?? 0;
  const cacheWrite = firstInt(rec, ['cacheWrite', 'cacheWriteTokens', 'cache_write_tokens']) ?? 0;
  const rawTotal = firstInt(rec, ['totalTokens', 'total_tokens', 'total']) ?? 0;
  const sum = input + output + cacheRead + cacheWrite;
  const total = sum > 0 ? sum : rawTotal;
  if (total <= 0) return undefined;
  return { input, output, cacheRead, cacheWrite, total, calls: Math.max(1, nonNegInt(calls) || 1) };
}

/**
 * Normalize a Codex `app-server` token usage breakdown.
 * OpenAI / Codex reports `inputTokens` INCLUDING `cachedInputTokens`, so we subtract
 * `cachedInputTokens` to avoid double-counting cached prompt tokens.
 */
export function normalizeCodexUsage(raw: unknown, calls = 1): NormalizedTokens | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  const rawInput = firstInt(rec, ['inputTokens', 'input_tokens']) ?? 0;
  const cacheRead = firstInt(rec, ['cachedInputTokens', 'cached_input_tokens', 'cacheRead']) ?? 0;
  const output = firstInt(rec, ['outputTokens', 'output_tokens']) ?? 0;
  const rawTotal = firstInt(rec, ['totalTokens', 'total_tokens', 'total']) ?? 0;
  const input = Math.max(0, rawInput - cacheRead);
  const sum = input + cacheRead + output;
  const total = sum > 0 ? sum : rawTotal;
  if (total <= 0) return undefined;
  return {
    input,
    output,
    cacheRead,
    cacheWrite: 0,
    total,
    calls: Math.max(1, nonNegInt(calls) || 1),
  };
}

/**
 * Defensively normalize usage emitted by an ACP worker (`usage_update` or `PromptResponse.usage`).
 */
export function normalizeAcpUsage(raw: unknown, calls = 1): NormalizedTokens | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  const rawInput =
    firstInt(rec, ['inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens', 'input']) ?? 0;
  const rawOutput =
    firstInt(rec, [
      'outputTokens',
      'output_tokens',
      'completionTokens',
      'completion_tokens',
      'output',
    ]) ?? 0;
  const thoughtTokens =
    firstInt(rec, [
      'thoughtTokens',
      'thought_tokens',
      'thoughtsTokenCount',
      'reasoningTokens',
      'reasoning_tokens',
      'reasoningOutputTokens',
      'reasoning_output_tokens',
    ]) ?? 0;
  const cacheRead =
    firstInt(rec, [
      'cachedReadTokens',
      'cached_read_tokens',
      'cacheReadTokens',
      'cache_read_tokens',
      'cachedInputTokens',
      'cached_input_tokens',
      'cacheRead',
    ]) ?? 0;
  const cacheWrite =
    firstInt(rec, [
      'cachedWriteTokens',
      'cached_write_tokens',
      'cacheWriteTokens',
      'cache_write_tokens',
      'cacheWrite',
    ]) ?? 0;
  const rawTotal = firstInt(rec, ['totalTokens', 'total_tokens', 'total']) ?? 0;

  // Some providers (e.g. OpenAI/Codex) fold reasoning tokens into outputTokens, while ACP /
  // Gemini reports `thoughtTokens` separately. Only add `thoughtTokens` when not already folded.
  const outputIncludesThought =
    thoughtTokens > 0 &&
    rawOutput >= thoughtTokens &&
    ((rawTotal > 0 &&
      (rawTotal === rawInput + rawOutput + cacheWrite ||
        rawTotal === rawInput + cacheRead + cacheWrite + rawOutput)) ||
      'reasoningOutputTokens' in rec ||
      'reasoning_output_tokens' in rec);
  const output = outputIncludesThought ? rawOutput : rawOutput + thoughtTokens;

  // Detect OpenAI-style payloads where rawInput already includes cacheRead.
  const inputIncludesCache =
    cacheRead > 0 &&
    rawInput >= cacheRead &&
    ((rawTotal > 0 && rawTotal === rawInput + output + cacheWrite) ||
      'cachedInputTokens' in rec ||
      'cached_input_tokens' in rec);
  const input = inputIncludesCache ? Math.max(0, rawInput - cacheRead) : rawInput;
  const sum = input + cacheRead + cacheWrite + output;
  const total = sum > 0 ? sum : rawTotal;
  if (total <= 0) return undefined;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total,
    calls: Math.max(1, nonNegInt(calls) || 1),
  };
}

/** Compute a non-negative delta between two cumulative usage snapshots (e.g., resumed Codex threads). */
export function diffNormalizedTokens(
  current: NormalizedTokens,
  baseline?: NormalizedTokens,
): NormalizedTokens | undefined {
  if (!baseline) return current;
  const input = Math.max(0, current.input - baseline.input);
  const output = Math.max(0, current.output - baseline.output);
  const cacheRead = Math.max(0, current.cacheRead - baseline.cacheRead);
  const cacheWrite = Math.max(0, current.cacheWrite - baseline.cacheWrite);
  const sum = input + output + cacheRead + cacheWrite;
  const total = sum > 0 ? sum : Math.max(0, current.total - baseline.total);
  if (total <= 0) return undefined;
  return { input, output, cacheRead, cacheWrite, total, calls: Math.max(1, current.calls) };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function clampTzOffset(minutes: number | undefined, now: number): number {
  if (typeof minutes === 'number' && Number.isFinite(minutes)) {
    return Math.max(-840, Math.min(840, Math.round(minutes)));
  }
  return new Date(now).getTimezoneOffset();
}

function rowToTokenUsage(row: {
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  total_tokens: number | null;
  calls: number | null;
}): TokenUsage {
  return {
    input: Number(row.input_tokens ?? 0),
    output: Number(row.output_tokens ?? 0),
    cacheRead: Number(row.cache_read_tokens ?? 0),
    cacheWrite: Number(row.cache_write_tokens ?? 0),
    total: Number(row.total_tokens ?? 0),
    calls: Number(row.calls ?? 0),
  };
}

function addTokenUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    total: a.total + b.total,
    calls: a.calls + b.calls,
  };
}

export class UsageStore {
  private readonly ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  /** Append one usage record (or one unreported marker row when `reported: false`). */
  record(entry: NewUsageRow): number {
    const at = entry.at ?? Date.now();
    const reported = entry.reported ? 1 : 0;
    const input = reported ? nonNegInt(entry.input) : 0;
    const output = reported ? nonNegInt(entry.output) : 0;
    const cacheRead = reported ? nonNegInt(entry.cacheRead) : 0;
    const cacheWrite = reported ? nonNegInt(entry.cacheWrite) : 0;
    const sum = input + output + cacheRead + cacheWrite;
    const total = reported ? (sum > 0 ? sum : nonNegInt(entry.total)) : 0;
    const calls = Math.max(1, nonNegInt(entry.calls) || 1);
    const result = this.ledger.db
      .prepare(
        `INSERT INTO token_usage
           (at, source, runtime, provider, model, task_id, turn_num, routine_id, reported,
            input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, calls)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        at,
        entry.source,
        entry.runtime,
        entry.provider ?? null,
        entry.model ?? null,
        entry.taskId ?? null,
        entry.turnNum ?? null,
        entry.routineId ?? null,
        reported,
        input,
        output,
        cacheRead,
        cacheWrite,
        total,
        calls,
      );
    return Number(result.lastInsertRowid);
  }

  /** Aggregated token usage for a single task across all turns; undefined if no rows exist. */
  forTask(taskId: string): TaskUsageSummary | undefined {
    const row = this.ledger.db
      .prepare(
        `SELECT
           COUNT(*) AS row_count,
           SUM(CASE WHEN reported = 1 THEN 1 ELSE 0 END) AS reported_rows,
           SUM(CASE WHEN reported = 1 THEN input_tokens ELSE 0 END) AS input_tokens,
           SUM(CASE WHEN reported = 1 THEN output_tokens ELSE 0 END) AS output_tokens,
           SUM(CASE WHEN reported = 1 THEN cache_read_tokens ELSE 0 END) AS cache_read_tokens,
           SUM(CASE WHEN reported = 1 THEN cache_write_tokens ELSE 0 END) AS cache_write_tokens,
           SUM(CASE WHEN reported = 1 THEN total_tokens ELSE 0 END) AS total_tokens,
           SUM(CASE WHEN reported = 1 THEN calls ELSE 0 END) AS calls
         FROM token_usage
         WHERE task_id = ?`,
      )
      .get(taskId) as {
      row_count: number;
      reported_rows: number | null;
      input_tokens: number | null;
      output_tokens: number | null;
      cache_read_tokens: number | null;
      cache_write_tokens: number | null;
      total_tokens: number | null;
      calls: number | null;
    };
    if (!row || row.row_count === 0) return undefined;

    const unreportedRow = this.ledger.db
      .prepare(
        `SELECT COUNT(*) AS n FROM (
           SELECT COALESCE(turn_num, -id) AS turn_key
           FROM token_usage
           WHERE task_id = ?
           GROUP BY turn_key
           HAVING MAX(reported) = 0
         )`,
      )
      .get(taskId) as { n: number };
    const unreportedTurns = Number(unreportedRow?.n ?? 0);
    const hasReported = Number(row.reported_rows ?? 0) > 0;
    const usage = hasReported ? rowToTokenUsage(row) : emptyTokenUsage();
    return {
      reported: hasReported,
      ...usage,
      ...(unreportedTurns > 0 ? { unreportedTurns } : {}),
    };
  }

  /** Batch-aggregated token usage keyed by task id, optionally scoped to `taskIds`. */
  forAllTasks(taskIds?: readonly string[]): Map<string, TaskUsageSummary> {
    if (taskIds !== undefined && taskIds.length === 0) return new Map();
    const filterSql =
      taskIds !== undefined
        ? `task_id IN (${taskIds.map(() => '?').join(', ')})`
        : 'task_id IS NOT NULL';
    const params = taskIds ?? [];
    const rows = this.ledger.db
      .prepare(
        `SELECT
           task_id,
           SUM(CASE WHEN reported = 1 THEN 1 ELSE 0 END) AS reported_rows,
           SUM(CASE WHEN reported = 1 THEN input_tokens ELSE 0 END) AS input_tokens,
           SUM(CASE WHEN reported = 1 THEN output_tokens ELSE 0 END) AS output_tokens,
           SUM(CASE WHEN reported = 1 THEN cache_read_tokens ELSE 0 END) AS cache_read_tokens,
           SUM(CASE WHEN reported = 1 THEN cache_write_tokens ELSE 0 END) AS cache_write_tokens,
           SUM(CASE WHEN reported = 1 THEN total_tokens ELSE 0 END) AS total_tokens,
           SUM(CASE WHEN reported = 1 THEN calls ELSE 0 END) AS calls
         FROM token_usage
         WHERE ${filterSql}
         GROUP BY task_id`,
      )
      .all(...params) as unknown as {
      task_id: string;
      reported_rows: number | null;
      input_tokens: number | null;
      output_tokens: number | null;
      cache_read_tokens: number | null;
      cache_write_tokens: number | null;
      total_tokens: number | null;
      calls: number | null;
    }[];
    if (rows.length === 0) return new Map();

    const unreportedRows = this.ledger.db
      .prepare(
        `SELECT task_id, COUNT(*) AS n FROM (
           SELECT task_id, COALESCE(turn_num, -id) AS turn_key
           FROM token_usage
           WHERE ${filterSql}
           GROUP BY task_id, turn_key
           HAVING MAX(reported) = 0
         )
         GROUP BY task_id`,
      )
      .all(...params) as unknown as { task_id: string; n: number }[];
    const unreportedByTask = new Map(unreportedRows.map((r) => [r.task_id, Number(r.n)]));

    const out = new Map<string, TaskUsageSummary>();
    for (const row of rows) {
      const hasReported = Number(row.reported_rows ?? 0) > 0;
      const usage = hasReported ? rowToTokenUsage(row) : emptyTokenUsage();
      const unreportedTurns = unreportedByTask.get(row.task_id) ?? 0;
      out.set(row.task_id, {
        reported: hasReported,
        ...usage,
        ...(unreportedTurns > 0 ? { unreportedTurns } : {}),
      });
    }
    return out;
  }

  /** Aggregated token usage keyed by 1-based turn number for a task. */
  forTaskTurns(taskId: string): Map<number, TaskUsageSummary> {
    const rows = this.ledger.db
      .prepare(
        `SELECT
           turn_num,
           MAX(reported) AS any_reported,
           SUM(CASE WHEN reported = 1 THEN input_tokens ELSE 0 END) AS input_tokens,
           SUM(CASE WHEN reported = 1 THEN output_tokens ELSE 0 END) AS output_tokens,
           SUM(CASE WHEN reported = 1 THEN cache_read_tokens ELSE 0 END) AS cache_read_tokens,
           SUM(CASE WHEN reported = 1 THEN cache_write_tokens ELSE 0 END) AS cache_write_tokens,
           SUM(CASE WHEN reported = 1 THEN total_tokens ELSE 0 END) AS total_tokens,
           SUM(CASE WHEN reported = 1 THEN calls ELSE 0 END) AS calls
         FROM token_usage
         WHERE task_id = ? AND turn_num IS NOT NULL
         GROUP BY turn_num`,
      )
      .all(taskId) as unknown as {
      turn_num: number;
      any_reported: number;
      input_tokens: number | null;
      output_tokens: number | null;
      cache_read_tokens: number | null;
      cache_write_tokens: number | null;
      total_tokens: number | null;
      calls: number | null;
    }[];
    const out = new Map<number, TaskUsageSummary>();
    for (const row of rows) {
      const reported = Number(row.any_reported) === 1;
      const usage = reported ? rowToTokenUsage(row) : emptyTokenUsage();
      out.set(row.turn_num, {
        reported,
        ...usage,
        ...(reported ? {} : { unreportedTurns: 1 }),
      });
    }
    return out;
  }

  /** Aggregated global usage summary for Settings -> Usage (`GET /usage`). */
  summary(options: UsageQueryOptions = {}): UsageSummary {
    const range: UsageRange = options.range ?? '7d';
    const now = options.now ?? Date.now();
    const tzOffsetMinutes = clampTzOffset(options.tzOffsetMinutes, now);
    // localMs = utcMs + offsetMs so Date.getUTC* yields exact local calendar parts.
    const offsetMs = -tzOffsetMinutes * 60_000;
    const localNow = new Date(now + offsetMs);
    const localDayStart =
      Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate()) - offsetMs;

    let since = 0;
    let granularity: UsageGranularity = 'day';
    if (range === 'today') {
      since = localDayStart;
      granularity = '4h';
    } else if (range === '7d') {
      since = localDayStart - 6 * DAY_MS;
      granularity = 'day';
    } else if (range === '30d') {
      since = localDayStart - 29 * DAY_MS;
      granularity = 'day';
    } else {
      since = 0;
      granularity = 'month';
    }

    const whereRange = since > 0 ? 'WHERE at >= ?' : '';
    const rangeArgs = since > 0 ? [since] : [];

    // 1. Totals & unreported count
    const totalRow = this.ledger.db
      .prepare(
        `SELECT
           SUM(CASE WHEN reported = 1 THEN input_tokens ELSE 0 END) AS input_tokens,
           SUM(CASE WHEN reported = 1 THEN output_tokens ELSE 0 END) AS output_tokens,
           SUM(CASE WHEN reported = 1 THEN cache_read_tokens ELSE 0 END) AS cache_read_tokens,
           SUM(CASE WHEN reported = 1 THEN cache_write_tokens ELSE 0 END) AS cache_write_tokens,
           SUM(CASE WHEN reported = 1 THEN total_tokens ELSE 0 END) AS total_tokens,
           SUM(CASE WHEN reported = 1 THEN calls ELSE 0 END) AS calls,
           SUM(CASE WHEN reported = 0 THEN 1 ELSE 0 END) AS unreported_count
         FROM token_usage
         ${whereRange}`,
      )
      .get(...rangeArgs) as {
      input_tokens: number | null;
      output_tokens: number | null;
      cache_read_tokens: number | null;
      cache_write_tokens: number | null;
      total_tokens: number | null;
      calls: number | null;
      unreported_count: number | null;
    };
    const totals = rowToTokenUsage(totalRow);
    const unreportedCount = Number(totalRow.unreported_count ?? 0);

    // 2. Time-series buckets
    const series = this.buildSeries(range, granularity, since, localDayStart, offsetMs, localNow);

    // 3. Breakdown by source -> grouped into task / assistant / background
    const sourceRows = this.ledger.db
      .prepare(
        `SELECT
           source,
           SUM(input_tokens) AS input_tokens,
           SUM(output_tokens) AS output_tokens,
           SUM(cache_read_tokens) AS cache_read_tokens,
           SUM(cache_write_tokens) AS cache_write_tokens,
           SUM(total_tokens) AS total_tokens,
           SUM(calls) AS calls,
           COUNT(DISTINCT task_id) AS task_count
         FROM token_usage
         WHERE reported = 1 ${since > 0 ? 'AND at >= ?' : ''}
         GROUP BY source`,
      )
      .all(...rangeArgs) as unknown as {
      source: UsageSource;
      input_tokens: number | null;
      output_tokens: number | null;
      cache_read_tokens: number | null;
      cache_write_tokens: number | null;
      total_tokens: number | null;
      calls: number | null;
      task_count: number | null;
    }[];

    const bySourceMap = new Map<UsageSource, { usage: TokenUsage; taskCount: number }>();
    for (const row of sourceRows) {
      bySourceMap.set(row.source, {
        usage: rowToTokenUsage(row),
        taskCount: Number(row.task_count ?? 0),
      });
    }

    const bySource: UsageSourceItem[] = [];
    const taskGroup = bySourceMap.get('task');
    if (taskGroup && taskGroup.usage.total > 0) {
      bySource.push({
        group: 'task',
        usage: taskGroup.usage,
        ...(taskGroup.taskCount > 0 ? { taskCount: taskGroup.taskCount } : {}),
      });
    }
    const assistantGroup = bySourceMap.get('assistant');
    if (assistantGroup && assistantGroup.usage.total > 0) {
      bySource.push({
        group: 'assistant',
        usage: assistantGroup.usage,
      });
    }

    let bgTotal = emptyTokenUsage();
    const bgChildren: UsageSubSourceItem[] = [];
    for (const src of BACKGROUND_USAGE_SOURCES) {
      const entry = bySourceMap.get(src);
      if (entry && entry.usage.total > 0) {
        bgTotal = addTokenUsage(bgTotal, entry.usage);
        bgChildren.push({ source: src, usage: entry.usage });
      }
    }
    bgChildren.sort((a, b) => b.usage.total - a.usage.total);
    if (bgTotal.total > 0) {
      bySource.push({
        group: 'background',
        usage: bgTotal,
        children: bgChildren,
      });
    }
    const groupOrder: Record<UsageSourceGroup, number> = { task: 0, assistant: 1, background: 2 };
    bySource.sort(
      (a, b) => b.usage.total - a.usage.total || groupOrder[a.group] - groupOrder[b.group],
    );

    // 4. Breakdown by runtime / provider / model (including unreported external runtimes)
    const modelRows = this.ledger.db
      .prepare(
        `SELECT
           runtime,
           provider,
           model,
           MAX(reported) AS any_reported,
           SUM(CASE WHEN reported = 1 THEN input_tokens ELSE 0 END) AS input_tokens,
           SUM(CASE WHEN reported = 1 THEN output_tokens ELSE 0 END) AS output_tokens,
           SUM(CASE WHEN reported = 1 THEN cache_read_tokens ELSE 0 END) AS cache_read_tokens,
           SUM(CASE WHEN reported = 1 THEN cache_write_tokens ELSE 0 END) AS cache_write_tokens,
           SUM(CASE WHEN reported = 1 THEN total_tokens ELSE 0 END) AS total_tokens,
           SUM(CASE WHEN reported = 1 THEN calls ELSE 0 END) AS calls,
           SUM(CASE WHEN reported = 0 THEN 1 ELSE 0 END) AS unreported_count,
           COUNT(DISTINCT task_id) AS task_count
         FROM token_usage
         ${whereRange}
         GROUP BY runtime, provider, model
         ORDER BY any_reported DESC, total_tokens DESC, unreported_count DESC, runtime ASC`,
      )
      .all(...rangeArgs) as unknown as {
      runtime: string;
      provider: string | null;
      model: string | null;
      any_reported: number;
      input_tokens: number | null;
      output_tokens: number | null;
      cache_read_tokens: number | null;
      cache_write_tokens: number | null;
      total_tokens: number | null;
      calls: number | null;
      unreported_count: number | null;
      task_count: number | null;
    }[];

    const defaultModels = options.defaultModels ?? {};
    const mergedModels = new Map<
      string,
      {
        runtime: string;
        provider?: string;
        model?: string;
        reported: boolean;
        usage: TokenUsage;
        unreportedCount: number;
        taskCount: number;
      }
    >();
    for (const row of modelRows) {
      const reported = Number(row.any_reported) === 1;
      const taskCount = Number(row.task_count ?? 0);
      const effectiveModel = row.model ?? defaultModels[row.runtime];
      const key = `${row.runtime}\0${effectiveModel ?? ''}`;
      const rowUsage = reported ? rowToTokenUsage(row) : emptyTokenUsage();
      const existing = mergedModels.get(key);
      if (existing) {
        existing.reported = existing.reported || reported;
        if (!existing.provider && row.provider) existing.provider = row.provider;
        existing.usage = addTokenUsage(existing.usage, rowUsage);
        existing.unreportedCount += Number(row.unreported_count ?? 0);
        existing.taskCount += taskCount;
      } else {
        mergedModels.set(key, {
          runtime: row.runtime,
          ...(row.provider ? { provider: row.provider } : {}),
          ...(effectiveModel ? { model: effectiveModel } : {}),
          reported,
          usage: rowUsage,
          unreportedCount: Number(row.unreported_count ?? 0),
          taskCount,
        });
      }
    }
    const byModel: UsageModelItem[] = [...mergedModels.values()]
      .sort(
        (a, b) =>
          Number(b.reported) - Number(a.reported) ||
          b.usage.total - a.usage.total ||
          b.unreportedCount - a.unreportedCount ||
          a.runtime.localeCompare(b.runtime),
      )
      .map((entry) => ({
        runtime: entry.runtime,
        ...(entry.provider ? { provider: entry.provider } : {}),
        ...(entry.model ? { model: entry.model } : {}),
        reported: entry.reported,
        usage: entry.usage,
        unreportedCount: entry.unreportedCount,
        ...(entry.taskCount > 0 ? { taskCount: entry.taskCount } : {}),
      }));

    // 5. Top tasks within range (tasks that consumed reported tokens)
    const taskRows = this.ledger.db
      .prepare(
        `SELECT
           u.task_id AS task_id,
           t.title AS title,
           t.runtime AS runtime,
           t.model AS model,
           t.updated_at AS updated_at,
           (SELECT COUNT(*) FROM task_turn tt WHERE tt.task_id = u.task_id AND NOT ${sameRoundSql('tt')}) AS turn_count,
           SUM(u.input_tokens) AS input_tokens,
           SUM(u.output_tokens) AS output_tokens,
           SUM(u.cache_read_tokens) AS cache_read_tokens,
           SUM(u.cache_write_tokens) AS cache_write_tokens,
           SUM(u.total_tokens) AS total_tokens,
           SUM(u.calls) AS calls
         FROM token_usage u
         JOIN task t ON t.id = u.task_id
         WHERE u.reported = 1 AND u.task_id IS NOT NULL ${since > 0 ? 'AND u.at >= ?' : ''}
         GROUP BY u.task_id
         ORDER BY total_tokens DESC, t.updated_at DESC
         LIMIT 10`,
      )
      .all(...rangeArgs) as unknown as {
      task_id: string;
      title: string;
      runtime: string;
      model: string | null;
      updated_at: number;
      turn_count: number;
      input_tokens: number | null;
      output_tokens: number | null;
      cache_read_tokens: number | null;
      cache_write_tokens: number | null;
      total_tokens: number | null;
      calls: number | null;
    }[];

    const topTasks: UsageTaskItem[] = taskRows.map((row) => ({
      taskId: row.task_id,
      title: row.title,
      runtime: row.runtime,
      ...(row.model ? { model: row.model } : {}),
      turnCount: Math.max(1, Number(row.turn_count ?? 0)),
      updatedAt: new Date(row.updated_at).toISOString(),
      usage: rowToTokenUsage(row),
    }));

    return {
      range,
      granularity,
      totals,
      unreportedCount,
      series,
      bySource,
      byModel,
      topTasks,
    };
  }

  private buildSeries(
    range: UsageRange,
    granularity: UsageGranularity,
    since: number,
    localDayStart: number,
    offsetMs: number,
    localNow: Date,
  ): UsageBucket[] {
    if (range === 'today') {
      const rows = this.ledger.db
        .prepare(
          `SELECT
             CAST((at - ?) / ? AS INTEGER) AS bucket_idx,
             SUM(input_tokens) AS input_tokens,
             SUM(output_tokens) AS output_tokens,
             SUM(cache_read_tokens) AS cache_read_tokens,
             SUM(cache_write_tokens) AS cache_write_tokens,
             SUM(total_tokens) AS total_tokens,
             SUM(calls) AS calls
           FROM token_usage
           WHERE reported = 1 AND at >= ? AND at < ?
           GROUP BY bucket_idx`,
        )
        .all(since, FOUR_HOURS_MS, since, localDayStart + DAY_MS) as unknown as {
        bucket_idx: number;
        input_tokens: number | null;
        output_tokens: number | null;
        cache_read_tokens: number | null;
        cache_write_tokens: number | null;
        total_tokens: number | null;
        calls: number | null;
      }[];
      const byIdx = new Map(rows.map((r) => [r.bucket_idx, rowToTokenUsage(r)]));
      const buckets: UsageBucket[] = [];
      for (let i = 0; i < 6; i++) {
        const startMs = since + i * FOUR_HOURS_MS;
        buckets.push({
          key: pad2(i * 4),
          startAt: new Date(startMs).toISOString(),
          usage: byIdx.get(i) ?? emptyTokenUsage(),
        });
      }
      return buckets;
    }

    if (range === '7d' || range === '30d') {
      const days = range === '7d' ? 7 : 30;
      const rows = this.ledger.db
        .prepare(
          `SELECT
             CAST((at - ?) / ? AS INTEGER) AS bucket_idx,
             SUM(input_tokens) AS input_tokens,
             SUM(output_tokens) AS output_tokens,
             SUM(cache_read_tokens) AS cache_read_tokens,
             SUM(cache_write_tokens) AS cache_write_tokens,
             SUM(total_tokens) AS total_tokens,
             SUM(calls) AS calls
           FROM token_usage
           WHERE reported = 1 AND at >= ? AND at < ?
           GROUP BY bucket_idx`,
        )
        .all(since, DAY_MS, since, localDayStart + DAY_MS) as unknown as {
        bucket_idx: number;
        input_tokens: number | null;
        output_tokens: number | null;
        cache_read_tokens: number | null;
        cache_write_tokens: number | null;
        total_tokens: number | null;
        calls: number | null;
      }[];
      const byIdx = new Map(rows.map((r) => [r.bucket_idx, rowToTokenUsage(r)]));
      const buckets: UsageBucket[] = [];
      for (let i = 0; i < days; i++) {
        const startMs = since + i * DAY_MS;
        const localDate = new Date(startMs + offsetMs);
        const key = `${localDate.getUTCFullYear()}-${pad2(localDate.getUTCMonth() + 1)}-${pad2(localDate.getUTCDate())}`;
        buckets.push({
          key,
          startAt: new Date(startMs).toISOString(),
          usage: byIdx.get(i) ?? emptyTokenUsage(),
        });
      }
      return buckets;
    }

    // range === 'all' -> monthly buckets (up to last 12 months ending at current local month)
    const rows = this.ledger.db
      .prepare(
        `SELECT
           strftime('%Y-%m', (at + ?) / 1000.0, 'unixepoch') AS ym,
           SUM(input_tokens) AS input_tokens,
           SUM(output_tokens) AS output_tokens,
           SUM(cache_read_tokens) AS cache_read_tokens,
           SUM(cache_write_tokens) AS cache_write_tokens,
           SUM(total_tokens) AS total_tokens,
           SUM(calls) AS calls
         FROM token_usage
         WHERE reported = 1
         GROUP BY ym
         ORDER BY ym ASC`,
      )
      .all(offsetMs) as unknown as {
      ym: string;
      input_tokens: number | null;
      output_tokens: number | null;
      cache_read_tokens: number | null;
      cache_write_tokens: number | null;
      total_tokens: number | null;
      calls: number | null;
    }[];

    const byYm = new Map(rows.map((r) => [r.ym, rowToTokenUsage(r)]));
    const endYear = localNow.getUTCFullYear();
    const endMonth = localNow.getUTCMonth(); // 0-based
    const endTotalMonths = endYear * 12 + endMonth;

    let startTotalMonths = endTotalMonths - 5; // show at least 6 months when sparse
    const firstYm = rows[0]?.ym;
    if (firstYm && /^\d{4}-\d{2}$/.test(firstYm)) {
      const [yStr, mStr] = firstYm.split('-');
      const firstTotal = Number(yStr) * 12 + (Number(mStr) - 1);
      startTotalMonths = Math.max(endTotalMonths - 11, Math.min(startTotalMonths, firstTotal));
    }

    const buckets: UsageBucket[] = [];
    for (let m = startTotalMonths; m <= endTotalMonths; m++) {
      const year = Math.floor(m / 12);
      const month = m % 12;
      const key = `${year}-${pad2(month + 1)}`;
      const startMs = Date.UTC(year, month, 1) - offsetMs;
      buckets.push({
        key,
        startAt: new Date(startMs).toISOString(),
        usage: byYm.get(key) ?? emptyTokenUsage(),
      });
    }
    void granularity;
    return buckets;
  }
}
