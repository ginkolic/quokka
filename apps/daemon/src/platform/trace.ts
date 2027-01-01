// Local interaction trace recorder (ARCHITECTURE 11): writes redacted, tiered JSONL traces under
// `<stateDir>/logs/traces/` (excluded from backups, never stored in SQLite) to correlate Router
// turns, context assembly & Prompt Cache hashes, Approval/Closure/Dreaming/Epoch model calls,
// external Worker CLI lifecycles, loopback `/mcp` calls, and optional raw CLI wire frames.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { redact } from '../shared/redact.ts';

export type TraceLevel = 'off' | 'meta' | 'payload' | 'wire';

const LEVEL_RANK: Record<TraceLevel, number> = {
  off: 0,
  meta: 1,
  payload: 2,
  wire: 3,
};

export type TraceSpanKind =
  | 'assistant.turn'
  | 'assistant.context'
  | 'assistant.llm'
  | 'assistant.tool'
  | 'assistant.synthesize'
  | 'gate.decision'
  | 'judge.approval'
  | 'judge.closure'
  | 'memory.dream'
  | 'context.epoch'
  | 'task.lifecycle'
  | 'task.prepare'
  | 'task.handoff'
  | 'worker.turn'
  | 'mcp.gateway'
  | 'inbox.event';

export type TraceSpanStatus = 'ok' | 'error' | 'aborted' | 'denied' | 'timeout' | 'skipped';

export interface TraceRefs {
  messageId?: number;
  taskId?: string;
  turnNum?: number;
  assignmentIdx?: number;
  approvalId?: string;
  routineId?: string;
  runId?: string | number;
}

export interface TraceUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  calls?: number;
}

export interface TraceSpan {
  v: 1;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  kind: TraceSpanKind;
  name: string;
  startAt: number;
  durationMs: number;
  status: TraceSpanStatus;
  refs?: TraceRefs;
  usage?: TraceUsage;
  meta?: Record<string, unknown>;
  payloadRef?: string;
  wireRef?: string;
  error?: string;
}

export interface TraceConfig {
  level: TraceLevel;
  spansKeepDays: number;
  payloadsKeepDays: number;
  maxBytes: number;
}

export interface TraceContext {
  traceId: string;
  spanId?: string;
  refs?: TraceRefs;
}

export interface SpanInit {
  kind: TraceSpanKind;
  name: string;
  traceId?: string;
  parentSpanId?: string;
  refs?: TraceRefs;
  meta?: Record<string, unknown>;
  startAt?: number;
}

export interface SpanEndOptions {
  status?: TraceSpanStatus;
  refs?: TraceRefs;
  usage?: TraceUsage;
  meta?: Record<string, unknown>;
  payload?: unknown;
  wireRef?: string;
  error?: unknown;
  endAt?: number;
}

export interface WireFrame {
  ts: number;
  dir: 'in' | 'out' | 'stderr';
  type?: string;
  data: unknown;
  /** Number of consecutive streaming delta frames coalesced into this record. */
  coalesced?: number;
}

export interface WireLogger {
  /** Relative path under `<stateDir>/logs/traces/` (stored in `span.wireRef`). */
  readonly relPath: string;
  /** Record one protocol frame (automatically coalesces adjacent `deltaKey` frames). */
  record(frame: {
    dir: 'in' | 'out' | 'stderr';
    type?: string;
    data: unknown;
    deltaKey?: string;
    deltaText?: string;
    ts?: number;
  }): void;
  /** Flush any buffered coalesced streaming delta frame. */
  flush(): void;
  /** Flush and close this wire log. */
  close(): void;
}

export interface LlmPrefixHashes {
  systemHash: string;
  toolsHash: string;
  epochHash?: string;
  prefixHash: string;
  messageCount: number;
}

export const DEFAULT_SPANS_KEEP_DAYS = 7;
export const DEFAULT_PAYLOADS_KEEP_DAYS = 3;
export const DEFAULT_TRACE_MAX_BYTES = 200 * 1024 * 1024;
const MAX_TASK_TRACE_MAP = 2_000;
const MAX_META_STRING = 1_200;
const MAX_PAYLOAD_STRING = 64_000;
const MAX_PAYLOAD_BYTES = 512 * 1024;
const MAX_WIRE_LINE_BYTES = 64 * 1024;
const MAX_WIRE_FILE_BYTES = 8 * 1024 * 1024;
const MAX_SANITIZE_DEPTH = 12;
const DAY_MS = 24 * 60 * 60_000;

const SENSITIVE_KEY_RE =
  /^(?:api[_-]?key|authorization|bearer|cookie|set-cookie|password|passwd|secret|client[_-]?secret|app[_-]?secret|access[_-]?token|refresh[_-]?token|id[_-]?token|token|private[_-]?key|quokka[_-]?session)$/i;

export function parseTraceLevel(raw: string | undefined): TraceLevel | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === 'off' ||
    normalized === 'meta' ||
    normalized === 'payload' ||
    normalized === 'wire'
  ) {
    return normalized;
  }
  return undefined;
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const n = Number.parseInt(trimmed, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote === '"' && escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (quote === undefined) quote = ch;
      else if (quote === ch) quote = undefined;
      continue;
    }
    if (ch === '#' && quote === undefined) return line.slice(0, i);
  }
  return line;
}

function unquoteTomlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parse the optional `[trace]` section from `<stateDir>/config.toml`.
 * Supports `level`, `spans_keep_days` (or `retention_days`), `payloads_keep_days`, and `max_mb`.
 */
export function readTraceConfigFromToml(toml: string): Partial<TraceConfig> {
  const out: Partial<TraceConfig> = {};
  let inTrace = false;
  for (const rawLine of toml.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const section = /^\[([^\]]+)\]$/.exec(line);
    if (section) {
      inTrace = section[1]!.trim().toLowerCase() === 'trace';
      continue;
    }
    if (!inTrace) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const val = unquoteTomlScalar(line.slice(eq + 1));
    if (key === 'level') {
      const parsed = parseTraceLevel(val);
      if (parsed) out.level = parsed;
    } else if (key === 'spans_keep_days' || key === 'retention_days') {
      const n = parsePositiveInt(val);
      if (n !== undefined) out.spansKeepDays = n;
    } else if (key === 'payloads_keep_days') {
      const n = parsePositiveInt(val);
      if (n !== undefined) out.payloadsKeepDays = n;
    } else if (key === 'max_mb') {
      const n = parsePositiveInt(val);
      if (n !== undefined) out.maxBytes = n * 1024 * 1024;
    }
  }
  return out;
}

/**
 * Load effective trace configuration:
 * `QUOKKA_TRACE*` environment variables > `<stateDir>/config.toml` `[trace]` > defaults (`meta`).
 */
export function loadTraceConfig(
  configPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): TraceConfig {
  let fileCfg: Partial<TraceConfig> = {};
  if (configPath && existsSync(configPath)) {
    try {
      fileCfg = readTraceConfigFromToml(readFileSync(configPath, 'utf8'));
    } catch {
      // Unreadable config.toml must never prevent daemon startup.
    }
  }
  const envLevel = parseTraceLevel(env['QUOKKA_TRACE']);
  const envDays = parsePositiveInt(env['QUOKKA_TRACE_DAYS']);
  const envPayloadDays = parsePositiveInt(env['QUOKKA_TRACE_PAYLOAD_DAYS']);
  const envMaxMb = parsePositiveInt(env['QUOKKA_TRACE_MAX_MB']);

  return {
    level: envLevel ?? fileCfg.level ?? 'meta',
    spansKeepDays: envDays ?? fileCfg.spansKeepDays ?? DEFAULT_SPANS_KEEP_DAYS,
    payloadsKeepDays: envPayloadDays ?? fileCfg.payloadsKeepDays ?? DEFAULT_PAYLOADS_KEEP_DAYS,
    maxBytes:
      envMaxMb !== undefined
        ? envMaxMb * 1024 * 1024
        : (fileCfg.maxBytes ?? DEFAULT_TRACE_MAX_BYTES),
  };
}

/** Deterministic 12-hex-char SHA-256 fingerprint for Prompt Cache prefix attribution. */
export function shortHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
}

/** Stable JSON fingerprint (sorted object keys) for tool lists and message prefixes. */
export function hashJson(value: unknown): string {
  return shortHash(stableStringify(value));
}

function stableStringify(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value !== 'object') return JSON.stringify(String(value));
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => stableStringify(item, seen)).join(',')}]`;
    }
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    return `{${keys
      .filter((k) => rec[k] !== undefined && typeof rec[k] !== 'function')
      .map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k], seen)}`)
      .join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * Compute lightweight component hashes of one LLM request so `quokka trace cache` can pinpoint
 * whether a Prompt Cache miss was caused by systemPrompt, active tools, epoch summary, or message
 * prefix folding/trimming — even at Level 1 (`meta`, without persisting full payloads).
 */
export function computeLlmPrefixHashes(
  systemPrompt: string,
  tools: readonly unknown[],
  messages: readonly unknown[],
): LlmPrefixHashes {
  const systemHash = shortHash(systemPrompt);
  const toolShapes = tools.map((tool) => {
    if (!tool || typeof tool !== 'object') return tool;
    const rec = tool as Record<string, unknown>;
    return {
      name: rec['name'],
      description: rec['description'],
      parameters: rec['parameters'] ?? rec['inputSchema'],
    };
  });
  const toolsHash = hashJson(toolShapes);

  const first = messages[0] as { role?: unknown; content?: unknown } | undefined;
  let epochHash: string | undefined;
  if (
    first &&
    first.role === 'user' &&
    typeof first.content === 'string' &&
    first.content.includes('[Earlier conversation summaries')
  ) {
    epochHash = shortHash(first.content);
  }

  // Hash everything preceding the final message so growing turns can be compared against the prior
  // turn's full prefix, while still exposing when earlier messages mutated (folding/window trim).
  const prefixMessages = messages.length > 1 ? messages.slice(0, -1) : [];
  const prefixHash = hashJson({
    systemHash,
    toolsHash,
    prefix: prefixMessages.map(stripVolatileMessageFields),
  });

  return {
    systemHash,
    toolsHash,
    ...(epochHash ? { epochHash } : {}),
    prefixHash,
    messageCount: messages.length,
  };
}

function stripVolatileMessageFields(msg: unknown): unknown {
  if (!msg || typeof msg !== 'object') return msg;
  const rec = msg as Record<string, unknown>;
  const content = rec['content'];
  if (Array.isArray(content)) {
    return {
      role: rec['role'],
      content: content.map((block) => {
        if (!block || typeof block !== 'object') return block;
        const b = block as Record<string, unknown>;
        if (b['type'] === 'image' && typeof b['data'] === 'string') {
          return {
            type: 'image',
            mimeType: b['mimeType'],
            dataHash: shortHash(b['data']),
          };
        }
        return b;
      }),
    };
  }
  return { role: rec['role'], content };
}

function clampAndRedactString(text: string, maxChars: number): string {
  const cleaned = redact(text);
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars)}\n…[truncated ${cleaned.length - maxChars} chars]`;
}

/**
 * Recursively redact secrets, strip raw base64 image pixels, guard against cycles, and bound
 * string lengths before writing any trace metadata, payload, or wire frame to disk.
 */
export function sanitizeTraceValue(
  value: unknown,
  options: { maxString?: number; maxDepth?: number } = {},
  depth = 0,
  seen = new WeakSet<object>(),
): unknown {
  const maxString = options.maxString ?? MAX_PAYLOAD_STRING;
  const maxDepth = options.maxDepth ?? MAX_SANITIZE_DEPTH;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return clampAndRedactString(value, maxString);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof Error) {
    return {
      name: value.name,
      message: clampAndRedactString(value.message, maxString),
    };
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return `[binary: ${value.byteLength} bytes]`;
  }
  if (typeof value !== 'object') return String(value);
  if (depth >= maxDepth) return '[max-depth]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeTraceValue(item, options, depth + 1, seen));
    }
    const rec = value as Record<string, unknown>;
    // Replace inline base64 image payloads (pi-ai ImageContent or Anthropic/ACP image blocks).
    if (rec['type'] === 'image' && typeof rec['data'] === 'string' && rec['data'].length > 64) {
      const mime = typeof rec['mimeType'] === 'string' ? rec['mimeType'] : 'image/*';
      return {
        ...rec,
        data: `[image: ${mime}, ${rec['data'].length} base64 chars]`,
      };
    }
    const out: Record<string, unknown> = {};
    for (const [key, rawVal] of Object.entries(rec)) {
      if (rawVal === undefined || typeof rawVal === 'function') continue;
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = '[REDACTED]';
      } else if (
        key === 'data' &&
        typeof rawVal === 'string' &&
        rawVal.length > 256 &&
        typeof rec['mimeType'] === 'string' &&
        String(rec['mimeType']).startsWith('image/')
      ) {
        out[key] = `[image: ${rec['mimeType']}, ${rawVal.length} base64 chars]`;
      } else {
        out[key] = sanitizeTraceValue(rawVal, options, depth + 1, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function localDateStamp(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function mergeRefs(a?: TraceRefs, b?: TraceRefs): TraceRefs | undefined {
  if (!a && !b) return undefined;
  const merged: TraceRefs = { ...(a ?? {}), ...(b ?? {}) };
  for (const key of Object.keys(merged) as (keyof TraceRefs)[]) {
    if (merged[key] === undefined) delete merged[key];
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function cleanSafeSlug(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  return cleaned || fallback;
}

function formatErrorText(err: unknown): string {
  if (err === undefined || err === null) return '';
  if (err instanceof Error) return clampAndRedactString(err.message || err.name, MAX_META_STRING);
  return clampAndRedactString(String(err), MAX_META_STRING);
}

export class ActiveSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | undefined;
  readonly kind: TraceSpanKind;
  readonly name: string;
  readonly startAt: number;
  private refs: TraceRefs | undefined;
  private meta: Record<string, unknown> | undefined;
  private usage: TraceUsage | undefined;
  private wireRef: string | undefined;
  private ended = false;
  private readonly recorder: TraceRecorder;

  constructor(recorder: TraceRecorder, init: SpanInit, ctx?: TraceContext) {
    this.recorder = recorder;
    this.traceId = init.traceId ?? ctx?.traceId ?? recorder.newTraceId();
    this.spanId = recorder.newSpanId();
    this.parentSpanId =
      init.parentSpanId ?? (ctx && ctx.traceId === this.traceId ? ctx.spanId : undefined);
    this.kind = init.kind;
    this.name = init.name;
    this.startAt = init.startAt ?? Date.now();
    this.refs = mergeRefs(ctx?.refs, init.refs);
    this.meta = init.meta ? { ...init.meta } : undefined;
  }

  /** Run `fn` with this span active in AsyncLocalStorage so nested calls attach as children. */
  run<T>(fn: () => T): T {
    return this.recorder.runInContext(
      {
        traceId: this.traceId,
        spanId: this.spanId,
        ...(this.refs ? { refs: this.refs } : {}),
      },
      fn,
    );
  }

  addRefs(extra: TraceRefs): void {
    this.refs = mergeRefs(this.refs, extra);
  }

  setMeta(extra: Record<string, unknown>): void {
    this.meta = { ...(this.meta ?? {}), ...extra };
  }

  setUsage(usage: TraceUsage): void {
    this.usage = usage;
  }

  setWireRef(relPath: string): void {
    this.wireRef = relPath;
  }

  /** Finalize and write this span (idempotent; subsequent calls are no-ops). */
  end(options: SpanEndOptions = {}): void {
    if (this.ended) return;
    this.ended = true;
    if (!this.recorder.enabled('meta')) return;
    const endAt = options.endAt ?? Date.now();
    const durationMs = Math.max(0, Math.round(endAt - this.startAt));
    const refs = mergeRefs(this.refs, options.refs);
    const meta =
      options.meta || this.meta
        ? (sanitizeTraceValue(
            { ...(this.meta ?? {}), ...(options.meta ?? {}) },
            { maxString: MAX_META_STRING },
          ) as Record<string, unknown>)
        : undefined;
    const usage = options.usage ?? this.usage;
    const wireRef = options.wireRef ?? this.wireRef;
    const errorText = options.error !== undefined ? formatErrorText(options.error) : undefined;
    const status: TraceSpanStatus = options.status ?? (errorText ? 'error' : 'ok');

    let payloadRef: string | undefined;
    if (options.payload !== undefined && this.recorder.enabled('payload')) {
      payloadRef = this.recorder.writePayload(this.spanId, options.payload);
    }

    const span: TraceSpan = {
      v: 1,
      traceId: this.traceId,
      spanId: this.spanId,
      ...(this.parentSpanId ? { parentSpanId: this.parentSpanId } : {}),
      kind: this.kind,
      name: this.name,
      startAt: this.startAt,
      durationMs,
      status,
      ...(refs ? { refs } : {}),
      ...(usage ? { usage } : {}),
      ...(meta && Object.keys(meta).length > 0 ? { meta } : {}),
      ...(payloadRef ? { payloadRef } : {}),
      ...(wireRef ? { wireRef } : {}),
      ...(errorText ? { error: errorText } : {}),
    };
    this.recorder.writeSpan(span);
  }
}

export interface TraceRecorderOptions {
  /** Root directory for trace files, typically `<stateDir>/logs/traces`. */
  tracesDir: string;
  config: TraceConfig;
  now?: () => number;
}

export class TraceRecorder {
  readonly tracesDir: string;
  readonly config: TraceConfig;
  private readonly nowFn: () => number;
  private readonly storage = new AsyncLocalStorage<TraceContext>();
  private readonly taskTraces = new Map<string, string>();
  private readonly openWires = new Set<WireLogger>();
  private ensuredRoot = false;
  private ensuredPayloads = false;
  private ensuredWire = false;

  constructor(options: TraceRecorderOptions) {
    this.tracesDir = resolve(options.tracesDir);
    this.config = options.config;
    this.nowFn = options.now ?? (() => Date.now());
  }

  /** Create a completely disabled no-op recorder (useful in isolated unit tests). */
  static disabled(): TraceRecorder {
    return new TraceRecorder({
      tracesDir: '',
      config: {
        level: 'off',
        spansKeepDays: DEFAULT_SPANS_KEEP_DAYS,
        payloadsKeepDays: DEFAULT_PAYLOADS_KEEP_DAYS,
        maxBytes: DEFAULT_TRACE_MAX_BYTES,
      },
    });
  }

  enabled(minLevel: Exclude<TraceLevel, 'off'> = 'meta'): boolean {
    return LEVEL_RANK[this.config.level] >= LEVEL_RANK[minLevel];
  }

  current(): TraceContext | undefined {
    return this.storage.getStore();
  }

  newTraceId(prefix = 'tr'): string {
    const ts = this.nowFn().toString(36);
    const rnd = randomBytes(5).toString('hex');
    return `${prefix}_${ts}_${rnd}`;
  }

  newSpanId(): string {
    return `sp_${randomBytes(6).toString('hex')}`;
  }

  runInContext<T>(ctx: TraceContext, fn: () => T): T {
    return this.storage.run(ctx, fn);
  }

  /** Associate a task id with the originating trace id so async worker/inbox stages stay linked. */
  bindTaskTrace(taskId: string, traceId?: string): string {
    const id = traceId ?? this.current()?.traceId ?? `task:${taskId}`;
    this.taskTraces.delete(taskId);
    this.taskTraces.set(taskId, id);
    while (this.taskTraces.size > MAX_TASK_TRACE_MAP) {
      const oldest = this.taskTraces.keys().next().value;
      if (oldest === undefined) break;
      this.taskTraces.delete(oldest);
    }
    return id;
  }

  taskTraceId(taskId: string): string {
    return this.taskTraces.get(taskId) ?? `task:${taskId}`;
  }

  startSpan(init: SpanInit): ActiveSpan {
    return new ActiveSpan(this, { ...init, startAt: init.startAt ?? this.nowFn() }, this.current());
  }

  async withSpan<T>(init: SpanInit, fn: (span: ActiveSpan) => Promise<T> | T): Promise<T> {
    const span = this.startSpan(init);
    return span.run(async () => {
      try {
        const result = await fn(span);
        span.end();
        return result;
      } catch (err) {
        const aborted =
          err instanceof Error && (err.name === 'AbortError' || /abort/i.test(err.message));
        span.end({ status: aborted ? 'aborted' : 'error', error: err });
        throw err;
      }
    });
  }

  recordInstant(
    init: SpanInit & {
      durationMs?: number;
      status?: TraceSpanStatus;
      usage?: TraceUsage;
      payload?: unknown;
      wireRef?: string;
      error?: unknown;
    },
  ): void {
    if (!this.enabled('meta')) return;
    const startAt = init.startAt ?? this.nowFn();
    const span = this.startSpan({ ...init, startAt });
    span.end({
      endAt: startAt + Math.max(0, init.durationMs ?? 0),
      ...(init.status ? { status: init.status } : {}),
      ...(init.usage ? { usage: init.usage } : {}),
      ...(init.payload !== undefined ? { payload: init.payload } : {}),
      ...(init.wireRef ? { wireRef: init.wireRef } : {}),
      ...(init.error !== undefined ? { error: init.error } : {}),
    });
  }

  /** Open a per-turn Level 3 wire logger; returns undefined unless trace level is `wire`. */
  openWireLog(taskId: string, turnNum: number, runtime: string): WireLogger | undefined {
    if (!this.enabled('wire') || !this.tracesDir) return undefined;
    try {
      this.ensureWireDir();
      const safeTask = cleanSafeSlug(taskId, 'task');
      const safeRt = cleanSafeSlug(runtime, 'worker');
      const fileName = `${safeTask}-t${turnNum}-${safeRt}-${this.nowFn().toString(36)}.jsonl`;
      const relPath = `wire/${fileName}`;
      const absPath = join(this.tracesDir, 'wire', fileName);
      let writtenBytes = 0;
      let truncatedNoticeWritten = false;
      let closed = false;
      let pending:
        | {
            ts: number;
            dir: 'in' | 'out' | 'stderr';
            type?: string;
            deltaKey: string;
            text: string;
            count: number;
          }
        | undefined;

      const writeLine = (frame: WireFrame) => {
        if (writtenBytes >= MAX_WIRE_FILE_BYTES) {
          if (!truncatedNoticeWritten) {
            truncatedNoticeWritten = true;
            const note = `${JSON.stringify({
              ts: this.nowFn(),
              dir: 'stderr',
              type: 'wire.truncated',
              data: `wire log reached ${MAX_WIRE_FILE_BYTES} bytes cap`,
            })}\n`;
            appendFileSync(absPath, note, { mode: 0o600 });
          }
          return;
        }
        let line = `${JSON.stringify(frame)}\n`;
        if (Buffer.byteLength(line, 'utf8') > MAX_WIRE_LINE_BYTES) {
          line = `${JSON.stringify({
            ts: frame.ts,
            dir: frame.dir,
            ...(frame.type ? { type: frame.type } : {}),
            ...(frame.coalesced !== undefined ? { coalesced: frame.coalesced } : {}),
            data: clampAndRedactString(
              typeof frame.data === 'string' ? frame.data : JSON.stringify(frame.data),
              8_000,
            ),
            truncated: true,
          })}\n`;
        }
        appendFileSync(absPath, line, { mode: 0o600 });
        writtenBytes += Buffer.byteLength(line, 'utf8');
      };

      const flush = () => {
        if (!pending) return;
        const cur = pending;
        pending = undefined;
        try {
          writeLine({
            ts: cur.ts,
            dir: cur.dir,
            ...(cur.type ? { type: cur.type } : {}),
            data: clampAndRedactString(cur.text, MAX_PAYLOAD_STRING),
            coalesced: cur.count,
          });
        } catch {
          // Never interrupt worker execution on trace write failure.
        }
      };

      const logger: WireLogger = {
        relPath,
        record: (frame) => {
          if (closed) return;
          const ts = frame.ts ?? this.nowFn();
          try {
            if (frame.deltaKey !== undefined && typeof frame.deltaText === 'string') {
              if (
                pending &&
                pending.dir === frame.dir &&
                pending.deltaKey === frame.deltaKey &&
                pending.text.length + frame.deltaText.length <= 16_000
              ) {
                pending.text += frame.deltaText;
                pending.count += 1;
                return;
              }
              flush();
              pending = {
                ts,
                dir: frame.dir,
                ...(frame.type ? { type: frame.type } : {}),
                deltaKey: frame.deltaKey,
                text: frame.deltaText,
                count: 1,
              };
              return;
            }
            flush();
            writeLine({
              ts,
              dir: frame.dir,
              ...(frame.type ? { type: frame.type } : {}),
              data: sanitizeTraceValue(frame.data, { maxString: 16_000 }),
            });
          } catch {
            // Best-effort tracing only.
          }
        },
        flush,
        close: () => {
          if (closed) return;
          flush();
          closed = true;
          this.openWires.delete(logger);
        },
      };
      this.openWires.add(logger);
      return logger;
    } catch {
      return undefined;
    }
  }

  /** Prune expired and oversized trace files according to `this.config`. */
  prune(now = this.nowFn()): { removedFiles: number; removedBytes: number } {
    if (!this.tracesDir) return { removedFiles: 0, removedBytes: 0 };
    return pruneTraces(this.tracesDir, {
      spansKeepDays: this.config.spansKeepDays,
      payloadsKeepDays: this.config.payloadsKeepDays,
      maxBytes: this.config.maxBytes,
      now,
    });
  }

  close(): void {
    for (const wire of [...this.openWires]) {
      wire.close();
    }
    this.openWires.clear();
  }

  /** @internal */
  writeSpan(span: TraceSpan): void {
    if (!this.tracesDir) return;
    try {
      this.ensureRootDir();
      const file = join(this.tracesDir, `spans-${localDateStamp(span.startAt)}.jsonl`);
      appendFileSync(file, `${JSON.stringify(span)}\n`, { mode: 0o600 });
    } catch {
      // Never propagate tracing I/O errors to production callers.
    }
  }

  /** @internal */
  writePayload(spanId: string, payload: unknown): string | undefined {
    if (!this.tracesDir) return undefined;
    try {
      this.ensurePayloadsDir();
      const safeId = cleanSafeSlug(spanId, 'span');
      const relPath = `payloads/${safeId}.json`;
      const absPath = join(this.tracesDir, 'payloads', `${safeId}.json`);
      const sanitized = sanitizeTraceValue(payload, { maxString: MAX_PAYLOAD_STRING });
      let json = JSON.stringify(sanitized, null, 2);
      if (Buffer.byteLength(json, 'utf8') > MAX_PAYLOAD_BYTES) {
        json = JSON.stringify(
          {
            truncated: true,
            originalBytes: Buffer.byteLength(json, 'utf8'),
            preview: json.slice(0, MAX_PAYLOAD_BYTES - 512),
          },
          null,
          2,
        );
      }
      writeFileSync(absPath, `${json}\n`, { mode: 0o600 });
      return relPath;
    } catch {
      return undefined;
    }
  }

  private ensureRootDir(): void {
    if (this.ensuredRoot) return;
    mkdirSync(this.tracesDir, { recursive: true, mode: 0o700 });
    this.ensuredRoot = true;
  }

  private ensurePayloadsDir(): void {
    if (this.ensuredPayloads) return;
    mkdirSync(join(this.tracesDir, 'payloads'), { recursive: true, mode: 0o700 });
    this.ensuredRoot = true;
    this.ensuredPayloads = true;
  }

  private ensureWireDir(): void {
    if (this.ensuredWire) return;
    mkdirSync(join(this.tracesDir, 'wire'), { recursive: true, mode: 0o700 });
    this.ensuredRoot = true;
    this.ensuredWire = true;
  }
}

interface DiskEntry {
  path: string;
  kind: 'span' | 'payload' | 'wire';
  size: number;
  mtimeMs: number;
  isTodaySpan: boolean;
}

/**
 * Remove expired span/payload/wire files and enforce the total disk size cap on `<stateDir>/logs/traces`.
 */
export function pruneTraces(
  tracesDir: string,
  options: {
    spansKeepDays?: number;
    payloadsKeepDays?: number;
    maxBytes?: number;
    now?: number;
  } = {},
): { removedFiles: number; removedBytes: number } {
  const root = resolve(tracesDir);
  if (!existsSync(root)) return { removedFiles: 0, removedBytes: 0 };
  const now = options.now ?? Date.now();
  const spansCutoff = now - Math.max(1, options.spansKeepDays ?? DEFAULT_SPANS_KEEP_DAYS) * DAY_MS;
  const payloadsCutoff =
    now - Math.max(1, options.payloadsKeepDays ?? DEFAULT_PAYLOADS_KEEP_DAYS) * DAY_MS;
  const maxBytes = Math.max(1024 * 1024, options.maxBytes ?? DEFAULT_TRACE_MAX_BYTES);
  const todayFile = `spans-${localDateStamp(now)}.jsonl`;

  let removedFiles = 0;
  let removedBytes = 0;
  const kept: DiskEntry[] = [];

  const unlinkSafe = (filePath: string, size: number) => {
    const abs = resolve(filePath);
    if (!abs.startsWith(root + sep)) return;
    try {
      rmSync(abs, { force: true });
      removedFiles += 1;
      removedBytes += size;
    } catch {
      // Ignore concurrent removal.
    }
  };

  const scanDir = (dir: string, kind: DiskEntry['kind'], cutoff: number) => {
    if (!existsSync(dir)) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (kind === 'span' && !/^spans-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue;
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      const isTodaySpan = kind === 'span' && name === todayFile;
      let effectiveMs = st.mtimeMs;
      if (kind === 'span') {
        const match = /^spans-(\d{4})-(\d{2})-(\d{2})\.jsonl$/.exec(name);
        if (match) {
          const parsed = new Date(
            Number(match[1]),
            Number(match[2]) - 1,
            Number(match[3]),
            23,
            59,
            59,
            999,
          ).getTime();
          if (Number.isFinite(parsed)) effectiveMs = Math.min(effectiveMs, parsed);
        }
      }
      if (!isTodaySpan && effectiveMs < cutoff) {
        unlinkSafe(full, st.size);
      } else {
        kept.push({ path: full, kind, size: st.size, mtimeMs: st.mtimeMs, isTodaySpan });
      }
    }
  };

  scanDir(root, 'span', spansCutoff);
  scanDir(join(root, 'payloads'), 'payload', payloadsCutoff);
  scanDir(join(root, 'wire'), 'wire', payloadsCutoff);

  let totalBytes = kept.reduce((sum, item) => sum + item.size, 0);
  if (totalBytes > maxBytes) {
    // Evict wire -> payload -> older spans oldest-first; keep today's active span file last.
    const priority = (item: DiskEntry): number => {
      if (item.isTodaySpan) return 3;
      if (item.kind === 'wire') return 0;
      if (item.kind === 'payload') return 1;
      return 2;
    };
    kept.sort((a, b) => priority(a) - priority(b) || a.mtimeMs - b.mtimeMs);
    for (const item of kept) {
      if (totalBytes <= maxBytes) break;
      if (item.isTodaySpan) continue;
      unlinkSafe(item.path, item.size);
      totalBytes -= item.size;
    }
  }

  return { removedFiles, removedBytes };
}
