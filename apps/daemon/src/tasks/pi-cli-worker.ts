// External `pi` CLI worker (PRODUCT 4, 5): spawns the user's installed `pi` CLI in `--mode rpc`
// with Quokka's bridge extension (`-e`), preserving the user's own `~/.pi/` models,
// auth/subscriptions, skills, AGENTS.md and extensions (including compaction extensions). `pi` has
// no native approval mechanism, so its own tools execute directly and are recorded in Quokka's
// steps and audit trail; bridged Quokka MCP tools still go through Quokka's MCP Gateway and
// ApprovalGate. Multi-turn follow-ups resume pi's task-scoped session file (`--session`).
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { TaskStepCategory, WorkerModelCatalog, WorkerModelChoice } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { isReadOnlyGhApiCommand, isReadOnlyShellCommand } from '../approvals/command-classify.ts';
import { reasonShortText } from '../approvals/reason.ts';
import { killTree } from '../platform/process.ts';
import { redact } from '../shared/redact.ts';
import { normalizePiUsage } from '../usage/store.ts';
import { findCommand, probeCliVersion, runCliUpdate, spawnCli } from './cli.ts';
import { inside, isProtectedPath, localPath } from './permissions.ts';
import { extractObservedSourcesFromTool } from './research.ts';
import {
  ensurePiGateExtension,
  PI_GATE_STATUS_KEY,
  PI_GATE_TOKEN_ENV,
  PI_MCP_TOKEN_ENV,
  PI_MCP_TOOLS_FILE_ENV,
  PI_MCP_URL_ENV,
  PI_READONLY_INSPECT_ENV,
} from './pi-gate-extension.ts';
import {
  classifyWorkerFailure,
  DEFAULT_WORKER_STARTUP_TIMEOUT_MS,
  formatWorkerDiagnostic,
} from './worker-diagnostics.ts';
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
const STARTUP_TIMEOUT_MS = DEFAULT_WORKER_STARTUP_TIMEOUT_MS;
const PROBE_TIMEOUT_MS = 10_000;
const PREVIEW_MAX = 20_000;
const STEP_DETAIL_MAX = 4000;
const TITLE_MAX = 80;
const PI_THINKING_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export function splitPiModel(raw: string): { provider?: string; model: string } {
  const trimmed = raw.trim();
  const idx = trimmed.indexOf('/');
  if (idx > 0 && idx < trimmed.length - 1) {
    return { provider: trimmed.slice(0, idx), model: trimmed.slice(idx + 1) };
  }
  return { model: trimmed };
}

export function piThinkingLevels(modelObj: Record<string, unknown>): string[] {
  if (modelObj['reasoning'] !== true) return [];
  const map = modelObj['thinkingLevelMap'];
  if (map && typeof map === 'object' && !Array.isArray(map)) {
    const rec = map as Record<string, unknown>;
    const levels = PI_THINKING_ORDER.filter((lvl) => rec[lvl] !== null && rec[lvl] !== undefined);
    if (levels.length > 0) return levels;
  }
  return [...PI_THINKING_ORDER];
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n…` : text);

function canonical(file: string): string {
  try {
    return realpathSync.native(file);
  } catch {
    const parent = dirname(file);
    return parent === file ? file : join(canonical(parent), basename(file));
  }
}

/** Resolve a path relative to `workspace`, following symlinks on its nearest existing ancestor. */
export function placePath(
  workspace: string,
  rawPath: string,
): { abs: string; real: string; inside: boolean; shown: string } {
  const root = canonical(resolve(workspace));
  const cleaned =
    rawPath.startsWith('file://') || /^\/[A-Za-z]:[\\/]/.test(rawPath)
      ? localPath(rawPath)
      : isAbsolute(rawPath)
        ? resolve(rawPath)
        : resolve(workspace, rawPath);
  const real = canonical(cleaned);
  const within = inside(root, real);
  return {
    abs: cleaned,
    real,
    inside: within,
    shown: within ? relative(root, real).replaceAll('\\', '/') || '.' : real,
  };
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function editPreview(input: Record<string, unknown>): string {
  const oldText = asString(input['oldText']);
  const newText = typeof input['newText'] === 'string' ? input['newText'] : undefined;
  if (oldText !== undefined && newText !== undefined) {
    return cut(`- ${oldText}\n+ ${newText}`, PREVIEW_MAX);
  }
  if (Array.isArray(input['edits'])) {
    const parts = input['edits']
      .filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === 'object')
      .map((e) => `- ${String(e['oldText'] ?? '')}\n+ ${String(e['newText'] ?? '')}`);
    if (parts.length > 0) return cut(parts.join('\n\n'), PREVIEW_MAX);
  }
  return cut(JSON.stringify(input, null, 2), PREVIEW_MAX);
}

export interface PiToolCallContext {
  workspace: string;
  branch?: string;
}

/**
 * Map a `pi` CLI tool call into a Quokka `WorkerAction` for the ApprovalGate. Stays cautious:
 * - read/ls/find/grep inside workspace -> read-only, boundary: 'inside' (auto-allowed & audited)
 * - read/ls/find/grep outside workspace (or via symlink) -> read-only, boundary: 'outside' (asks)
 * - write/edit inside workspace & non-protected -> local-write, boundary: 'inside'
 * - write/edit outside workspace OR protected (.git/.vscode/.mcp.json/.claude/.pi) -> boundary: 'outside'
 * - bash/powershell -> external-write, reversible: false, full untruncated command preview
 * - any other tool (extension / MCP / custom) -> external-write, reversible: false
 */
export function piToolToOperation(
  toolName: string,
  input: Record<string, unknown>,
  ctx: PiToolCallContext,
): WorkerAction {
  const workspaceName = ctx.branch
    ? t('worker.where', { branch: ctx.branch })
    : t('worker.whereStandalone');
  const formatWhere = (shown: string, within: boolean) =>
    within ? (shown === '.' ? workspaceName : `${workspaceName} · ${shown}`) : shown;
  const labelPath = (shown: string, within: boolean) =>
    within && shown === '.' ? t('piWorker.workspace') : shown;

  if (toolName === 'read') {
    const raw = asString(input['path']);
    if (!raw) {
      return {
        tool: 'pi.read',
        effect: 'read-only',
        what: t('piWorker.what.read', { path: '(unknown)' }),
        where: workspaceName,
        preview: cut(JSON.stringify(input, null, 2), PREVIEW_MAX),
        reversible: true,
        boundary: 'outside',
        reasonCode: 'worker_read_outside',
        why: t('worker.why.readOutside'),
      };
    }
    const at = placePath(ctx.workspace, raw);
    return {
      tool: 'pi.read',
      effect: 'read-only',
      what: t('piWorker.what.read', { path: labelPath(at.shown, at.inside) }),
      where: formatWhere(at.shown, at.inside),
      preview: raw,
      reversible: true,
      boundary: at.inside ? 'inside' : 'outside',
      scope: `pi.read:${at.real}`,
      ...(at.inside
        ? {}
        : { reasonCode: 'worker_read_outside' as const, why: t('worker.why.readOutside') }),
    };
  }

  if (toolName === 'ls' || toolName === 'find' || toolName === 'grep') {
    const raw = asString(input['path']) ?? '.';
    const at = placePath(ctx.workspace, raw);
    const pattern = asString(input['pattern']);
    const shown = labelPath(at.shown, at.inside);
    const what =
      toolName === 'ls' || !pattern
        ? t('piWorker.what.list', { path: shown })
        : t('piWorker.what.search', { pattern, path: shown });
    return {
      tool: `pi.${toolName}`,
      effect: 'read-only',
      what,
      where: formatWhere(at.shown, at.inside),
      preview: pattern ? `${pattern} (${raw})` : raw,
      reversible: true,
      boundary: at.inside ? 'inside' : 'outside',
      scope: `pi.${toolName}:${at.real}`,
      ...(at.inside
        ? {}
        : { reasonCode: 'worker_read_outside' as const, why: t('worker.why.readOutside') }),
    };
  }

  if (toolName === 'write' || toolName === 'edit') {
    const raw = asString(input['path']);
    if (!raw) {
      return {
        tool: `pi.${toolName}`,
        effect: 'local-write',
        what: t(toolName === 'write' ? 'piWorker.what.write' : 'piWorker.what.edit', {
          path: '(unknown)',
        }),
        where: workspaceName,
        preview: cut(JSON.stringify(input, null, 2), PREVIEW_MAX),
        reversible: false,
        boundary: 'outside',
        reasonCode: 'worker_write_outside',
        why: reasonShortText('worker_write_outside'),
      };
    }
    const at = placePath(ctx.workspace, raw);
    const protectedWrite = at.inside && isProtectedPath(ctx.workspace, at.real);
    const boundary: 'inside' | 'outside' = at.inside && !protectedWrite ? 'inside' : 'outside';
    const preview =
      toolName === 'write'
        ? cut(typeof input['content'] === 'string' ? input['content'] : '', PREVIEW_MAX)
        : editPreview(input);
    return {
      tool: `pi.${toolName}`,
      effect: 'local-write',
      what: t(toolName === 'write' ? 'piWorker.what.write' : 'piWorker.what.edit', {
        path: labelPath(at.shown, at.inside),
      }),
      where: formatWhere(at.shown, at.inside),
      preview,
      reversible: at.inside && !protectedWrite,
      boundary,
      scope: `pi.${toolName}:${at.real}`,
      ...(protectedWrite
        ? { reasonCode: 'worker_protected_write' as const, why: t('worker.why.protectedWrite') }
        : !at.inside
          ? {
              reasonCode: 'worker_write_outside' as const,
              why: reasonShortText('worker_write_outside'),
            }
          : {
              reasonCode: 'worker_workspace_write' as const,
              why: reasonShortText('worker_workspace_write'),
            }),
    };
  }

  if (toolName === 'bash' || toolName === 'powershell') {
    const command = asString(input['command']) ?? JSON.stringify(input);
    const firstLine = command.split('\n')[0] ?? command;
    const title = firstLine.length > TITLE_MAX ? `${firstLine.slice(0, TITLE_MAX)}…` : firstLine;
    const readOnlyGhApi = isReadOnlyGhApiCommand(command);
    return {
      tool: `pi.${toolName}`,
      effect: readOnlyGhApi ? 'read-only' : 'external-write',
      what: t('piWorker.what.run', { command: title }),
      where: workspaceName,
      // Commands are never truncated in approval previews (DESIGN 6).
      preview: command,
      reversible: readOnlyGhApi,
      ...(readOnlyGhApi ? {} : { shellCommand: true }),
      scope: `pi.${toolName}:${command}`,
      reasonCode: 'worker_shell_command',
      why: t('worker.why.execute'),
    };
  }

  return {
    tool: `pi.${toolName || 'tool'}`,
    effect: 'external-write',
    what: t('worker.what.other', { title: toolName || 'tool' }),
    where: workspaceName,
    preview: cut(JSON.stringify(input, null, 2), PREVIEW_MAX),
    reversible: false,
    scope: `pi.${toolName || 'tool'}`,
    reasonCode: 'worker_external_tool',
    why: reasonShortText('worker_external_tool'),
  };
}

/** Concise localized step title for the task record (DESIGN 1.6, 4). */
export function formatPiStepTitle(
  toolName: string,
  input: Record<string, unknown>,
  workspace: string,
): string {
  const pathTitle = () => {
    const raw = asString(input['path']);
    if (!raw) return '';
    const at = placePath(workspace, raw);
    return at.inside && at.shown === '.' ? t('piWorker.workspace') : at.shown;
  };
  if (toolName === 'read' || toolName === 'ls') {
    const title = pathTitle();
    return title ? t('worker.step.read', { title }) : t('worker.step.readBare');
  }
  if (toolName === 'grep' || toolName === 'find') {
    const pattern = asString(input['pattern']) ?? pathTitle();
    return pattern ? t('worker.step.search', { title: pattern }) : t('worker.step.searchBare');
  }
  if (toolName === 'write' || toolName === 'edit') {
    const title = pathTitle();
    return title ? t('worker.step.edit', { title }) : t('worker.step.editBare');
  }
  if (toolName === 'bash' || toolName === 'powershell') {
    const cmd = asString(input['command']);
    if (!cmd) return t('worker.step.executeBare');
    const first = cmd.split('\n')[0] ?? cmd;
    const title = first.length > TITLE_MAX ? `${first.slice(0, TITLE_MAX)}…` : first;
    return t('worker.step.execute', { title });
  }
  return t('worker.what.other', { title: toolName || 'tool' });
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((block) =>
      block &&
      typeof block === 'object' &&
      (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string'
        ? [(block as { text: string }).text]
        : [],
    )
    .join('')
    .trim();
}

function piToolCategory(
  toolName: string,
  mcpToolNames: ReadonlySet<string>,
): TaskStepCategory | undefined {
  const lower = toolName.toLowerCase();
  if (lower === 'read' || lower === 'ls' || lower === 'find') return 'read';
  if (lower === 'grep') return 'search';
  if (lower === 'edit' || lower === 'write') return 'edit';
  if (lower === 'bash' || lower === 'powershell') return 'command';
  if (lower.includes('web') || lower.includes('fetch') || lower.includes('search')) return 'web';
  if (mcpToolNames.has(toolName)) return 'mcp';
  return undefined;
}

function extractThinkingFromContent(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((part) => {
      if (!part || typeof part !== 'object') return [];
      const rec = part as Record<string, unknown>;
      if (rec['type'] === 'thinking' && typeof rec['thinking'] === 'string') {
        return [rec['thinking']];
      }
      return [];
    })
    .join('\n')
    .trim();
}

export interface PiCliConfig {
  /** The runtime name shown in tasks, cards and Settings; `'pi'` by default. */
  name?: string;
  /** The CLI executable to launch; `'pi'` by default. */
  command?: string;
  /** Extra CLI arguments prepended before `--mode rpc ...`, e.g. a test script path for Node. */
  args?: string[];
  /** Directory under which per-task session folders and the gate extension live. */
  stateRoot?: string;
  /** Override environment for tests; inherits process.env by default (preserving ~/.pi/). */
  env?: NodeJS.ProcessEnv;
  /** Override availability check for tests. */
  available?: () => boolean;
  /** Max time to wait for startup RPC responses before failing (default 45s). */
  startupTimeoutMs?: number;
}

interface RpcResponse {
  type: 'response';
  id?: string;
  command: string;
  success: boolean;
  data?: Record<string, unknown>;
  error?: string;
}

interface RpcExtensionUiRequest {
  type: 'extension_ui_request';
  id: string;
  method: string;
  title?: string;
  message?: string;
  statusKey?: string;
  statusText?: string;
}

interface PiAssistantMessage {
  role: 'assistant';
  content: unknown;
  stopReason?: string;
  errorMessage?: string;
  provider?: string;
  model?: string;
  usage?: unknown;
}

interface RunSingleSessionResult {
  stopReason: TurnResult['stopReason'];
  text: string;
  resumed: boolean;
}

/**
 * Execute one turn against the external `pi` CLI in `--mode rpc` with Quokka's approval-gate
 * extension loaded. If `sessionFile` is provided, attempts to resume that session; throws
 * `ResumeFailedError` only if opening the saved session fails before prompting so callers can
 * cleanly fall back to a fresh session with `priorSummaries`.
 */
class ResumeFailedError extends Error {}

async function runPiSession(
  config: Required<Pick<PiCliConfig, 'command' | 'args'>> &
    Pick<PiCliConfig, 'env' | 'startupTimeoutMs'>,
  turn: WorkerTurn,
  options: {
    gateExtPath: string;
    sessionDir: string;
    resumeSessionFile?: string;
  },
): Promise<RunSingleSessionResult> {
  mkdirSync(options.sessionDir, { recursive: true });
  const gateToken = randomBytes(16).toString('hex');
  const startupTimeoutMs = config.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
  let mcpToolsFile: string | undefined;
  if (turn.mcpGateway) {
    mcpToolsFile = join(options.sessionDir, `mcp-tools-${gateToken}.json`);
    writeFileSync(mcpToolsFile, JSON.stringify(turn.mcpGateway.tools), {
      encoding: 'utf8',
      mode: 0o600,
    });
  }
  const modelFlags = (() => {
    if (options.resumeSessionFile || !turn.model) return [];
    const { provider, model } = splitPiModel(turn.model);
    return [...(provider ? ['--provider', provider] : []), '--model', model];
  })();
  const thinkingFlags =
    !options.resumeSessionFile && turn.thinking ? ['--thinking', turn.thinking] : [];
  const cliArgs = [
    ...config.args,
    '--mode',
    'rpc',
    '--session-dir',
    options.sessionDir,
    ...(options.resumeSessionFile ? ['--session', options.resumeSessionFile] : []),
    ...modelFlags,
    ...thinkingFlags,
    '-e',
    options.gateExtPath,
  ];
  const child = spawnCli(config.command, cliArgs, {
    cwd: turn.cwd,
    env: {
      ...(config.env ?? process.env),
      [PI_GATE_TOKEN_ENV]: gateToken,
      ...(turn.readOnly ? { [PI_READONLY_INSPECT_ENV]: '1' } : {}),
      ...(turn.mcpGateway && mcpToolsFile
        ? {
            [PI_MCP_URL_ENV]: turn.mcpGateway.url,
            [PI_MCP_TOKEN_ENV]: turn.mcpGateway.token,
            [PI_MCP_TOOLS_FILE_ENV]: mcpToolsFile,
          }
        : {}),
    },
  });
  const untrackPid =
    child.pid !== undefined ? turn.trackPid?.(child.pid, config.command) : undefined;
  child.once('error', () => untrackPid?.());
  child.once('exit', () => untrackPid?.());

  const endProcess = () => {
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
      turn.onWireFrame?.({
        dir: 'stderr',
        type: 'stderr',
        data: text,
        deltaKey: 'stderr',
        deltaText: text,
      });
    }
  });

  const writeRecord = (record: Record<string, unknown>) => {
    if (child.stdin.destroyed || !child.stdin.writable) return;
    if (turn.onWireFrame) {
      const type = typeof record['type'] === 'string' ? record['type'] : 'rpc';
      turn.onWireFrame({ dir: 'out', type, data: record });
    }
    try {
      child.stdin.write(`${JSON.stringify(record)}\n`);
    } catch {
      // Child closed stdin concurrently; exit handler will settle.
    }
  };

  let reqSeq = 0;
  const pendingRpc = new Map<
    string,
    { resolve: (res: RpcResponse) => void; reject: (err: Error) => void }
  >();
  const sendRpc = (command: Record<string, unknown>, timeoutMs = startupTimeoutMs) => {
    const id = `qk-${++reqSeq}`;
    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
        const diag = classifyWorkerFailure(stderr, { timedOut: true });
        turn.onDiagnostics?.({
          ...(diag.category !== 'unknown' ? { failureCategory: diag.category } : {}),
          ...(diag.detail ? { stderrTail: diag.detail } : {}),
        });
        const detail = formatWorkerDiagnostic(
          diag.category,
          diag.detail || `pi RPC command ${String(command['type'])} timed out`,
        );
        reject(new Error(detail));
      }, timeoutMs);
      timer.unref();
      pendingRpc.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      writeRecord({ id, ...command });
    });
  };

  let gateReady = false;
  let prompted = false;
  let lastAssistant: PiAssistantMessage | undefined;
  let lastAssistantText = '';
  let messageSeq = 0;
  const mcpToolNames = new Set((turn.mcpGateway?.tools ?? []).map((tool) => tool.name));
  const pendingAudit = new Map<string, Allowed>();
  const deniedTools = new Set<string>();
  const stepTitles = new Map<string, string>();
  const toolArgs = new Map<string, Record<string, unknown>>();
  const gateTasks = new Set<Promise<void>>();

  let settleRun!: (result: { aborted: boolean }) => void;
  let rejectRun!: (err: Error) => void;
  const settled = new Promise<{ aborted: boolean }>((resolve, reject) => {
    settleRun = resolve;
    rejectRun = reject;
  });
  settled.catch(() => {});

  const failPending = (err: Error) => {
    for (const p of pendingRpc.values()) p.reject(err);
    pendingRpc.clear();
    rejectRun(err);
  };

  child.once('error', (err) => {
    failPending(
      new Error(t('worker.notStarted', { command: config.command, detail: err.message })),
    );
  });
  child.once('exit', (code) => {
    if (turn.signal.aborted) {
      settleRun({ aborted: true });
      for (const p of pendingRpc.values()) p.reject(new Error('aborted'));
      pendingRpc.clear();
      return;
    }
    const diag = classifyWorkerFailure(stderr);
    if (diag.detail || diag.category !== 'unknown') {
      turn.onDiagnostics?.({
        ...(diag.category !== 'unknown' ? { failureCategory: diag.category } : {}),
        ...(diag.detail ? { stderrTail: diag.detail } : {}),
      });
    }
    const detail = formatWorkerDiagnostic(diag.category, diag.detail);
    const err =
      options.resumeSessionFile && !prompted
        ? new ResumeFailedError(detail || `exit ${String(code)}`)
        : new Error(t('worker.exited', { code: String(code), detail }));
    failPending(err);
  });

  const handleGateRequest = async (req: RpcExtensionUiRequest) => {
    let toolCallId = '';
    let toolName = '';
    let input: Record<string, unknown> = {};
    let callCwd = turn.cwd;
    try {
      const parsed = JSON.parse(req.message ?? '{}') as Record<string, unknown>;
      toolCallId = typeof parsed['toolCallId'] === 'string' ? parsed['toolCallId'] : '';
      toolName = typeof parsed['toolName'] === 'string' ? parsed['toolName'] : '';
      if (parsed['input'] && typeof parsed['input'] === 'object') {
        input = parsed['input'] as Record<string, unknown>;
      }
      if (typeof parsed['cwd'] === 'string' && parsed['cwd']) {
        callCwd = parsed['cwd'];
      }
    } catch {
      writeRecord({ type: 'extension_ui_response', id: req.id, confirmed: false });
      return;
    }

    const action = piToolToOperation(toolName, input, {
      workspace: turn.cwd,
      ...(turn.branch ? { branch: turn.branch } : {}),
    });
    // Also ensure cwd wasn't shifted outside workspace unexpectedly.
    if (callCwd && !inside(turn.cwd, callCwd)) {
      action.boundary = 'outside';
      if (action.tool === 'pi.bash' || action.tool === 'pi.powershell') {
        action.reasonCode = 'worker_command_outside';
        action.why = reasonShortText('worker_command_outside');
      } else if (action.effect === 'read-only') {
        action.reasonCode = 'worker_read_outside';
        action.why = t('worker.why.readOutside');
      } else if (
        action.effect === 'local-write' &&
        action.reasonCode !== 'worker_protected_write'
      ) {
        action.reasonCode = 'worker_write_outside';
        action.why = reasonShortText('worker_write_outside');
      }
    }
    const stepId = toolCallId || `pi-gate:${req.id}`;
    const stepTitle = formatPiStepTitle(toolName, input, turn.cwd);
    stepTitles.set(stepId, stepTitle);
    if (toolCallId && !toolArgs.has(toolCallId)) {
      toolArgs.set(toolCallId, input);
    }
    const category = piToolCategory(toolName, mcpToolNames);
    turn.step({
      id: stepId,
      kind: 'tool',
      ...(category ? { category } : {}),
      title: stepTitle,
      status: 'running',
      detail: cut(action.preview, STEP_DETAIL_MAX),
    });

    let allowed: Allowed | undefined;
    try {
      allowed = await turn.ask(action);
    } catch {
      allowed = undefined;
    }
    if (allowed) {
      if (toolCallId) pendingAudit.set(toolCallId, allowed);
      else allowed.settle('done');
      writeRecord({ type: 'extension_ui_response', id: req.id, confirmed: true });
    } else {
      if (toolCallId) {
        deniedTools.add(toolCallId);
      } else {
        turn.step({
          id: stepId,
          kind: 'tool',
          title: stepTitle,
          status: 'failed',
          detail: t('piWorker.notAllowed'),
        });
      }
      writeRecord({ type: 'extension_ui_response', id: req.id, confirmed: false });
    }
  };

  const handleRecord = (record: Record<string, unknown>) => {
    const type = record['type'];
    if (type === 'response') {
      const res = record as unknown as RpcResponse;
      if (res.id && pendingRpc.has(res.id)) {
        const entry = pendingRpc.get(res.id)!;
        pendingRpc.delete(res.id);
        entry.resolve(res);
      }
      return;
    }
    if (type === 'extension_ui_request') {
      const req = record as unknown as RpcExtensionUiRequest;
      if (
        req.method === 'setStatus' &&
        req.statusKey === PI_GATE_STATUS_KEY &&
        req.statusText === gateToken
      ) {
        gateReady = true;
        return;
      }
      if (req.method === 'confirm' && req.title === gateToken) {
        const task = handleGateRequest(req).finally(() => gateTasks.delete(task));
        gateTasks.add(task);
        return;
      }
      // Dismiss any non-gate dialog from third-party extensions so the headless worker never hangs.
      if (
        req.method === 'select' ||
        req.method === 'confirm' ||
        req.method === 'input' ||
        req.method === 'editor'
      ) {
        writeRecord({ type: 'extension_ui_response', id: req.id, cancelled: true });
      }
      return;
    }
    if (!prompted) return;
    if (type === 'tool_execution_start') {
      const toolCallId = asString(record['toolCallId']);
      const toolName = asString(record['toolName']) ?? '';
      const args =
        record['args'] && typeof record['args'] === 'object'
          ? (record['args'] as Record<string, unknown>)
          : {};
      if (toolCallId) {
        const title = formatPiStepTitle(toolName, args, turn.cwd);
        const category = piToolCategory(toolName, mcpToolNames);
        stepTitles.set(toolCallId, title);
        toolArgs.set(toolCallId, args);
        turn.step({
          id: toolCallId,
          kind: 'tool',
          ...(category ? { category } : {}),
          title,
          status: 'running',
        });
      }
      return;
    }
    if (type === 'tool_execution_update') {
      const toolCallId = asString(record['toolCallId']);
      const partial = record['partialResult'] as { content?: unknown } | undefined;
      const chunk = extractTextFromContent(partial?.content);
      if (toolCallId && chunk) {
        turn.onDelta?.({ itemId: toolCallId, kind: 'tool_output', delta: chunk });
      }
      return;
    }
    if (type === 'message_update') {
      const ev = record['assistantMessageEvent'] as Record<string, unknown> | undefined;
      const evType = asString(ev?.['type']);
      const delta = typeof ev?.['delta'] === 'string' ? ev['delta'] : '';
      if (delta && evType === 'text_delta') {
        turn.onDelta?.({ itemId: `pi-text:${messageSeq}`, kind: 'text', delta });
      } else if (delta && evType === 'thinking_delta') {
        turn.onDelta?.({ itemId: `pi-thought:${messageSeq}`, kind: 'thought', delta });
      }
      return;
    }
    if (type === 'tool_execution_end') {
      const toolCallId = asString(record['toolCallId']);
      const toolName = asString(record['toolName']) ?? '';
      const isError = record['isError'] === true;
      const result = record['result'] as { content?: unknown } | undefined;
      const output = extractTextFromContent(result?.content);
      if (toolCallId) {
        const wasDenied = deniedTools.has(toolCallId);
        deniedTools.delete(toolCallId);
        const args = toolArgs.get(toolCallId) ?? {};
        toolArgs.delete(toolCallId);
        if (!isError && !wasDenied) {
          const observed = extractObservedSourcesFromTool(toolName, args, turn.cwd);
          if (observed.length > 0) turn.onSources?.(observed);
        }
        const title = stepTitles.get(toolCallId) ?? formatPiStepTitle(toolName, {}, turn.cwd);
        stepTitles.delete(toolCallId);
        const detail = wasDenied
          ? t('piWorker.notAllowed')
          : output
            ? cut(output, STEP_DETAIL_MAX)
            : undefined;
        const category = piToolCategory(toolName, mcpToolNames);
        turn.step({
          id: toolCallId,
          kind: 'tool',
          ...(category ? { category } : {}),
          title,
          status: isError || wasDenied ? 'failed' : 'done',
          ...(detail ? { detail } : {}),
        });
        const audit = pendingAudit.get(toolCallId);
        if (audit) {
          pendingAudit.delete(toolCallId);
          audit.settle(isError ? 'failed' : 'done', isError ? detail : undefined);
        } else if (!wasDenied && !mcpToolNames.has(toolName)) {
          const op = piToolToOperation(toolName, args, {
            workspace: turn.cwd,
            ...(turn.branch ? { branch: turn.branch } : {}),
          });
          turn.recordWorkspaceAudit?.({
            tool: op.tool,
            effect:
              toolName === 'bash' && isReadOnlyShellCommand(asString(args['command']) ?? '')
                ? 'read-only'
                : op.effect,
            what: op.what,
            where: op.where,
            outcome: isError ? 'failed' : 'done',
            ...(isError && detail ? { detail } : {}),
            ...(op.scope ? { scope: op.scope } : {}),
            reversible: op.reversible,
            reasonCode:
              op.boundary === 'inside' && (op.effect === 'read-only' || op.effect === 'local-write')
                ? 'auto_allowed_workspace'
                : 'auto_allowed_worker_autonomous',
          });
        }
      }
      return;
    }
    if (type === 'message_end' || type === 'turn_end') {
      const msg = record['message'] as PiAssistantMessage | undefined;
      if (msg && msg.role === 'assistant') {
        lastAssistant = msg;
        const text = extractTextFromContent(msg.content);
        if (text) lastAssistantText = text;
        if (type === 'message_end') {
          const seq = messageSeq++;
          const thinking = extractThinkingFromContent(msg.content);
          if (thinking) {
            turn.step({
              id: `pi-thought:${seq}`,
              kind: 'thought',
              title: t('task.session.thoughtTitle'),
              status: 'done',
              detail: thinking,
            });
          }
          if (text) {
            turn.step({
              id: `pi-text:${seq}`,
              kind: 'text',
              title: '',
              status: 'done',
              detail: text,
            });
          }
        }
        // Record usage only on `turn_end` (pi emits both `message_end` and `turn_end` for each
        // assistant turn, so reading both would double-count).
        if (type === 'turn_end') {
          const usage = normalizePiUsage(msg.usage);
          if (usage) {
            turn.onUsage?.({
              ...(asString(msg.provider) ? { provider: asString(msg.provider)! } : {}),
              ...(asString(msg.model) ? { model: asString(msg.model)! } : {}),
              input: usage.input,
              output: usage.output,
              cacheRead: usage.cacheRead,
              cacheWrite: usage.cacheWrite,
              total: usage.total,
              calls: usage.calls,
            });
          }
        }
      }
      return;
    }
    if (type === 'agent_settled') {
      settleRun({ aborted: record['aborted'] === true });
      return;
    }
  };

  // Strict LF-only JSONL framing (docs/rpc.md: never use readline, which splits on U+2028/U+2029).
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  const flushLine = (raw: string) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line.trim()) return;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === 'object') {
        const rec = parsed as Record<string, unknown>;
        if (turn.onWireFrame) {
          const type = typeof rec['type'] === 'string' ? rec['type'] : 'event';
          if (type === 'message_update') {
            const ev = rec['assistantMessageEvent'] as Record<string, unknown> | undefined;
            const evType = typeof ev?.['type'] === 'string' ? ev['type'] : '';
            const deltaText = typeof ev?.['delta'] === 'string' ? ev['delta'] : undefined;
            if (
              deltaText !== undefined &&
              (evType === 'text_delta' || evType === 'thinking_delta')
            ) {
              turn.onWireFrame({
                dir: 'in',
                type: `message_update:${evType}`,
                data: rec,
                deltaKey: `${evType}:${String(ev?.['contentIndex'] ?? '')}`,
                deltaText,
              });
            } else {
              turn.onWireFrame({
                dir: 'in',
                type: evType ? `message_update:${evType}` : type,
                data: rec,
              });
            }
          } else {
            turn.onWireFrame({ dir: 'in', type, data: rec });
          }
        }
        handleRecord(rec);
      }
    } catch {
      // Ignore non-JSON noise on stdout if any third-party extension prints accidentally.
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

  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => {
    writeRecord({ type: 'abort' });
    killTimer ??= setTimeout(endProcess, CANCEL_GRACE_MS);
    killTimer.unref();
  };
  if (turn.signal.aborted) onAbort();
  turn.signal.addEventListener('abort', onAbort, { once: true });

  try {
    if (turn.signal.aborted) {
      return { stopReason: 'cancelled', text: '', resumed: false };
    }
    let stateRes: RpcResponse;
    try {
      stateRes = await sendRpc({ type: 'get_state' });
    } catch (err) {
      if (turn.signal.aborted) return { stopReason: 'cancelled', text: '', resumed: false };
      throw err;
    }
    if (!stateRes.success) {
      const msg = stateRes.error ?? 'get_state failed';
      if (options.resumeSessionFile) throw new ResumeFailedError(msg);
      throw new Error(msg);
    }
    if (!gateReady) {
      throw new Error(t('piWorker.gateNotLoaded'));
    }

    const stateData = stateRes.data ?? {};
    const sessionFile = asString(stateData['sessionFile']);
    if (sessionFile) turn.onSessionId?.(sessionFile);

    const messageCount =
      typeof stateData['messageCount'] === 'number' ? stateData['messageCount'] : 0;
    const resumed = Boolean(options.resumeSessionFile && turn.followUpPrompt && messageCount > 0);
    if (options.resumeSessionFile && !resumed) {
      throw new ResumeFailedError('session had no prior messages');
    }
    turn.onSessionState?.(resumed ? 'resumed' : 'fresh');

    const modelObj = stateData['model'] as
      { provider?: unknown; id?: unknown; input?: unknown } | undefined;
    let currentProvider = asString(modelObj?.provider);
    let currentModelId = asString(modelObj?.id);
    let currentThinking = asString(stateData['thinkingLevel']);
    let supportsVision = Array.isArray(modelObj?.input) && modelObj.input.includes('image');

    if (resumed && turn.model) {
      const target = splitPiModel(turn.model);
      const currentFull =
        currentProvider && currentModelId ? `${currentProvider}/${currentModelId}` : currentModelId;
      if (
        target.model !== currentModelId ||
        (target.provider && target.provider !== currentProvider)
      ) {
        if (target.provider) {
          const setRes = await sendRpc(
            { type: 'set_model', provider: target.provider, modelId: target.model },
            STARTUP_TIMEOUT_MS,
          ).catch(() => undefined);
          if (setRes?.success) {
            currentProvider = target.provider;
            currentModelId = target.model;
            const nextModel = setRes.data as { input?: unknown } | undefined;
            if (Array.isArray(nextModel?.input)) {
              supportsVision = nextModel.input.includes('image');
            }
          }
        } else if (turn.model !== currentFull) {
          currentModelId = target.model;
        }
      }
    }
    if (resumed && turn.thinking && turn.thinking !== currentThinking) {
      const setThink = await sendRpc(
        { type: 'set_thinking_level', level: turn.thinking },
        STARTUP_TIMEOUT_MS,
      ).catch(() => undefined);
      if (setThink?.success) {
        currentThinking = turn.thinking;
      }
    }

    const effectiveModel =
      currentProvider && currentModelId
        ? `${currentProvider}/${currentModelId}`
        : (currentModelId ?? turn.model);
    const effectiveThinking = currentThinking ?? turn.thinking;
    if (effectiveModel || effectiveThinking) {
      turn.onRuntimeMeta?.({
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(effectiveThinking ? { thinking: effectiveThinking } : {}),
      });
    }

    const promptMessage = resumed ? turn.followUpPrompt! : turn.prompt;
    const turnImages = resumed ? turn.followUpImages : turn.images;
    const images =
      supportsVision && turnImages && turnImages.length > 0
        ? turnImages.map((img) => ({
            type: 'image' as const,
            data: img.bytes.toString('base64'),
            mimeType: img.mimeType,
          }))
        : undefined;

    prompted = true;
    const promptRes = await sendRpc(
      {
        type: 'prompt',
        message: promptMessage,
        ...(images ? { images } : {}),
      },
      STARTUP_TIMEOUT_MS,
    );
    if (!promptRes.success) {
      throw new Error(redact(promptRes.error ?? t('piWorker.noReply')));
    }

    const disposition = asString(promptRes.data?.['disposition']);
    let outcome = { aborted: false };
    if (disposition !== 'handled') {
      outcome = await settled;
    }

    // Wait briefly for any in-flight gate handler to finish writing before closing stdin.
    if (gateTasks.size > 0) {
      await Promise.allSettled([...gateTasks]);
    }

    const partialText =
      (lastAssistant ? extractTextFromContent(lastAssistant.content) : '') || lastAssistantText;
    if (turn.signal.aborted || outcome.aborted) {
      return { stopReason: 'cancelled', text: partialText, resumed };
    }
    if (lastAssistant?.stopReason === 'error') {
      throw new Error(redact(lastAssistant.errorMessage ?? t('piWorker.noReply')));
    }
    if (lastAssistant?.stopReason === 'aborted') {
      return { stopReason: 'cancelled', text: partialText, resumed };
    }

    let finalText = partialText;
    if (!finalText) {
      const lastRes = await sendRpc({ type: 'get_last_assistant_text' }, 5000).catch(
        () => undefined,
      );
      const fetched = asString(lastRes?.data?.['text']);
      if (fetched) finalText = fetched;
    }

    // Request orderly shutdown so pi flushes its session file cleanly.
    if (!child.stdin.destroyed) {
      try {
        child.stdin.end();
      } catch {
        // Ignore.
      }
    }
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      const tmr = setTimeout(() => {
        endProcess();
        resolve();
      }, 2000);
      tmr.unref();
      child.once('exit', () => {
        clearTimeout(tmr);
        resolve();
      });
    });

    return {
      stopReason: lastAssistant?.stopReason === 'length' ? 'max_tokens' : 'end_turn',
      text: finalText,
      resumed,
    };
  } finally {
    if (killTimer) clearTimeout(killTimer);
    turn.signal.removeEventListener('abort', onAbort);
    for (const audit of pendingAudit.values()) audit.settle('failed', 'worker exited');
    pendingAudit.clear();
    endProcess();
    if (mcpToolsFile) {
      try {
        rmSync(mcpToolsFile, { force: true });
      } catch {
        // Best effort cleanup of ephemeral MCP tool schema file.
      }
    }
  }
}

/**
 * Run one turn using the external `pi` CLI. Attempts to resume `turn.sessionId` (session file
 * path) when continuing a task with a follow-up prompt; throws `SessionResumeError` if the saved
 * session is missing or cannot be resumed so TaskRunner never silently drops context.
 */
export async function runPiTurn(config: PiCliConfig, turn: WorkerTurn): Promise<TurnResult> {
  const command = config.command ?? 'pi';
  const args = config.args ?? [];
  const baseRoot = config.stateRoot ?? join(tmpdir(), 'quokka-pi');
  const gateExtPath = ensurePiGateExtension(join(baseRoot, 'runtime'));
  const sessionDir = join(baseRoot, 'sessions', 'pi', turn.taskId);
  const sessionConfig = {
    command,
    args,
    ...(config.env ? { env: config.env } : {}),
    ...(config.startupTimeoutMs === undefined ? {} : { startupTimeoutMs: config.startupTimeoutMs }),
  };

  const wantsResume = Boolean(turn.sessionId && turn.followUpPrompt);
  if (wantsResume) {
    if (!existsSync(turn.sessionId!)) {
      throw new SessionResumeError(`session file missing: ${turn.sessionId}`);
    }
    try {
      const resumed = await runPiSession(sessionConfig, turn, {
        gateExtPath,
        sessionDir,
        resumeSessionFile: turn.sessionId!,
      });
      return { stopReason: resumed.stopReason, text: resumed.text };
    } catch (err) {
      if (err instanceof ResumeFailedError && !turn.signal.aborted) {
        throw new SessionResumeError(err.message);
      }
      throw err;
    }
  }

  const fresh = await runPiSession(sessionConfig, turn, { gateExtPath, sessionDir });
  return { stopReason: fresh.stopReason, text: fresh.text };
}

const PI_PROVIDER_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'AZURE_OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'OPENROUTER_API_KEY',
  'DEEPSEEK_API_KEY',
  'GROQ_API_KEY',
  'CEREBRAS_API_KEY',
  'XAI_API_KEY',
  'FIREWORKS_API_KEY',
  'TOGETHER_API_KEY',
  'BASETEN_API_KEY',
  'AI_GATEWAY_API_KEY',
  'ZAI_API_KEY',
  'ZAI_CODING_CN_API_KEY',
  'MISTRAL_API_KEY',
  'MINIMAX_API_KEY',
  'MOONSHOT_API_KEY',
  'OPENCODE_API_KEY',
  'KIMI_API_KEY',
  'META_API_KEY',
  'NVIDIA_API_KEY',
  'ANT_LING_API_KEY',
  'CLOUDFLARE_API_KEY',
  'QWEN_TOKEN_PLAN_TEAM_API_KEY',
  'QWEN_TOKEN_PLAN_TEAM_CN_API_KEY',
  'QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY',
  'QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY',
  'XIAOMI_API_KEY',
  'XIAOMI_TOKEN_PLAN_CN_API_KEY',
  'XIAOMI_TOKEN_PLAN_AMS_API_KEY',
  'XIAOMI_TOKEN_PLAN_SGP_API_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_BEARER_TOKEN_BEDROCK',
  'AWS_PROFILE',
] as const;

function readJsonObject(filePath: string): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Lightweight, synchronous check for whether the user's local `pi` installation has credentials,
 * custom models, default model settings, or a provider API key env var configured. Avoids spawning
 * a subprocess while checking availability.
 */
export function hasPiLocalConfig(env: NodeJS.ProcessEnv = process.env): boolean {
  for (const key of PI_PROVIDER_ENV_KEYS) {
    if (env[key]?.trim()) return true;
  }
  const home =
    env['USERPROFILE']?.trim() ||
    env['HOME']?.trim() ||
    (env === process.env ? homedir() : undefined);
  const agentDir =
    env['PI_CODING_AGENT_DIR']?.trim() || (home ? join(home, '.pi', 'agent') : undefined);
  if (!agentDir || !existsSync(agentDir)) return false;

  const auth = readJsonObject(join(agentDir, 'auth.json'));
  if (auth && Object.keys(auth).length > 0) return true;

  const models = readJsonObject(join(agentDir, 'models.json'));
  if (models) {
    const providers = models['providers'];
    if (providers && typeof providers === 'object' && Object.keys(providers).length > 0)
      return true;
    if (Object.keys(models).length > 0 && providers === undefined) return true;
  }

  const settings = readJsonObject(join(agentDir, 'settings.json'));
  if (settings) {
    if (asString(settings['defaultProvider']) || asString(settings['defaultModel'])) return true;
  }
  return false;
}

/** Probe available models and thinking levels from the user's installed `pi` CLI. */
export async function listPiModels(
  config: PiCliConfig = {},
  options: { signal?: AbortSignal } = {},
): Promise<WorkerModelCatalog> {
  const name = config.name ?? 'pi';
  const command = config.command ?? 'pi';
  const cliArgs = [...(config.args ?? []), '--mode', 'rpc', '--no-session'];
  const child = spawnCli(command, cliArgs, {
    cwd: process.cwd(),
    ...(config.env ? { env: config.env } : {}),
  });

  const endProcess = () => {
    if (child.pid === undefined) return;
    if (process.platform === 'win32' && (child.exitCode !== null || child.signalCode !== null))
      return;
    killTree(child.pid);
  };

  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-4000);
  });

  const pendingRpc = new Map<
    string,
    { resolve: (res: RpcResponse) => void; reject: (err: Error) => void }
  >();
  let reqSeq = 0;
  const sendRpc = (cmd: Record<string, unknown>, timeoutMs = PROBE_TIMEOUT_MS) => {
    const id = `qk-probe-${++reqSeq}`;
    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
        reject(new Error(`pi RPC ${String(cmd['type'])} timed out`));
      }, timeoutMs);
      timer.unref();
      pendingRpc.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      if (!child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(`${JSON.stringify({ id, ...cmd })}\n`);
      }
    });
  };

  const failAll = (err: Error) => {
    for (const p of pendingRpc.values()) p.reject(err);
    pendingRpc.clear();
  };
  child.once('error', (err) => failAll(err));
  child.once('exit', (code) => {
    const last = stderr.trim().split('\n').at(-1) ?? '';
    failAll(new Error(last || `pi exited with code ${String(code)}`));
  });

  const decoder = new StringDecoder('utf8');
  let buffer = '';
  const flushLine = (raw: string) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line.trim()) return;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (parsed['type'] === 'response') {
        const res = parsed as unknown as RpcResponse;
        if (res.id && pendingRpc.has(res.id)) {
          const entry = pendingRpc.get(res.id)!;
          pendingRpc.delete(res.id);
          entry.resolve(res);
        }
      }
    } catch {
      // Ignore non-JSON lines.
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

  const onAbort = () => endProcess();
  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const [stateRes, availRes] = await Promise.all([
      sendRpc({ type: 'get_state' }),
      sendRpc({ type: 'get_available_models' }),
    ]);

    const stateData = stateRes.success ? (stateRes.data ?? {}) : {};
    const stateModel = stateData['model'] as { provider?: unknown; id?: unknown } | undefined;
    const stateProvider = asString(stateModel?.provider);
    const stateModelId = asString(stateModel?.id);
    const currentModel =
      stateProvider && stateModelId ? `${stateProvider}/${stateModelId}` : stateModelId;
    const currentThinking = asString(stateData['thinkingLevel']);

    const rawModels =
      availRes.success && Array.isArray(availRes.data?.['models'])
        ? (availRes.data!['models'] as unknown[])
        : [];
    const seen = new Set<string>();
    const models: WorkerModelChoice[] = [];
    for (const raw of rawModels) {
      if (!raw || typeof raw !== 'object') continue;
      const entry = raw as Record<string, unknown>;
      const modelId = asString(entry['id']);
      if (!modelId) continue;
      const provider = asString(entry['provider']);
      const fullId = provider ? `${provider}/${modelId}` : modelId;
      if (seen.has(fullId)) continue;
      seen.add(fullId);
      const displayName = asString(entry['name']) ?? modelId;
      const thinking = piThinkingLevels(entry);
      const input = Array.isArray(entry['input']) ? entry['input'] : [];
      models.push({
        id: fullId,
        name: displayName,
        ...(provider ? { provider } : {}),
        thinking,
        ...(fullId === currentModel ? { isDefault: true } : {}),
        ...(input.length > 0 ? { vision: input.includes('image') } : {}),
      });
    }

    return {
      runtime: name,
      supported: true,
      ...(currentModel ? { currentModel } : {}),
      ...(currentThinking ? { currentThinking } : {}),
      models,
    };
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    if (!child.stdin.destroyed) {
      try {
        child.stdin.end();
      } catch {
        // Ignore.
      }
    }
    endProcess();
  }
}

/** External `pi` CLI as a Quokka `WorkerRuntime`. */
export function piCliRuntime(
  config: PiCliConfig = {},
  runTurn: typeof runPiTurn = runPiTurn,
  probeModels: typeof listPiModels = listPiModels,
  deps: {
    version?: (options?: { signal?: AbortSignal }) => Promise<string | undefined>;
    update?: (options?: { signal?: AbortSignal }) => Promise<WorkerUpdateRun>;
  } = {},
): WorkerRuntime {
  const name = config.name ?? 'pi';
  const command = config.command ?? 'pi';
  const realCli = runTurn === runPiTurn;
  const unavailable = (): string | undefined => {
    if (config.available) return config.available() ? undefined : t('piWorker.notInstalled');
    if (!realCli) return undefined;
    const env = config.env ?? process.env;
    if (!findCommand(command, env)) return t('piWorker.notInstalled');
    if (!hasPiLocalConfig(env)) return t('piWorker.notConfigured');
    return undefined;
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
          runCliUpdate(command, [...(config.args ?? []), 'update', '--self', '--no-approve'], {
            ...(config.env ? { env: config.env } : {}),
            ...(options?.signal ? { signal: options.signal } : {}),
          })
      : undefined);
  return {
    name,
    isolation: 'host',
    writeGuard: 'detect',
    approvalModes: () => [],
    briefProfile: { hasSystemPrompt: false, hasNativePlan: false },
    unavailable,
    ...(version ? { version } : {}),
    ...(update ? { update } : {}),
    listModels: (options) => probeModels(config, options),
    run: (turn) => runTurn(config, turn),
  };
}
