// External OpenAI Codex CLI worker (PRODUCT 4, 5): spawns the user's installed `codex app-server
// --stdio`, preserving the user's own `~/.codex` / `$CODEX_HOME` login and config. Keeps
// `approvalsReviewer: 'user'` and `sandbox: 'workspace-write'` (offline `networkAccess: false`).
// In watched `auto`/`full` turns with no active AskRule for Codex commands/edits, uses
// `approvalPolicy: 'on-request'` so workspace-sandboxed work runs autonomously while escalations
// (network, outside-workspace writes, extra permissions) route to Quokka's ApprovalGate; in `ask`,
// unwatched turns, or when an AskRule is active, pins `approvalPolicy: 'untrusted'`. Always answers
// once (`accept` / `decline`) so Quokka remains the single source of truth for grants and audit.
// Multi-turn follow-ups resume Codex's thread via `thread/resume`.
import { existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type {
  ApprovalReasonCode,
  TaskStepCategory,
  WorkerApprovalModeChoice,
  WorkerModelCatalog,
  WorkerModelChoice,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { isReadOnlyGhApiCommand } from '../approvals/command-classify.ts';
import { reasonShortText } from '../approvals/reason.ts';
import type { WorkerMcpGatewayInfo } from '../mcp/gateway.ts';
import { killTree } from '../platform/process.ts';
import { redact } from '../shared/redact.ts';
import {
  diffNormalizedTokens,
  normalizeCodexUsage,
  type NormalizedTokens,
} from '../usage/store.ts';
import { findCommand, probeCliVersion, runCliUpdate, spawnCli } from './cli.ts';
import { inside, isProtectedPath, localPath } from './permissions.ts';
import {
  extractObservedSourcesFromTool,
  observeUrl,
  type ObservedSource,
  type RawPlanEntry,
} from './research.ts';
import { classifyWorkerFailure, formatWorkerDiagnostic } from './worker-diagnostics.ts';
import {
  SessionResumeError,
  type Allowed,
  type TurnResult,
  type WorkerAction,
  type WorkerRuntime,
  type WorkerTurn,
  type WorkerUpdateRun,
} from './worker.ts';

const CANCEL_GRACE_MS = 5000;
const RPC_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 10_000;
const PREVIEW_MAX = 20_000;
const STEP_DETAIL_MAX = 4000;
const TITLE_MAX = 80;

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n…` : text);

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function shortLine(text: string): string {
  const first = text.split('\n')[0] ?? text;
  return first.length > TITLE_MAX ? `${first.slice(0, TITLE_MAX)}…` : first;
}

function displayPath(
  workspace: string,
  rawPath: string,
): { abs: string; inside: boolean; shown: string } {
  const abs = localPath(
    rawPath.startsWith('file://') || /^[/\\]|^[A-Za-z]:/.test(rawPath)
      ? rawPath
      : resolve(workspace, rawPath),
  );
  const within = inside(workspace, abs);
  const shown = within ? relative(resolve(workspace), abs).replaceAll('\\', '/') || '.' : abs;
  return { abs, inside: within, shown };
}

export interface CodexCliConfig {
  /** Runtime name shown in tasks, cards and Settings; `'codex'` by default. */
  name?: string;
  /** CLI executable to launch; `'codex'` by default. */
  command?: string;
  /** Extra arguments prepended before `app-server --stdio` (e.g. a test script path for Node). */
  args?: string[];
  /** Override environment for tests; inherits process.env by default. */
  env?: NodeJS.ProcessEnv;
  /** Override availability check for tests. */
  available?: () => boolean;
}

interface CodexFileChangeEntry {
  path: string;
  kind?: unknown;
  diff?: string;
}

interface JsonRpcMessage {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

interface JsonRpcSession {
  request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>;
  notify(method: string, params?: Record<string, unknown>): void;
  respond(id: string | number, result: Record<string, unknown>): void;
  respondError(id: string | number, code: number, message: string): void;
  close(): Promise<void>;
  endNow(): void;
}

function openCodexSession(
  config: CodexCliConfig,
  options: {
    cwd: string;
    mcpGateway?: WorkerMcpGatewayInfo;
    trackPid?: WorkerTurn['trackPid'];
    onWireFrame?: WorkerTurn['onWireFrame'];
    onDiagnostics?: WorkerTurn['onDiagnostics'];
    onNotification?: (method: string, params: Record<string, unknown>) => void;
    onRequest?: (id: string | number, method: string, params: Record<string, unknown>) => void;
    onExit?: (code: number | null, stderr: string) => void;
    onError?: (err: Error) => void;
  },
): JsonRpcSession {
  const command = config.command ?? 'codex';
  const mcpFlags = options.mcpGateway
    ? [
        '-c',
        `mcp_servers.${options.mcpGateway.name}.url=${JSON.stringify(options.mcpGateway.url)}`,
        '-c',
        `mcp_servers.${options.mcpGateway.name}.bearer_token_env_var="QUOKKA_MCP_TOKEN"`,
      ]
    : [];
  const cliArgs = [...(config.args ?? []), ...mcpFlags, 'app-server', '--stdio'];
  const env = options.mcpGateway
    ? { ...(config.env ?? process.env), QUOKKA_MCP_TOKEN: options.mcpGateway.token }
    : config.env;
  const child = spawnCli(command, cliArgs, {
    cwd: options.cwd,
    ...(env ? { env } : {}),
  });
  const untrackPid = child.pid !== undefined ? options.trackPid?.(child.pid, command) : undefined;

  const endNow = () => {
    if (child.pid === undefined) return;
    if (process.platform === 'win32' && (child.exitCode !== null || child.signalCode !== null))
      return;
    killTree(child.pid);
  };

  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    stderr = (stderr + text).slice(-8000);
    if (text) {
      options.onWireFrame?.({
        dir: 'stderr',
        type: 'stderr',
        data: text,
        deltaKey: 'stderr',
        deltaText: text,
      });
    }
  });

  let reqSeq = 0;
  const pending = new Map<
    number,
    { resolve: (res: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();

  const writeRecord = (record: Record<string, unknown>) => {
    if (child.stdin.destroyed || !child.stdin.writable) return;
    if (options.onWireFrame) {
      const method = typeof record['method'] === 'string' ? record['method'] : 'response';
      options.onWireFrame({ dir: 'out', type: method, data: record });
    }
    try {
      child.stdin.write(`${JSON.stringify(record)}\n`);
    } catch {
      // Child closed stdin concurrently; exit handler will settle.
    }
  };

  const failPending = (err: Error) => {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };

  child.once('error', (err) => {
    untrackPid?.();
    const wrapped = new Error(t('worker.notStarted', { command, detail: err.message }));
    failPending(wrapped);
    options.onError?.(wrapped);
  });

  child.once('exit', (code) => {
    untrackPid?.();
    const diag = classifyWorkerFailure(stderr);
    if (diag.detail || diag.category !== 'unknown') {
      options.onDiagnostics?.({
        ...(diag.category !== 'unknown' ? { failureCategory: diag.category } : {}),
        ...(diag.detail ? { stderrTail: diag.detail } : {}),
      });
    }
    const detail = formatWorkerDiagnostic(diag.category, diag.detail);
    failPending(new Error(t('worker.exited', { code: String(code), detail })));
    options.onExit?.(code, stderr);
  });

  const handleMessage = (msg: JsonRpcMessage) => {
    if (options.onWireFrame) {
      const method = typeof msg.method === 'string' ? msg.method : 'response';
      const params = msg.params;
      const deltaText =
        params && typeof params['delta'] === 'string' ? (params['delta'] as string) : undefined;
      if (deltaText !== undefined && method.toLowerCase().includes('delta')) {
        const itemKey = String(params?.['itemId'] ?? params?.['threadId'] ?? '');
        options.onWireFrame({
          dir: 'in',
          type: method,
          data: msg,
          deltaKey: `${method}:${itemKey}`,
          deltaText,
        });
      } else {
        options.onWireFrame({ dir: 'in', type: method, data: msg });
      }
    }
    // Response to one of our outgoing requests.
    if (msg.method === undefined && msg.id !== undefined) {
      const id = typeof msg.id === 'number' ? msg.id : Number(msg.id);
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      if (msg.error) {
        entry.reject(
          new Error(
            redact(msg.error.message ?? `codex RPC error (${String(msg.error.code ?? '')})`),
          ),
        );
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }
    // Incoming server request (expects a response).
    if (msg.method !== undefined && msg.id !== undefined) {
      options.onRequest?.(msg.id, msg.method, msg.params ?? {});
      return;
    }
    // Incoming server notification.
    if (msg.method !== undefined) {
      options.onNotification?.(msg.method, msg.params ?? {});
    }
  };

  const decoder = new StringDecoder('utf8');
  let buffer = '';
  const flushLine = (raw: string) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line.trim()) return;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === 'object') {
        handleMessage(parsed as JsonRpcMessage);
      }
    } catch {
      // Ignore stray non-JSON noise on stdout.
    }
  };
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += decoder.write(chunk);
    for (;;) {
      const idx = buffer.indexOf('\n');
      if (idx < 0) break;
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      flushLine(line);
    }
  });
  child.stdout.on('end', () => {
    const tail = buffer + decoder.end();
    if (tail) flushLine(tail);
  });

  const request = (
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = RPC_TIMEOUT_MS,
  ) => {
    const id = ++reqSeq;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`codex RPC ${method} timed out`));
      }, timeoutMs);
      timer.unref();
      pending.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      writeRecord({ jsonrpc: '2.0', id, method, params });
    });
  };

  const notify = (method: string, params: Record<string, unknown> = {}) => {
    writeRecord({ jsonrpc: '2.0', method, params });
  };

  const respond = (id: string | number, result: Record<string, unknown>) => {
    writeRecord({ jsonrpc: '2.0', id, result });
  };

  const respondError = (id: string | number, code: number, message: string) => {
    writeRecord({ jsonrpc: '2.0', id, error: { code, message } });
  };

  const close = async () => {
    if (!child.stdin.destroyed) {
      try {
        child.stdin.end();
      } catch {
        // Ignore.
      }
    }
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      const timer = setTimeout(() => {
        endNow();
        resolve();
      }, 1500);
      timer.unref();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };

  return { request, notify, respond, respondError, close, endNow };
}

/** Probe available models and reasoning efforts from `codex app-server`. */
export async function listCodexModels(
  config: CodexCliConfig = {},
  options: { signal?: AbortSignal; cwd?: string } = {},
): Promise<WorkerModelCatalog> {
  const name = config.name ?? 'codex';
  const session = openCodexSession(config, {
    cwd: options.cwd ?? process.cwd(),
  });
  const onAbort = () => session.endNow();
  options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await session.request(
      'initialize',
      {
        clientInfo: { name: 'quokka', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      },
      PROBE_TIMEOUT_MS,
    );
    session.notify('initialized', {});

    const [modelRes, configRes] = await Promise.all([
      session.request('model/list', { limit: 100 }, PROBE_TIMEOUT_MS),
      session
        .request('config/read', {}, PROBE_TIMEOUT_MS)
        .catch(() => ({}) as Record<string, unknown>),
    ]);

    const cfgObj =
      configRes['config'] && typeof configRes['config'] === 'object'
        ? (configRes['config'] as Record<string, unknown>)
        : {};
    const cfgModel = asString(cfgObj['model']);
    const cfgThinking = asString(cfgObj['model_reasoning_effort']);

    const rawModels = Array.isArray(modelRes['data']) ? modelRes['data'] : [];
    const models: WorkerModelChoice[] = [];
    let defaultModelId: string | undefined;
    let defaultThinking: string | undefined;

    for (const raw of rawModels) {
      if (!raw || typeof raw !== 'object') continue;
      const entry = raw as Record<string, unknown>;
      const id = asString(entry['model']) ?? asString(entry['id']);
      if (!id) continue;
      const isDefault = entry['isDefault'] === true;
      const hidden = entry['hidden'] === true;
      if (hidden && !isDefault && id !== cfgModel) continue;
      const displayName = asString(entry['displayName']) ?? id;
      const rawEfforts = Array.isArray(entry['supportedReasoningEfforts'])
        ? entry['supportedReasoningEfforts']
        : [];
      const thinking = rawEfforts.flatMap((item) => {
        if (typeof item === 'string' && item.length > 0) return [item];
        if (item && typeof item === 'object') {
          const effort = asString((item as Record<string, unknown>)['reasoningEffort']);
          if (effort) return [effort];
        }
        return [];
      });
      const modelDefaultThinking = asString(entry['defaultReasoningEffort']);
      const modalities = Array.isArray(entry['inputModalities']) ? entry['inputModalities'] : [];
      const vision = modalities.includes('image');
      if (isDefault) {
        defaultModelId = id;
        defaultThinking = modelDefaultThinking;
      }
      models.push({
        id,
        name: displayName,
        thinking,
        ...(modelDefaultThinking ? { defaultThinking: modelDefaultThinking } : {}),
        ...(isDefault ? { isDefault: true } : {}),
        ...(modalities.length > 0 ? { vision } : {}),
      });
    }

    const currentModel = cfgModel ?? defaultModelId;
    const matchedCurrent = models.find((m) => m.id === currentModel);
    const currentThinking = cfgThinking ?? matchedCurrent?.defaultThinking ?? defaultThinking;

    return {
      runtime: name,
      supported: true,
      ...(currentModel ? { currentModel } : {}),
      ...(currentThinking ? { currentThinking } : {}),
      models,
    };
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    await session.close();
  }
}

export type CodexNativeApprovalMode = 'untrusted' | 'on-request' | 'auto-review' | 'full-access';

export const CODEX_DEFAULT_APPROVAL_MODE: CodexNativeApprovalMode = 'on-request';

export function codexApprovalModes(): readonly WorkerApprovalModeChoice[] {
  return [
    {
      id: 'untrusted',
      label: t('worker.mode.codex.untrusted.label'),
      description: t('worker.mode.codex.untrusted.desc'),
    },
    {
      id: 'on-request',
      label: t('worker.mode.codex.onRequest.label'),
      description: t('worker.mode.codex.onRequest.desc'),
    },
    {
      id: 'auto-review',
      label: t('worker.mode.codex.autoReview.label'),
      description: t('worker.mode.codex.autoReview.desc'),
    },
    {
      id: 'full-access',
      label: t('worker.mode.codex.fullAccess.label'),
      description: t('worker.mode.codex.fullAccess.desc'),
    },
  ];
}

const CODEX_READ_ONLY_COMMAND_ACTIONS = new Set([
  'read',
  'readFile',
  'read_file',
  'listFiles',
  'list_files',
  'search',
]);

export interface CodexNativeModeSettings {
  mode: CodexNativeApprovalMode;
  approvalPolicy: 'untrusted' | 'on-request' | 'never';
  approvalsReviewer: 'user' | 'guardian_subagent';
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
  sandboxPolicy:
    | { type: 'readOnly' }
    | { type: 'workspaceWrite'; writableRoots: string[]; networkAccess: false }
    | { type: 'dangerFullAccess' };
}

/**
 * Resolve Codex's native approval and sandbox settings directly from the worker's configured
 * native approval mode (`untrusted`, `on-request`, `auto-review`, `full-access`), tightening the
 * sandbox to `read-only` when all mounted workspace targets are read-only (except `full-access`).
 */
export function resolveCodexNativeMode(
  turn: Pick<WorkerTurn, 'workerApprovalMode' | 'cwd' | 'readOnly'>,
): CodexNativeModeSettings {
  const raw = turn.workerApprovalMode?.trim();
  const mode: CodexNativeApprovalMode =
    raw === 'untrusted' || raw === 'on-request' || raw === 'auto-review' || raw === 'full-access'
      ? raw
      : CODEX_DEFAULT_APPROVAL_MODE;
  if (mode === 'full-access') {
    return {
      mode,
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandbox: 'danger-full-access',
      sandboxPolicy: { type: 'dangerFullAccess' },
    };
  }
  const sandbox: CodexNativeModeSettings['sandbox'] = turn.readOnly
    ? 'read-only'
    : 'workspace-write';
  const sandboxPolicy: CodexNativeModeSettings['sandboxPolicy'] = turn.readOnly
    ? { type: 'readOnly' }
    : {
        type: 'workspaceWrite',
        writableRoots: [turn.cwd],
        networkAccess: false,
      };
  if (mode === 'auto-review') {
    return {
      mode,
      approvalPolicy: 'on-request',
      approvalsReviewer: 'guardian_subagent',
      sandbox,
      sandboxPolicy,
    };
  }
  return {
    mode,
    approvalPolicy: mode === 'untrusted' ? 'untrusted' : 'on-request',
    approvalsReviewer: 'user',
    sandbox,
    sandboxPolicy,
  };
}

function hasNonEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
}

function isReadOnlyCommandActions(
  started: Record<string, unknown> | undefined,
  completed: Record<string, unknown>,
): boolean {
  const actions = Array.isArray(completed['commandActions'])
    ? completed['commandActions']
    : Array.isArray(started?.['commandActions'])
      ? started!['commandActions']
      : [];
  if (actions.length === 0) return false;
  return actions.every((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const actType = asString((raw as Record<string, unknown>)['type']);
    return actType !== undefined && CODEX_READ_ONLY_COMMAND_ACTIONS.has(actType);
  });
}

function buildCommandAction(
  command: string,
  cwd: string | undefined,
  turn: Pick<WorkerTurn, 'cwd' | 'branch'>,
  extra?: {
    reason?: string;
    networkApprovalContext?: unknown;
    additionalPermissions?: unknown;
  },
): WorkerAction {
  const workspaceName = turn.branch
    ? t('worker.where', { branch: turn.branch })
    : t('worker.whereStandalone');
  const outsideCwd = Boolean(cwd && !inside(turn.cwd, cwd));
  const hasNetwork = hasNonEmptyValue(extra?.networkApprovalContext);
  const readOnlyGhApi = isReadOnlyGhApiCommand(command);
  const hasExtraPermissions = hasNonEmptyValue(extra?.additionalPermissions);
  const escalatedOutside = !readOnlyGhApi && (outsideCwd || hasNetwork || hasExtraPermissions);
  const reasonCode: ApprovalReasonCode = hasNetwork
    ? 'worker_network_access'
    : hasExtraPermissions
      ? 'worker_extra_permissions'
      : outsideCwd
        ? 'worker_command_outside'
        : 'worker_shell_command';
  const why = hasNetwork
    ? t('codexWorker.why.network')
    : hasExtraPermissions
      ? t('codexWorker.why.permissions')
      : outsideCwd
        ? reasonShortText('worker_command_outside')
        : t('worker.why.execute');
  return {
    tool: 'codex.command',
    effect: readOnlyGhApi ? 'read-only' : 'external-write',
    what: t('codexWorker.what.command', { command: shortLine(command) }),
    where: outsideCwd && cwd ? cwd : workspaceName,
    // Commands are never truncated in approval previews (DESIGN 6).
    preview: command,
    reversible: readOnlyGhApi,
    // Only mark ordinary shell commands as inspectable by Auto-judge; explicit network/outside
    // escalations keep strict outbound scrutiny (`sendsOut: true`, `reversible: false`).
    ...(readOnlyGhApi
      ? {}
      : escalatedOutside
        ? { boundary: 'outside' as const }
        : { shellCommand: true }),
    scope: `codex.command:${command}`,
    reasonCode,
    why,
  };
}

function buildFileChangeAction(
  changes: CodexFileChangeEntry[],
  reason: string | undefined,
  grantRoot: string | undefined,
  turn: Pick<WorkerTurn, 'cwd' | 'branch'>,
): WorkerAction {
  const workspaceName = turn.branch
    ? t('worker.where', { branch: turn.branch })
    : t('worker.whereStandalone');
  const placed = changes.map((c) => displayPath(turn.cwd, c.path));
  const grantOutside = Boolean(grantRoot && !inside(turn.cwd, grantRoot));
  const touchesProtected = placed.some((p) => p.inside && isProtectedPath(turn.cwd, p.abs));
  const allSafeInside =
    placed.length > 0 && !grantOutside && !touchesProtected && placed.every((p) => p.inside);

  const label =
    placed.length === 1
      ? placed[0]!.shown
      : placed.length > 1
        ? `${placed[0]!.shown} (+${placed.length - 1})`
        : (grantRoot ?? '(unknown)');
  const where =
    placed.length === 1
      ? placed[0]!.inside
        ? `${workspaceName} · ${placed[0]!.shown}`
        : placed[0]!.shown
      : grantOutside && grantRoot
        ? grantRoot
        : workspaceName;

  const diffPreview = changes.map((c) => (c.diff ? `${c.path}\n${c.diff}` : c.path)).join('\n\n');
  const previewText = cut(diffPreview || reason || grantRoot || label, PREVIEW_MAX);

  return {
    tool: 'codex.file_change',
    effect: 'local-write',
    what: t('codexWorker.what.fileChange', { path: shortLine(label) }),
    where,
    preview: previewText,
    reversible: allSafeInside,
    boundary: allSafeInside ? 'inside' : 'outside',
    scope: `codex.file_change:${placed.map((p) => p.abs).join('|') || grantRoot || label}`,
    ...(touchesProtected
      ? { reasonCode: 'worker_protected_write' as const, why: t('worker.why.protectedWrite') }
      : !allSafeInside
        ? { reasonCode: 'worker_write_outside' as const, why: t('codexWorker.why.fileOutside') }
        : {
            reasonCode: 'worker_workspace_write' as const,
            why: reasonShortText('worker_workspace_write'),
          }),
  };
}

function stepFromItem(
  item: Record<string, unknown>,
  workspace: string,
  status: 'running' | 'done' | 'failed',
): { id: string; title: string; category?: TaskStepCategory; detail?: string } | undefined {
  const id = asString(item['id']);
  const type = asString(item['type']);
  if (!id || !type) return undefined;

  if (type === 'commandExecution') {
    const command = asString(item['command']) ?? '';
    const title = command
      ? t('worker.step.execute', { title: shortLine(command) })
      : t('worker.step.executeBare');
    const output = asString(item['aggregatedOutput']);
    const detail = output
      ? cut(output, STEP_DETAIL_MAX)
      : command
        ? cut(command, STEP_DETAIL_MAX)
        : undefined;
    return { id, title, category: 'command', ...(detail ? { detail } : {}) };
  }
  if (type === 'fileChange') {
    const changes = Array.isArray(item['changes'])
      ? (item['changes'] as CodexFileChangeEntry[])
      : [];
    const firstPath = changes[0]?.path ? displayPath(workspace, changes[0].path).shown : '';
    const title = firstPath
      ? t('worker.step.edit', {
          title: changes.length > 1 ? `${firstPath} (+${changes.length - 1})` : firstPath,
        })
      : t('worker.step.editBare');
    const detail =
      changes.length > 0 ? cut(changes.map((c) => c.path).join('\n'), STEP_DETAIL_MAX) : undefined;
    return { id, title, category: 'edit', ...(detail ? { detail } : {}) };
  }
  if (type === 'mcpToolCall') {
    const server = asString(item['server']) ?? '';
    const tool = asString(item['tool']) ?? 'mcp';
    const label = server ? `${server}/${tool}` : tool;
    const title = t('worker.what.other', { title: shortLine(label) });
    const errObj = item['error'] as { message?: unknown } | undefined;
    const detail =
      status === 'failed' && asString(errObj?.message)
        ? cut(asString(errObj?.message)!, STEP_DETAIL_MAX)
        : undefined;
    return { id, title, category: 'mcp', ...(detail ? { detail } : {}) };
  }
  if (type === 'webSearch') {
    const query = asString(item['query']) ?? '';
    const title = query
      ? t('worker.step.search', { title: shortLine(query) })
      : t('worker.step.searchBare');
    return { id, title, category: 'web' };
  }
  if (type === 'imageView') {
    const path = asString(item['path']) ?? '';
    const shown = path ? displayPath(workspace, path).shown : '';
    const title = shown
      ? t('worker.step.read', { title: shortLine(shown) })
      : t('worker.step.readBare');
    return { id, title, category: 'read' };
  }
  return undefined;
}

function extractCodexSources(
  started: Record<string, unknown> | undefined,
  completed: Record<string, unknown>,
  workspace: string,
): ObservedSource[] {
  const type = asString(completed['type']) ?? asString(started?.['type']);
  if (!type) return [];

  if (type === 'mcpToolCall') {
    const tool = asString(completed['tool']) ?? asString(started?.['tool']) ?? '';
    const rawArgs = completed['arguments'] ?? started?.['arguments'];
    let args: Record<string, unknown> = {};
    if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
      args = rawArgs as Record<string, unknown>;
    } else if (typeof rawArgs === 'string') {
      try {
        const parsed = JSON.parse(rawArgs) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        }
      } catch {
        // Ignore unparseable JSON string arguments.
      }
    }
    return extractObservedSourcesFromTool(tool, args, workspace);
  }

  if (type === 'webSearch') {
    const out: ObservedSource[] = [];
    const seen = new Set<string>();
    const add = (src: ObservedSource | undefined) => {
      if (!src || seen.has(src.ref)) return;
      seen.add(src.ref);
      out.push(src);
    };
    for (const candidate of [completed['action'], started?.['action']]) {
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        const rec = candidate as Record<string, unknown>;
        add(observeUrl(rec['url']));
      }
    }
    add(observeUrl(completed['url']));
    add(observeUrl(started?.['url']));
    return out;
  }

  return [];
}

/** Run one turn through `codex app-server --stdio`, routing all approvals to `turn.ask`. */
export async function runCodexTurn(config: CodexCliConfig, turn: WorkerTurn): Promise<TurnResult> {
  if (turn.signal.aborted) return { stopReason: 'cancelled', text: '' };

  let activeThreadId: string | undefined;
  let activeTurnId: string | undefined;
  let lastAgentText = '';
  const messageBuffers = new Map<string, string>();
  const thoughtBuffers = new Map<string, string>();
  const itemsById = new Map<string, Record<string, unknown>>();
  const pendingAudit = new Map<string, Allowed>();
  const askedItemIds = new Set<string>();
  const gateTasks = new Set<Promise<void>>();
  const nativeMode = resolveCodexNativeMode(turn);
  const approvalPolicy = nativeMode.approvalPolicy;

  let resolveTurn!: (result: { status: string; error?: string }) => void;
  let rejectTurn!: (err: Error) => void;
  const turnDone = new Promise<{ status: string; error?: string }>((resolve, reject) => {
    resolveTurn = resolve;
    rejectTurn = reject;
  });
  turnDone.catch(() => {});

  const notifThreadId = (params: Record<string, unknown>): string | undefined =>
    asString(params['threadId']) ?? asString(params['thread_id']);
  const isOtherThread = (params: Record<string, unknown>): boolean => {
    const tid = notifThreadId(params);
    return Boolean(tid && activeThreadId && tid !== activeThreadId);
  };
  const itemScopeKey = (threadId: string | undefined, itemId: string): string =>
    threadId && activeThreadId && threadId !== activeThreadId ? `${threadId}:${itemId}` : itemId;

  const handleServerRequest = async (
    session: JsonRpcSession,
    id: string | number,
    method: string,
    params: Record<string, unknown>,
  ) => {
    try {
      const reqThreadId = notifThreadId(params);
      if (method === 'item/commandExecution/requestApproval') {
        const rawItemId = asString(params['itemId']) ?? '';
        const itemKey = rawItemId ? itemScopeKey(reqThreadId, rawItemId) : '';
        if (itemKey) askedItemIds.add(itemKey);
        const command = asString(params['command']) ?? '';
        const cmdCwd = asString(params['cwd']);
        const reason = asString(params['reason']);
        const action = buildCommandAction(command || '(command)', cmdCwd, turn, {
          ...(reason ? { reason } : {}),
          networkApprovalContext: params['networkApprovalContext'],
          additionalPermissions: params['additionalPermissions'],
        });
        const allowed = await turn.ask({ ...action, nativeApproval: true }).catch(() => undefined);
        if (allowed) {
          if (itemKey) pendingAudit.set(itemKey, allowed);
          else allowed.settle('done');
          session.respond(id, { decision: 'accept' });
        } else {
          session.respond(id, { decision: 'decline' });
        }
        return;
      }

      if (method === 'item/fileChange/requestApproval') {
        const rawItemId = asString(params['itemId']) ?? '';
        const itemKey = rawItemId ? itemScopeKey(reqThreadId, rawItemId) : '';
        if (itemKey) askedItemIds.add(itemKey);
        const item = itemKey ? itemsById.get(itemKey) : undefined;
        const changes = Array.isArray(item?.['changes'])
          ? (item!['changes'] as CodexFileChangeEntry[])
          : [];
        const reason = asString(params['reason']);
        const grantRoot = asString(params['grantRoot']);
        const action = buildFileChangeAction(changes, reason, grantRoot, turn);
        const allowed = await turn.ask({ ...action, nativeApproval: true }).catch(() => undefined);
        if (allowed) {
          if (itemKey) pendingAudit.set(itemKey, allowed);
          else allowed.settle('done');
          session.respond(id, { decision: 'accept' });
        } else {
          session.respond(id, { decision: 'decline' });
        }
        return;
      }

      if (method === 'item/permissions/requestApproval') {
        const rawItemId = asString(params['itemId']) ?? '';
        const itemKey = rawItemId ? itemScopeKey(reqThreadId, rawItemId) : '';
        const reason = asString(params['reason']) ?? 'extra permissions';
        const permissions =
          params['permissions'] && typeof params['permissions'] === 'object'
            ? (params['permissions'] as Record<string, unknown>)
            : {};
        const workspaceName = turn.branch
          ? t('worker.where', { branch: turn.branch })
          : t('worker.whereStandalone');
        const allowed = await turn
          .ask({
            tool: 'codex.permissions',
            effect: 'external-write',
            boundary: 'outside',
            nativeApproval: true,
            what: t('codexWorker.what.permissions', { reason: shortLine(reason) }),
            where: workspaceName,
            preview: cut(JSON.stringify(permissions, null, 2), PREVIEW_MAX),
            reversible: false,
            scope: `codex.permissions:${reason}`,
            reasonCode: 'worker_extra_permissions',
            why: t('codexWorker.why.permissions'),
          })
          .catch(() => undefined);
        if (allowed) {
          if (itemKey) pendingAudit.set(itemKey, allowed);
          else allowed.settle('done');
          session.respond(id, { permissions, scope: 'turn' });
        } else {
          session.respond(id, { permissions: {}, scope: 'turn' });
        }
        return;
      }

      if (method === 'execCommandApproval') {
        const commandArr = Array.isArray(params['command']) ? params['command'] : [];
        const command = commandArr.map(String).join(' ') || '(command)';
        const cmdCwd = asString(params['cwd']);
        const allowed = await turn
          .ask({ ...buildCommandAction(command, cmdCwd, turn), nativeApproval: true })
          .catch(() => undefined);
        if (allowed) {
          allowed.settle('done');
          session.respond(id, { decision: 'approved' });
        } else {
          session.respond(id, { decision: 'denied' });
        }
        return;
      }

      if (method === 'applyPatchApproval') {
        const fileChangesObj =
          params['fileChanges'] && typeof params['fileChanges'] === 'object'
            ? (params['fileChanges'] as Record<string, unknown>)
            : {};
        const changes: CodexFileChangeEntry[] = Object.keys(fileChangesObj).map((path) => ({
          path,
        }));
        const action = buildFileChangeAction(
          changes,
          asString(params['reason']),
          asString(params['grantRoot']),
          turn,
        );
        const allowed = await turn.ask({ ...action, nativeApproval: true }).catch(() => undefined);
        if (allowed) {
          allowed.settle('done');
          session.respond(id, { decision: 'approved' });
        } else {
          session.respond(id, { decision: 'denied' });
        }
        return;
      }

      // Safely cancel interactive requests that have no UI prompt in headless worker mode.
      if (method === 'mcpServer/elicitation/request') {
        session.respond(id, { action: 'cancel', content: null, _meta: null });
        return;
      }
      if (method === 'item/tool/requestUserInput') {
        session.respond(id, { answers: {} });
        return;
      }

      session.respondError(id, -32601, `Unsupported client request: ${method}`);
    } catch (err) {
      session.respondError(
        id,
        -32000,
        err instanceof Error ? err.message : 'approval handler error',
      );
    }
  };

  interface ThreadUsageTracker {
    baselineTotal?: NormalizedTokens;
    latestTotal?: NormalizedTokens;
    lastTotalKey: string;
    summedLast?: NormalizedTokens;
  }

  let effectiveModel: string | undefined = turn.model;
  let turnStarted = false;
  const usageByThread = new Map<string, ThreadUsageTracker>();
  let completedUsageFallback: NormalizedTokens | undefined;
  let usageFlushed = false;

  const totalKey = (u: NormalizedTokens) =>
    `${u.input}:${u.output}:${u.cacheRead}:${u.cacheWrite}:${u.total}`;

  const addNormalizedTokens = (
    acc: NormalizedTokens | undefined,
    next: NormalizedTokens,
  ): NormalizedTokens =>
    acc
      ? {
          input: acc.input + next.input,
          output: acc.output + next.output,
          cacheRead: acc.cacheRead + next.cacheRead,
          cacheWrite: acc.cacheWrite + next.cacheWrite,
          total: acc.total + next.total,
          calls: acc.calls + next.calls,
        }
      : { ...next };

  const flushUsage = () => {
    if (usageFlushed) return;
    usageFlushed = true;
    let reported: NormalizedTokens | undefined;
    for (const tracker of usageByThread.values()) {
      const threadUsage =
        tracker.summedLast ??
        (tracker.latestTotal
          ? diffNormalizedTokens(tracker.latestTotal, tracker.baselineTotal)
          : undefined);
      if (threadUsage) reported = addNormalizedTokens(reported, threadUsage);
    }
    reported ??= completedUsageFallback;
    if (!reported) return;
    turn.onUsage?.({
      ...(effectiveModel ? { model: effectiveModel } : {}),
      input: reported.input,
      output: reported.output,
      cacheRead: reported.cacheRead,
      cacheWrite: reported.cacheWrite,
      total: reported.total,
      calls: reported.calls,
    });
  };

  let session!: JsonRpcSession;
  session = openCodexSession(config, {
    cwd: turn.cwd,
    ...(turn.mcpGateway ? { mcpGateway: turn.mcpGateway } : {}),
    ...(turn.trackPid ? { trackPid: turn.trackPid } : {}),
    ...(turn.onWireFrame ? { onWireFrame: turn.onWireFrame } : {}),
    ...(turn.onDiagnostics ? { onDiagnostics: turn.onDiagnostics } : {}),
    onNotification: (method, params) => {
      // `codex app-server` auto-subscribes this stdio connection to child threads spawned by
      // subagents (`spawn_agent`). Keep turn lifecycle, plan, and assistant text/thought streams
      // strictly scoped to `activeThreadId` so a subagent finishing never terminates the main turn
      // or closes the app-server prematurely.
      if (method === 'thread/tokenUsage/updated') {
        const usageWrap = (params['tokenUsage'] ?? params['token_usage'] ?? params) as
          Record<string, unknown> | undefined;
        if (usageWrap && typeof usageWrap === 'object') {
          const threadKey = notifThreadId(params) ?? '__default__';
          let tracker = usageByThread.get(threadKey);
          if (!tracker) {
            tracker = { lastTotalKey: '' };
            usageByThread.set(threadKey, tracker);
          }
          const totalNorm = normalizeCodexUsage(usageWrap['total']);
          const lastNorm = normalizeCodexUsage(usageWrap['last']);
          if (!turnStarted) {
            if (totalNorm) {
              tracker.baselineTotal = totalNorm;
              tracker.lastTotalKey = totalKey(totalNorm);
            }
            return;
          }
          const key = totalNorm ? totalKey(totalNorm) : '';
          if (totalNorm) tracker.latestTotal = totalNorm;
          if (lastNorm && (!key || key !== tracker.lastTotalKey)) {
            if (key) tracker.lastTotalKey = key;
            tracker.summedLast = addNormalizedTokens(tracker.summedLast, {
              ...lastNorm,
              calls: 1,
            });
          }
        }
        return;
      }
      if (method === 'turn/started') {
        if (!turnStarted || isOtherThread(params)) return;
        const turnObj = params['turn'] as Record<string, unknown> | undefined;
        const tid = asString(turnObj?.['id']);
        if (tid && !activeTurnId) activeTurnId = tid;
        return;
      }
      if (method === 'turn/plan/updated') {
        if (!turnStarted || isOtherThread(params)) return;
        const rawPlan = params['plan'];
        if (Array.isArray(rawPlan)) {
          const entries: RawPlanEntry[] = rawPlan.flatMap((entry) => {
            if (!entry || typeof entry !== 'object') return [];
            const rec = entry as Record<string, unknown>;
            return [
              {
                text: rec['step'] ?? rec['text'] ?? rec['content'],
                ...(rec['detail'] === undefined ? {} : { detail: rec['detail'] }),
                status: rec['status'],
              },
            ];
          });
          turn.onPlan?.(entries);
        }
        return;
      }
      if (method === 'item/started') {
        if (!turnStarted) return;
        const item = params['item'] as Record<string, unknown> | undefined;
        if (!item) return;
        const type = asString(item['type']);
        if (isOtherThread(params) && (type === 'agentMessage' || type === 'reasoning')) return;
        const id = asString(item['id']);
        const itemKey = id ? itemScopeKey(notifThreadId(params), id) : undefined;
        if (itemKey) itemsById.set(itemKey, item);
        const step = stepFromItem(item, turn.cwd, 'running');
        if (step) {
          turn.step({
            id: itemKey ?? step.id,
            kind: 'tool',
            ...(step.category ? { category: step.category } : {}),
            title: step.title,
            status: 'running',
            ...(step.detail ? { detail: step.detail } : {}),
          });
        }
        return;
      }
      if (method === 'item/agentMessage/delta') {
        if (!turnStarted || isOtherThread(params)) return;
        const itemId = asString(params['itemId']) ?? 'default';
        const delta = typeof params['delta'] === 'string' ? params['delta'] : '';
        if (delta) {
          const next = (messageBuffers.get(itemId) ?? '') + delta;
          messageBuffers.set(itemId, next);
          lastAgentText = next.trim();
          turn.onDelta?.({ itemId, kind: 'text', delta });
        }
        return;
      }
      if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
        if (!turnStarted || isOtherThread(params)) return;
        const itemId = asString(params['itemId']) ?? 'reasoning';
        const delta = typeof params['delta'] === 'string' ? params['delta'] : '';
        if (delta) {
          const next = (thoughtBuffers.get(itemId) ?? '') + delta;
          thoughtBuffers.set(itemId, next);
          turn.onDelta?.({ itemId, kind: 'thought', delta });
        }
        return;
      }
      if (method === 'item/commandExecution/outputDelta') {
        if (!turnStarted) return;
        const itemId = asString(params['itemId']);
        const delta = typeof params['delta'] === 'string' ? params['delta'] : '';
        if (itemId && delta) {
          turn.onDelta?.({
            itemId: itemScopeKey(notifThreadId(params), itemId),
            kind: 'tool_output',
            delta,
          });
        }
        return;
      }
      if (method === 'item/completed') {
        if (!turnStarted) return;
        const item = params['item'] as Record<string, unknown> | undefined;
        if (!item) return;
        const otherThread = isOtherThread(params);
        const id = asString(item['id']);
        const type = asString(item['type']);
        if (type === 'agentMessage') {
          if (otherThread) return;
          const itemId = id ?? 'default';
          const text = (asString(item['text']) ?? messageBuffers.get(itemId) ?? '').trim();
          messageBuffers.delete(itemId);
          if (text) {
            lastAgentText = text;
            turn.step({
              id: itemId,
              kind: 'text',
              title: '',
              status: 'done',
              detail: text,
            });
          }
          return;
        }
        if (type === 'reasoning') {
          if (otherThread) return;
          const itemId = id ?? 'reasoning';
          const summaryArr = Array.isArray(item['summary']) ? item['summary'] : [];
          const summaryText = summaryArr
            .map((part) =>
              typeof part === 'string'
                ? part
                : (asString((part as Record<string, unknown>)?.['text']) ?? ''),
            )
            .filter(Boolean)
            .join('\n')
            .trim();
          const thoughtText = (
            summaryText ||
            asString(item['text']) ||
            thoughtBuffers.get(itemId) ||
            ''
          ).trim();
          thoughtBuffers.delete(itemId);
          if (thoughtText) {
            turn.step({
              id: itemId,
              kind: 'thought',
              title: t('task.session.thoughtTitle'),
              status: 'done',
              detail: thoughtText,
            });
          }
          return;
        }
        const itemKey = id ? itemScopeKey(notifThreadId(params), id) : undefined;
        const rawStatus = asString(item['status']) ?? '';
        const failed = rawStatus === 'failed' || rawStatus === 'declined' || rawStatus === 'error';
        const startedItem = itemKey ? itemsById.get(itemKey) : undefined;
        if (!failed) {
          const observed = extractCodexSources(startedItem, item, turn.cwd);
          if (observed.length > 0) turn.onSources?.(observed);
        }
        const step = stepFromItem(item, turn.cwd, failed ? 'failed' : 'done');
        if (step) {
          turn.step({
            id: itemKey ?? step.id,
            kind: 'tool',
            ...(step.category ? { category: step.category } : {}),
            title: step.title,
            status: failed ? 'failed' : 'done',
            ...(step.detail ? { detail: step.detail } : {}),
          });
        }
        const audit = itemKey ? pendingAudit.get(itemKey) : undefined;
        if (itemKey && audit) {
          pendingAudit.delete(itemKey);
          audit.settle(failed ? 'failed' : 'done', failed ? step?.detail : undefined);
        } else if (
          approvalPolicy !== 'untrusted' &&
          (!itemKey || !askedItemIds.has(itemKey)) &&
          rawStatus !== 'declined' &&
          (type === 'commandExecution' || type === 'fileChange')
        ) {
          const workspaceName = turn.branch
            ? t('worker.where', { branch: turn.branch })
            : t('worker.whereStandalone');
          if (type === 'commandExecution') {
            const command = asString(item['command']) ?? asString(startedItem?.['command']) ?? '';
            const readOnly = isReadOnlyCommandActions(startedItem, item);
            turn.recordWorkspaceAudit?.({
              tool: 'codex.command',
              effect: readOnly ? 'read-only' : 'local-write',
              what: t('codexWorker.what.command', { command: shortLine(command || '(command)') }),
              where: workspaceName,
              outcome: failed ? 'failed' : 'done',
              ...(failed && step?.detail ? { detail: step.detail } : {}),
              ...(command ? { scope: `codex.command:${command}` } : {}),
              reversible: false,
            });
          } else {
            const changes = Array.isArray(item['changes'])
              ? (item['changes'] as CodexFileChangeEntry[])
              : Array.isArray(startedItem?.['changes'])
                ? (startedItem!['changes'] as CodexFileChangeEntry[])
                : [];
            const action = buildFileChangeAction(changes, undefined, undefined, turn);
            turn.recordWorkspaceAudit?.({
              tool: 'codex.file_change',
              effect: 'local-write',
              what: action.what,
              where: action.where,
              outcome: failed ? 'failed' : 'done',
              ...(failed && step?.detail ? { detail: step.detail } : {}),
              ...(action.scope ? { scope: action.scope } : {}),
              reversible: action.reversible,
            });
          }
        }
        if (itemKey) itemsById.delete(itemKey);
        return;
      }
      if (method === 'turn/completed') {
        if (!turnStarted || isOtherThread(params)) return;
        const turnObj = params['turn'] as Record<string, unknown> | undefined;
        const completedTurnId =
          asString(turnObj?.['id']) ?? asString(params['turnId']) ?? asString(params['turn_id']);
        if (activeTurnId && completedTurnId && completedTurnId !== activeTurnId) return;
        const fallbackRaw =
          turnObj?.['usage'] ?? turnObj?.['tokenUsage'] ?? params['usage'] ?? params['tokenUsage'];
        const fallbackNorm = normalizeCodexUsage(fallbackRaw);
        if (fallbackNorm) completedUsageFallback = fallbackNorm;
        const status = asString(turnObj?.['status']) ?? 'completed';
        const errObj = turnObj?.['error'] as Record<string, unknown> | undefined;
        const errMsg = asString(errObj?.['message']);
        resolveTurn({ status, ...(errMsg ? { error: errMsg } : {}) });
      }
    },
    onRequest: (id, method, params) => {
      const task = handleServerRequest(session, id, method, params).finally(() =>
        gateTasks.delete(task),
      );
      gateTasks.add(task);
    },
    onError: (err) => rejectTurn(err),
    onExit: (code, stderr) => {
      if (turn.signal.aborted) {
        resolveTurn({ status: 'interrupted' });
        return;
      }
      const last = stderr.trim().split('\n').at(-1) ?? '';
      rejectTurn(new Error(t('worker.exited', { code: String(code), detail: last })));
    },
  });

  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => {
    if (activeThreadId && activeTurnId) {
      void session
        .request('turn/interrupt', { threadId: activeThreadId, turnId: activeTurnId }, 3000)
        .catch(() => {});
    }
    killTimer ??= setTimeout(() => session.endNow(), CANCEL_GRACE_MS);
    killTimer.unref();
  };
  if (turn.signal.aborted) onAbort();
  turn.signal.addEventListener('abort', onAbort, { once: true });

  try {
    await session.request('initialize', {
      clientInfo: { name: 'quokka', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    });
    session.notify('initialized', {});

    const threadOpts = {
      cwd: turn.cwd,
      approvalPolicy: nativeMode.approvalPolicy,
      approvalsReviewer: nativeMode.approvalsReviewer,
      sandbox: nativeMode.sandbox,
      ...(turn.model ? { model: turn.model } : {}),
    };

    let resumed = false;
    let threadRes: Record<string, unknown> | undefined;
    if (turn.sessionId && turn.followUpPrompt) {
      try {
        threadRes = await session.request('thread/resume', {
          threadId: turn.sessionId,
          ...threadOpts,
        });
        resumed = true;
      } catch (err) {
        if (turn.signal.aborted) return { stopReason: 'cancelled', text: '' };
        throw new SessionResumeError(err instanceof Error ? err.message : String(err));
      }
    } else {
      threadRes = await session.request('thread/start', threadOpts);
    }

    const threadObj = threadRes['thread'] as Record<string, unknown> | undefined;
    activeThreadId = asString(threadObj?.['id']) ?? (resumed ? turn.sessionId : undefined);
    if (!activeThreadId) {
      throw new Error(t('codexWorker.noReply'));
    }
    turn.onSessionState?.(resumed ? 'resumed' : 'fresh');
    turn.onSessionId?.(activeThreadId);

    const resolvedModel = turn.model ?? asString(threadRes['model']);
    if (resolvedModel) effectiveModel = resolvedModel;
    const effectiveThinking = turn.thinking ?? asString(threadRes['reasoningEffort']);
    if (resolvedModel || effectiveThinking) {
      turn.onRuntimeMeta?.({
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(effectiveThinking ? { thinking: effectiveThinking } : {}),
      });
    }

    const promptText = resumed ? turn.followUpPrompt! : turn.prompt;
    const input: Record<string, unknown>[] = [
      { type: 'text', text: promptText, text_elements: [] },
    ];
    const turnImages = resumed ? turn.followUpImages : turn.images;
    if (turnImages && turnImages.length > 0) {
      for (const img of turnImages) {
        const abs = join(turn.cwd, img.relativePath);
        if (existsSync(abs)) {
          input.push({ type: 'localImage', path: abs });
        }
      }
    }

    turnStarted = true;
    const turnStartRes = await session.request('turn/start', {
      threadId: activeThreadId,
      input,
      cwd: turn.cwd,
      approvalPolicy: nativeMode.approvalPolicy,
      approvalsReviewer: nativeMode.approvalsReviewer,
      sandboxPolicy: nativeMode.sandboxPolicy,
      ...(turn.model ? { model: turn.model } : {}),
      ...(turn.thinking ? { effort: turn.thinking } : {}),
    });
    const startedTurn = turnStartRes['turn'] as Record<string, unknown> | undefined;
    const tid = asString(startedTurn?.['id']);
    if (tid) activeTurnId = tid;

    const outcome = await turnDone;

    if (gateTasks.size > 0) {
      await Promise.allSettled([...gateTasks]);
    }

    if (turn.signal.aborted || outcome.status === 'interrupted') {
      return { stopReason: 'cancelled', text: lastAgentText };
    }
    if (outcome.status === 'failed') {
      throw new Error(redact(outcome.error ?? t('codexWorker.noReply')));
    }

    return { stopReason: 'end_turn', text: lastAgentText };
  } finally {
    flushUsage();
    if (killTimer) clearTimeout(killTimer);
    turn.signal.removeEventListener('abort', onAbort);
    for (const audit of pendingAudit.values()) audit.settle('failed', 'worker exited');
    pendingAudit.clear();
    await session.close();
  }
}

/** External OpenAI Codex CLI (`codex app-server --stdio`) as a Quokka `WorkerRuntime`. */
export function codexRuntime(
  config: CodexCliConfig = {},
  deps: {
    runTurn?: typeof runCodexTurn;
    listModels?: typeof listCodexModels;
    version?: (options?: { signal?: AbortSignal }) => Promise<string | undefined>;
    update?: (options?: { signal?: AbortSignal }) => Promise<WorkerUpdateRun>;
  } = {},
): WorkerRuntime {
  const name = config.name ?? 'codex';
  const command = config.command ?? 'codex';
  const realCli = deps.runTurn === undefined;
  const runTurn = deps.runTurn ?? runCodexTurn;
  const probe = deps.listModels ?? listCodexModels;
  const unavailable = (): string | undefined => {
    if (config.available) return config.available() ? undefined : t('codexWorker.notInstalled');
    if (!realCli) return undefined;
    const env = config.env ?? process.env;
    return findCommand(command, env) ? undefined : t('codexWorker.notInstalled');
  };
  const version =
    deps.version ??
    (realCli
      ? (options?: { signal?: AbortSignal }) =>
          probeCliVersion(command, [...(config.args ?? []), '--version'], {
            ...(config.env ? { env: config.env } : {}),
            ...(options?.signal ? { signal: options.signal } : {}),
          })
      : undefined);
  const update =
    deps.update ??
    (realCli
      ? (options?: { signal?: AbortSignal }) =>
          runCliUpdate(command, [...(config.args ?? []), 'update'], {
            ...(config.env ? { env: config.env } : {}),
            ...(options?.signal ? { signal: options.signal } : {}),
          })
      : undefined);
  return {
    name,
    isolation: 'workspace-sandbox',
    writeGuard: 'enforced',
    approvalModes: codexApprovalModes,
    defaultApprovalMode: CODEX_DEFAULT_APPROVAL_MODE,
    briefProfile: { hasSystemPrompt: false, hasNativePlan: true },
    unavailable,
    ...(version ? { version } : {}),
    ...(update ? { update } : {}),
    listModels: (options) => probe(config, options),
    run: (turn) => runTurn(config, turn),
  };
}
