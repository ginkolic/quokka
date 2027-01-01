// Offline reader, tree builder, Prompt Cache analyzer, and exporter for `<stateDir>/logs/traces/`
// (ARCHITECTURE 11). Used by `quokka trace` CLI subcommands without needing a running daemon.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { TraceSpan, TraceSpanKind, TraceUsage, WireFrame } from './trace.ts';

export interface TraceFilter {
  sinceMs?: number;
  untilMs?: number;
  /** Category prefix or exact span kind (e.g. `assistant`, `task`, `judge`, `dream`, `worker.turn`). */
  kind?: string;
  taskId?: string;
  traceId?: string;
  failedOnly?: boolean;
}

export interface TraceSummary {
  traceId: string;
  rootKind: TraceSpanKind;
  rootName: string;
  startAt: number;
  endAt: number;
  durationMs: number;
  spanCount: number;
  status: 'ok' | 'error' | 'aborted' | 'denied' | 'timeout';
  taskIds: string[];
  models: string[];
  runtimes: string[];
  usage: TraceUsage;
  anomalies: string[];
}

export interface TraceTreeNode {
  span: TraceSpan;
  children: TraceTreeNode[];
}

export interface CacheAnalysisRow {
  traceId: string;
  spanId: string;
  at: number;
  scope: string;
  provider?: string;
  model?: string;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  /** `cacheRead / (input + cacheRead)` when prompt tokens > 0. */
  cacheHitRatio?: number;
  ttftMs?: number;
  durationMs: number;
  systemHash?: string;
  toolsHash?: string;
  epochHash?: string;
  prefixHash?: string;
  messageCount?: number;
  foldAdvanced?: boolean;
  windowAdvanced?: boolean;
  inTurnPruned?: boolean;
  /** Human-readable reasons why the prefix changed relative to the previous call in this scope. */
  changed: string[];
}

export interface TraceExportBundle {
  v: 1;
  exportedAt: string;
  query: string;
  traceIds: string[];
  spans: TraceSpan[];
  payloads: Record<string, unknown>;
  wire: Record<string, WireFrame[]>;
}

const ZERO_USAGE: TraceUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

function addUsage(a: TraceUsage, b?: TraceUsage): TraceUsage {
  if (!b) return a;
  return {
    input: a.input + (b.input || 0),
    output: a.output + (b.output || 0),
    cacheRead: a.cacheRead + (b.cacheRead || 0),
    cacheWrite: a.cacheWrite + (b.cacheWrite || 0),
    total: a.total + (b.total || 0),
  };
}

function matchesKindFilter(kind: TraceSpanKind, filter: string): boolean {
  const f = filter.trim().toLowerCase();
  if (!f) return true;
  if (kind.toLowerCase() === f) return true;
  if (kind.toLowerCase().startsWith(`${f}.`)) return true;
  if (f === 'dream' && kind === 'memory.dream') return true;
  if (f === 'epoch' && kind === 'context.epoch') return true;
  if (f === 'worker' && (kind === 'worker.turn' || kind === 'mcp.gateway')) return true;
  if (
    f === 'task' &&
    (kind.startsWith('task.') || kind === 'worker.turn' || kind === 'judge.closure')
  )
    return true;
  if (f === 'judge' && (kind.startsWith('judge.') || kind === 'gate.decision')) return true;
  return false;
}

function spanFileDateBounds(fileName: string): { startMs: number; endMs: number } | undefined {
  const m = /^spans-(\d{4})-(\d{2})-(\d{2})\.jsonl$/.exec(fileName);
  if (!m) return undefined;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  const startMs = new Date(y, mo, d, 0, 0, 0, 0).getTime();
  const endMs = new Date(y, mo, d, 23, 59, 59, 999).getTime();
  return Number.isFinite(startMs) && Number.isFinite(endMs) ? { startMs, endMs } : undefined;
}

/** Read all spans under `tracesDir` matching optional time and id filters. */
export function readTraceSpans(tracesDir: string, filter: TraceFilter = {}): TraceSpan[] {
  const root = resolve(tracesDir);
  if (!existsSync(root)) return [];
  let names: string[];
  try {
    names = readdirSync(root)
      .filter((name) => /^spans-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
      .sort();
  } catch {
    return [];
  }

  const out: TraceSpan[] = [];
  for (const name of names) {
    const bounds = spanFileDateBounds(name);
    if (bounds) {
      if (filter.sinceMs !== undefined && bounds.endMs < filter.sinceMs) continue;
      if (filter.untilMs !== undefined && bounds.startMs > filter.untilMs) continue;
    }
    let content: string;
    try {
      content = readFileSync(join(root, name), 'utf8');
    } catch {
      continue;
    }
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object') continue;
      const span = parsed as TraceSpan;
      if (span.v !== 1 || typeof span.traceId !== 'string' || typeof span.spanId !== 'string') {
        continue;
      }
      if (filter.sinceMs !== undefined && span.startAt < filter.sinceMs) continue;
      if (filter.untilMs !== undefined && span.startAt > filter.untilMs) continue;
      if (filter.traceId && span.traceId !== filter.traceId) continue;
      if (filter.taskId && span.refs?.taskId !== filter.taskId) continue;
      out.push(span);
    }
  }
  out.sort((a, b) => a.startAt - b.startAt || a.spanId.localeCompare(b.spanId));
  return out;
}

/** Resolve all spans belonging to a `traceId`, `taskId`, or unique prefix match. */
export function findTraceSpans(
  tracesDir: string,
  idOrTaskId: string,
): {
  traceIds: string[];
  spans: TraceSpan[];
} {
  const all = readTraceSpans(tracesDir);
  const query = idOrTaskId.trim();
  if (!query) return { traceIds: [], spans: [] };

  // 1. Exact traceId match
  const exactTrace = all.filter((s) => s.traceId === query);
  if (exactTrace.length > 0) return { traceIds: [query], spans: exactTrace };

  // 2. Exact taskId match (return all spans in every trace touching that task)
  const taskTraceIds = new Set<string>();
  for (const s of all) {
    if (s.refs?.taskId === query) taskTraceIds.add(s.traceId);
  }
  if (taskTraceIds.size > 0) {
    const ids = [...taskTraceIds];
    return {
      traceIds: ids,
      spans: all.filter((s) => taskTraceIds.has(s.traceId)),
    };
  }

  // 3. Unique prefix match on traceId or taskId
  const prefixTraceIds = new Set<string>();
  for (const s of all) {
    if (s.traceId.startsWith(query) || s.refs?.taskId?.startsWith(query)) {
      prefixTraceIds.add(s.traceId);
    }
  }
  if (prefixTraceIds.size > 0) {
    const ids = [...prefixTraceIds];
    return {
      traceIds: ids,
      spans: all.filter((s) => prefixTraceIds.has(s.traceId)),
    };
  }

  return { traceIds: [], spans: [] };
}

/** Group spans by `traceId` into summaries, newest first, applying trace-level filters. */
export function summarizeTraces(
  spans: readonly TraceSpan[],
  options: { kind?: string; failedOnly?: boolean; limit?: number } = {},
): TraceSummary[] {
  const byTrace = new Map<string, TraceSpan[]>();
  for (const span of spans) {
    let bucket = byTrace.get(span.traceId);
    if (!bucket) {
      bucket = [];
      byTrace.set(span.traceId, bucket);
    }
    bucket.push(span);
  }

  const summaries: TraceSummary[] = [];
  for (const [traceId, list] of byTrace) {
    if (options.kind && !list.some((s) => matchesKindFilter(s.kind, options.kind!))) continue;

    list.sort((a, b) => a.startAt - b.startAt);
    const idSet = new Set(list.map((s) => s.spanId));
    const root = list.find((s) => !s.parentSpanId || !idSet.has(s.parentSpanId)) ?? list[0]!;

    let startAt = root.startAt;
    let endAt = root.startAt + root.durationMs;
    let usage: TraceUsage = { ...ZERO_USAGE };
    const taskIds = new Set<string>();
    const models = new Set<string>();
    const runtimes = new Set<string>();
    const anomalies = new Set<string>();
    let worstStatus: TraceSummary['status'] = 'ok';

    const rankStatus = (s: TraceSummary['status']) =>
      s === 'error' ? 4 : s === 'timeout' ? 3 : s === 'denied' ? 2 : s === 'aborted' ? 1 : 0;

    for (const s of list) {
      if (s.startAt < startAt) startAt = s.startAt;
      if (s.startAt + s.durationMs > endAt) endAt = s.startAt + s.durationMs;
      usage = addUsage(usage, s.usage);
      if (s.refs?.taskId) taskIds.add(s.refs.taskId);
      const model = typeof s.meta?.['model'] === 'string' ? s.meta['model'] : undefined;
      if (model) models.add(model);
      const rt = typeof s.meta?.['runtime'] === 'string' ? s.meta['runtime'] : undefined;
      if (rt) runtimes.add(rt);

      if (s.status !== 'ok' && s.status !== 'skipped') {
        const mapped = s.status as TraceSummary['status'];
        if (rankStatus(mapped) > rankStatus(worstStatus)) worstStatus = mapped;
      }
      if (s.kind === 'judge.approval' && s.meta?.['failed'] === true) {
        anomalies.add('judge-failed');
      }
      if (s.kind === 'judge.closure' && s.meta?.['fallback']) {
        anomalies.add('closure-fallback');
      }
      if (s.kind === 'worker.turn' && s.meta?.['modeDegraded']) {
        anomalies.add('mode-degraded');
      }
      if (s.kind === 'worker.turn' && s.meta?.['failureCategory']) {
        anomalies.add(`worker:${String(s.meta['failureCategory'])}`);
      }
      if (s.kind === 'assistant.turn' && s.meta?.['hitTurnCap'] === true) {
        anomalies.add('hit-turn-cap');
      }
      if (s.kind === 'assistant.llm' && s.meta?.['inTurnPruned'] === true) {
        anomalies.add('in-turn-pruned');
      }
    }

    if (options.failedOnly && worstStatus === 'ok' && anomalies.size === 0) continue;

    summaries.push({
      traceId,
      rootKind: root.kind,
      rootName: root.name,
      startAt,
      endAt,
      durationMs: Math.max(0, endAt - startAt),
      spanCount: list.length,
      status: worstStatus,
      taskIds: [...taskIds],
      models: [...models],
      runtimes: [...runtimes],
      usage,
      anomalies: [...anomalies],
    });
  }

  summaries.sort((a, b) => b.startAt - a.startAt);
  const limit = options.limit ?? 30;
  return limit > 0 ? summaries.slice(0, limit) : summaries;
}

/** Build a causal forest of spans ordered chronologically. */
export function buildSpanTree(spans: readonly TraceSpan[]): TraceTreeNode[] {
  const sorted = [...spans].sort((a, b) => a.startAt - b.startAt);
  const nodes = new Map<string, TraceTreeNode>();
  for (const span of sorted) {
    nodes.set(span.spanId, { span, children: [] });
  }
  const roots: TraceTreeNode[] = [];
  for (const span of sorted) {
    const node = nodes.get(span.spanId)!;
    const parent = span.parentSpanId ? nodes.get(span.parentSpanId) : undefined;
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

/**
 * Analyze Prompt Cache hit rates across consecutive `assistant.llm` calls and attribute every
 * prefix change to `system`, `tools`, `epoch`, `fold`, `window`, `inTurnPruned`, or `prefix`.
 */
export function analyzePromptCache(
  spans: readonly TraceSpan[],
  options: { limit?: number; scope?: string } = {},
): CacheAnalysisRow[] {
  const contextByParent = new Map<string, TraceSpan>();
  for (const span of spans) {
    if (span.kind === 'assistant.context' && span.parentSpanId) {
      contextByParent.set(span.parentSpanId, span);
    }
  }

  const llmSpans = spans
    .filter((s) => s.kind === 'assistant.llm')
    .sort((a, b) => a.startAt - b.startAt);

  const prevByScope = new Map<
    string,
    {
      systemHash?: string;
      toolsHash?: string;
      epochHash?: string;
      prefixHash?: string;
      model?: string;
      messageCount?: number;
    }
  >();

  const rows: CacheAnalysisRow[] = [];
  for (const span of llmSpans) {
    const meta = span.meta ?? {};
    const scope = typeof meta['scope'] === 'string' ? meta['scope'] : span.name || 'main';
    if (options.scope && scope !== options.scope) continue;

    const ctxSpan = span.parentSpanId ? contextByParent.get(span.parentSpanId) : undefined;
    const ctxMeta = ctxSpan?.meta ?? {};
    const input = span.usage?.input ?? 0;
    const cacheRead = span.usage?.cacheRead ?? 0;
    const cacheWrite = span.usage?.cacheWrite ?? 0;
    const output = span.usage?.output ?? 0;
    const promptDenom = input + cacheRead;
    const cacheHitRatio = promptDenom > 0 ? cacheRead / promptDenom : undefined;

    const provider = typeof meta['provider'] === 'string' ? meta['provider'] : undefined;
    const model = typeof meta['model'] === 'string' ? meta['model'] : undefined;
    const systemHash = typeof meta['systemHash'] === 'string' ? meta['systemHash'] : undefined;
    const toolsHash = typeof meta['toolsHash'] === 'string' ? meta['toolsHash'] : undefined;
    const epochHash = typeof meta['epochHash'] === 'string' ? meta['epochHash'] : undefined;
    const prefixHash = typeof meta['prefixHash'] === 'string' ? meta['prefixHash'] : undefined;
    const messageCount =
      typeof meta['messageCount'] === 'number' ? meta['messageCount'] : undefined;
    const ttftMs = typeof meta['ttftMs'] === 'number' ? meta['ttftMs'] : undefined;
    const foldAdvanced = ctxMeta['foldAdvanced'] === true ? true : undefined;
    const windowAdvanced = ctxMeta['windowAdvanced'] === true ? true : undefined;
    const inTurnPruned = meta['inTurnPruned'] === true ? true : undefined;

    const prev = prevByScope.get(scope);
    const changed: string[] = [];
    if (prev) {
      if (model && prev.model && model !== prev.model) changed.push('model');
      if (systemHash && prev.systemHash && systemHash !== prev.systemHash) changed.push('system');
      if (toolsHash && prev.toolsHash && toolsHash !== prev.toolsHash) changed.push('tools');
      if (epochHash !== prev.epochHash && (epochHash || prev.epochHash)) changed.push('epoch');
      if (foldAdvanced) changed.push('fold');
      if (windowAdvanced) changed.push('window');
      if (inTurnPruned) changed.push('inTurnPruned');
      if (
        changed.length === 0 &&
        prefixHash &&
        prev.prefixHash &&
        prefixHash !== prev.prefixHash &&
        messageCount !== undefined &&
        prev.messageCount !== undefined &&
        messageCount <= prev.messageCount
      ) {
        changed.push('prefix');
      }
    } else {
      changed.push('cold');
    }

    prevByScope.set(scope, {
      ...(systemHash ? { systemHash } : {}),
      ...(toolsHash ? { toolsHash } : {}),
      ...(epochHash ? { epochHash } : {}),
      ...(prefixHash ? { prefixHash } : {}),
      ...(model ? { model } : {}),
      ...(messageCount !== undefined ? { messageCount } : {}),
    });

    rows.push({
      traceId: span.traceId,
      spanId: span.spanId,
      at: span.startAt,
      scope,
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      input,
      cacheRead,
      cacheWrite,
      output,
      ...(cacheHitRatio !== undefined ? { cacheHitRatio } : {}),
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      durationMs: span.durationMs,
      ...(systemHash ? { systemHash } : {}),
      ...(toolsHash ? { toolsHash } : {}),
      ...(epochHash ? { epochHash } : {}),
      ...(prefixHash ? { prefixHash } : {}),
      ...(messageCount !== undefined ? { messageCount } : {}),
      ...(foldAdvanced ? { foldAdvanced } : {}),
      ...(windowAdvanced ? { windowAdvanced } : {}),
      ...(inTurnPruned ? { inTurnPruned } : {}),
      changed,
    });
  }

  const limit = options.limit ?? 30;
  return limit > 0 && rows.length > limit ? rows.slice(-limit) : rows;
}

function resolveUnder(rootDir: string, relPath: string): string | undefined {
  const root = resolve(rootDir);
  const abs = resolve(root, relPath);
  if (!abs.startsWith(root + sep)) return undefined;
  return abs;
}

/** Lazily load a Level 2 payload JSON file by relative `payloadRef`. */
export function loadSpanPayload(tracesDir: string, payloadRef: string): unknown {
  const abs = resolveUnder(tracesDir, payloadRef);
  if (!abs || !existsSync(abs)) return undefined;
  try {
    return JSON.parse(readFileSync(abs, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Lazily load Level 3 wire frames by relative `wireRef`. */
export function loadWireFrames(tracesDir: string, wireRef: string, limit?: number): WireFrame[] {
  const abs = resolveUnder(tracesDir, wireRef);
  if (!abs || !existsSync(abs)) return [];
  try {
    const lines = readFileSync(abs, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    const out: WireFrame[] = [];
    for (const line of lines) {
      try {
        out.push(JSON.parse(line) as WireFrame);
      } catch {
        continue;
      }
      if (limit !== undefined && out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

/** Build a self-contained JSON export bundle for one trace or task id. */
export function exportTraceBundle(
  tracesDir: string,
  idOrTaskId: string,
  options: { includePayloads?: boolean; includeWire?: boolean } = {},
): TraceExportBundle | undefined {
  const { traceIds, spans } = findTraceSpans(tracesDir, idOrTaskId);
  if (spans.length === 0) return undefined;
  const includePayloads = options.includePayloads ?? true;
  const includeWire = options.includeWire ?? true;
  const payloads: Record<string, unknown> = {};
  const wire: Record<string, WireFrame[]> = {};

  for (const span of spans) {
    if (includePayloads && span.payloadRef) {
      const payload = loadSpanPayload(tracesDir, span.payloadRef);
      if (payload !== undefined) payloads[span.spanId] = payload;
    }
    if (includeWire && span.wireRef) {
      const frames = loadWireFrames(tracesDir, span.wireRef);
      if (frames.length > 0) wire[span.spanId] = frames;
    }
  }

  return {
    v: 1,
    exportedAt: new Date().toISOString(),
    query: idOrTaskId,
    traceIds,
    spans,
    payloads,
    wire,
  };
}

/** Parse a human duration like `30m`, `24h`, `7d` into milliseconds. */
export function parseSinceDuration(raw: string): number | undefined {
  const m = /^(\d+)\s*(s|m|h|d)$/i.exec(raw.trim());
  if (!m) return undefined;
  const value = Number(m[1]);
  const unit = m[2]!.toLowerCase();
  if (!Number.isFinite(value) || value <= 0) return undefined;
  if (unit === 's') return value * 1_000;
  if (unit === 'm') return value * 60_000;
  if (unit === 'h') return value * 60 * 60_000;
  return value * 24 * 60 * 60_000;
}

function fmtMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const min = Math.floor(ms / 60_000);
  const sec = ((ms % 60_000) / 1000).toFixed(0);
  return `${min}m${sec}s`;
}

function fmtTime(ms: number): string {
  const d = new Date(ms);
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${mo}-${day} ${hh}:${mm}:${ss}`;
}

function fmtTokens(u?: TraceUsage): string {
  if (!u || u.total <= 0) return '';
  const prompt = u.input + u.cacheRead;
  const pct =
    prompt > 0 && u.cacheRead > 0 ? ` (${Math.round((u.cacheRead / prompt) * 100)}% cache)` : '';
  return `in=${u.input} cr=${u.cacheRead} cw=${u.cacheWrite} out=${u.output}${pct}`;
}

export function formatTraceList(summaries: readonly TraceSummary[]): string {
  if (summaries.length === 0) return '(no traces found)';
  const lines: string[] = [];
  for (const s of summaries) {
    const tok = fmtTokens(s.usage);
    const metaParts = [
      s.status !== 'ok' ? `[${s.status}]` : undefined,
      s.taskIds.length > 0 ? `task=${s.taskIds.join(',')}` : undefined,
      s.models.length > 0 ? `model=${s.models.slice(0, 2).join(',')}` : undefined,
      s.runtimes.length > 0 ? `rt=${s.runtimes.join(',')}` : undefined,
      tok || undefined,
      s.anomalies.length > 0 ? `!${s.anomalies.join(',')}` : undefined,
    ].filter(Boolean);
    lines.push(
      `${fmtTime(s.startAt)}  ${s.traceId}  ${s.rootKind}:${s.rootName}  ${fmtMs(s.durationMs)}  (${s.spanCount} spans)${metaParts.length > 0 ? `  ${metaParts.join('  ')}` : ''}`,
    );
  }
  return lines.join('\n');
}

export function formatTraceTree(
  tracesDir: string,
  spans: readonly TraceSpan[],
  options: { showPayload?: boolean; showWire?: boolean } = {},
): string {
  if (spans.length === 0) return '(no spans found)';
  const roots = buildSpanTree(spans);
  const baseStart = spans.reduce((min, s) => Math.min(min, s.startAt), spans[0]!.startAt);
  const lines: string[] = [];

  const renderNode = (node: TraceTreeNode, prefix: string, isLast: boolean, isRoot: boolean) => {
    const s = node.span;
    const branch = isRoot ? '' : isLast ? '└─ ' : '├─ ';
    const offset = `+${fmtMs(Math.max(0, s.startAt - baseStart))}`;
    const details: string[] = [];
    if (s.status !== 'ok') details.push(`status=${s.status}`);
    if (s.refs?.taskId) details.push(`task=${s.refs.taskId}`);
    if (s.refs?.turnNum !== undefined) details.push(`turn=${s.refs.turnNum}`);
    if (s.refs?.assignmentIdx !== undefined) details.push(`asgn=${s.refs.assignmentIdx}`);
    if (s.refs?.approvalId) details.push(`apr=${s.refs.approvalId.slice(0, 8)}`);
    if (s.meta) {
      for (const key of [
        'provider',
        'model',
        'runtime',
        'ttftMs',
        'stopReason',
        'systemHash',
        'toolsHash',
        'prefixHash',
        'step',
        'outcome',
        'fits',
        'verdict',
        'finalStage',
        'sessionState',
        'failureCategory',
        'budgetTokens',
        'estimatedTokens',
        'foldAdvanced',
        'windowAdvanced',
        'inTurnPruned',
      ]) {
        const val = s.meta[key];
        if (val !== undefined && val !== false) {
          details.push(`${key}=${typeof val === 'string' ? val : JSON.stringify(val)}`);
        }
      }
    }
    const tok = fmtTokens(s.usage);
    if (tok) details.push(tok);
    if (s.error) details.push(`err=${JSON.stringify(s.error)}`);
    if (s.payloadRef && !options.showPayload) details.push(`payload=${s.payloadRef}`);
    if (s.wireRef && !options.showWire) details.push(`wire=${s.wireRef}`);

    lines.push(
      `${prefix}${branch}${offset} [${s.kind}] ${s.name} (${fmtMs(s.durationMs)})${details.length > 0 ? `  ${details.join(' ')}` : ''}`,
    );

    const childPrefix = isRoot ? '' : `${prefix}${isLast ? '   ' : '│  '}`;
    if (options.showPayload && s.payloadRef) {
      const payload = loadSpanPayload(tracesDir, s.payloadRef);
      if (payload !== undefined) {
        const dumped = JSON.stringify(payload, null, 2);
        for (const pLine of dumped.split('\n')) {
          lines.push(`${childPrefix}   | ${pLine}`);
        }
      }
    }
    if (options.showWire && s.wireRef) {
      const frames = loadWireFrames(tracesDir, s.wireRef, 200);
      lines.push(`${childPrefix}   | wire (${frames.length} frames from ${s.wireRef}):`);
      for (const f of frames) {
        const coalesced = f.coalesced && f.coalesced > 1 ? ` x${f.coalesced}` : '';
        const preview =
          typeof f.data === 'string'
            ? f.data.slice(0, 160).replace(/\n/g, '\\n')
            : JSON.stringify(f.data).slice(0, 160);
        lines.push(
          `${childPrefix}   |   ${fmtTime(f.ts)} ${f.dir.padEnd(6)} ${f.type ?? ''}${coalesced} ${preview}`,
        );
      }
    }

    for (let i = 0; i < node.children.length; i++) {
      renderNode(node.children[i]!, childPrefix, i === node.children.length - 1, false);
    }
  };

  for (let i = 0; i < roots.length; i++) {
    renderNode(roots[i]!, '', i === roots.length - 1, true);
  }
  return lines.join('\n');
}

export function formatCacheReport(rows: readonly CacheAnalysisRow[]): string {
  if (rows.length === 0) return '(no assistant.llm spans found)';
  const lines = [
    'TIME            SCOPE     MODEL                     HIT%    IN      C.READ  C.WRITE OUT    TTFT    CHANGED',
  ];
  for (const r of rows) {
    const hit =
      r.cacheHitRatio === undefined ? '  -  ' : `${Math.round(r.cacheHitRatio * 100)}%`.padStart(4);
    const ttft = r.ttftMs === undefined ? '-' : fmtMs(r.ttftMs);
    const model = (r.model ?? '-').slice(0, 24).padEnd(24);
    const changed = r.changed.length > 0 ? r.changed.join(',') : '=';
    lines.push(
      `${fmtTime(r.at)}  ${r.scope.padEnd(8)}  ${model}  ${hit}  ${String(r.input).padStart(6)}  ${String(r.cacheRead).padStart(6)}  ${String(r.cacheWrite).padStart(7)} ${String(r.output).padStart(6)}  ${ttft.padStart(6)}  ${changed}`,
    );
  }
  return lines.join('\n');
}
