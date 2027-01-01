// External Claude Code CLI worker (PRODUCT 4, 5): runs the user's installed `claude` in print mode
// with streaming JSON on stdin and stdout, on the user's own sign-in. Claude Code decides what needs
// asking under the native mode picked in Settings → Workers; each request comes here as a
// `can_use_tool` message, becomes a once-only card, and is answered once. What it runs without
// asking is recorded in the audit trail.
//
// Print mode skips Claude Code's workspace trust question, and hooks in a repository's own
// `.claude/settings.json` then run as shell commands without asking anyone. So only the user's own
// settings are loaded (`--setting-sources user`), and the agent is told to read CLAUDE.md itself.
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { ToolKind } from '@agentclientprotocol/sdk';
import type {
  TaskStepCategory,
  WorkerApprovalModeChoice,
  WorkerModelCatalog,
  WorkerModelChoice,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { killTree } from '../platform/process.ts';
import { UserError } from '../shared/errors.ts';
import { redact } from '../shared/redact.ts';
import { findCommand, probeCliVersion, runCliUpdate, spawnCli } from './cli.ts';
import { autonomousAudit, toOperation, workspacePath, type WorkerContext } from './permissions.ts';
import { extractObservedSourcesFromTool } from './research.ts';
import {
  classifyWorkerFailure,
  DEFAULT_WORKER_STARTUP_TIMEOUT_MS,
  detectStartupGate,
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
const EXIT_GRACE_MS = 3000;
const PROBE_TIMEOUT_MS = 15_000;
const PREVIEW_MAX = 20_000;
const STEP_DETAIL_MAX = 4000;
const TITLE_MAX = 80;

const REPO_INSTRUCTIONS =
  "The repository's CLAUDE.md files are not loaded for you. If there is a CLAUDE.md or AGENTS.md at the root of the working directory, or in a folder you change, read it first and follow it.";

/** Tools that wait for someone at a terminal, or move the work out of the task's workspace. */
const UNAVAILABLE_TOOLS = ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'EnterWorktree'];

/** Set by a Claude Code session on its children; inherited, they make the CLI think it is nested. */
const NESTED_SESSION_ENV = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_SSE_PORT',
];

type Json = Record<string, unknown>;

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n…` : text);

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asObject(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : undefined;
}

function asObjects(value: unknown): Json[] {
  return Array.isArray(value)
    ? value.map(asObject).filter((item): item is Json => item !== undefined)
    : [];
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function shortLine(text: string): string {
  const first = text.split('\n')[0] ?? text;
  return first.length > TITLE_MAX ? `${first.slice(0, TITLE_MAX)}…` : first;
}

export interface ClaudeCliConfig {
  /** Runtime name shown in tasks, cards and Settings; `'claude'` by default. */
  name?: string;
  /** CLI executable to launch; `'claude'` by default. */
  command?: string;
  /** Extra arguments placed first (e.g. a test script path for Node). */
  args?: string[];
  /** Override environment for tests; inherits process.env by default. */
  env?: NodeJS.ProcessEnv;
  /** Override availability check for tests. */
  available?: () => boolean;
  /** Max time to wait for `system/init` before aborting a hung startup (default 45s). */
  startupTimeoutMs?: number;
}

export type ClaudeNativeApprovalMode = 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions';

export const CLAUDE_DEFAULT_APPROVAL_MODE: ClaudeNativeApprovalMode = 'acceptEdits';

export function claudeApprovalModes(): readonly WorkerApprovalModeChoice[] {
  return [
    {
      id: 'default',
      label: t('worker.mode.claude.default.label'),
      description: t('worker.mode.claude.default.desc'),
    },
    {
      id: 'acceptEdits',
      label: t('worker.mode.claude.acceptEdits.label'),
      description: t('worker.mode.claude.acceptEdits.desc'),
    },
    {
      id: 'auto',
      label: t('worker.mode.claude.auto.label'),
      description: t('worker.mode.claude.auto.desc'),
    },
    {
      id: 'bypassPermissions',
      label: t('worker.mode.claude.bypassPermissions.label'),
      description: t('worker.mode.claude.bypassPermissions.desc'),
    },
  ];
}

export function resolveClaudeMode(configured: string | undefined): ClaudeNativeApprovalMode {
  const id = configured?.trim();
  return id === 'default' || id === 'acceptEdits' || id === 'auto' || id === 'bypassPermissions'
    ? id
    : CLAUDE_DEFAULT_APPROVAL_MODE;
}

/** One `claude` process speaking newline-delimited JSON. */
interface ClaudeSession {
  send(message: Json): void;
  /** Let it finish by itself, then end it. */
  close(): Promise<void>;
  endNow(): void;
}

function openSession(
  config: ClaudeCliConfig,
  options: {
    cwd: string;
    args?: readonly string[];
    env?: NodeJS.ProcessEnv;
    trackPid?: WorkerTurn['trackPid'];
    onWireFrame?: WorkerTurn['onWireFrame'];
    onDiagnostics?: WorkerTurn['onDiagnostics'];
    onMessage: (message: Json) => void;
    onStderr?: (chunk: string, full: string) => void;
    onEnd: (error: Error) => void;
  },
): ClaudeSession {
  const command = config.command ?? 'claude';
  const env = { ...(config.env ?? process.env), ...options.env };
  for (const name of NESTED_SESSION_ENV) delete env[name];
  const child = spawnCli(
    command,
    [
      ...(config.args ?? []),
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--setting-sources',
      'user',
      ...(options.args ?? []),
    ],
    { cwd: options.cwd, env },
  );
  const untrackPid = child.pid !== undefined ? options.trackPid?.(child.pid, command) : undefined;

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
    options.onStderr?.(text, stderr);
  });

  const decoder = new StringDecoder('utf8');
  let buffer = '';
  const readLine = (line: string) => {
    if (!line.trim()) return;
    let message: Json | undefined;
    try {
      message = asObject(JSON.parse(line));
    } catch {
      return; // Not JSON: stray output.
    }
    if (message) {
      if (options.onWireFrame) {
        const type = asString(message['type']) ?? 'message';
        if (type === 'stream_event') {
          const ev = asObject(message['event']);
          const delta = ev?.['type'] === 'content_block_delta' ? asObject(ev['delta']) : undefined;
          const deltaText = asString(delta?.['text']) ?? asString(delta?.['thinking']);
          if (deltaText !== undefined) {
            const kind = asString(delta?.['type']) ?? 'delta';
            options.onWireFrame({
              dir: 'in',
              type: `stream_event:${kind}`,
              data: message,
              deltaKey: `${String(message['parent_tool_use_id'] ?? '')}:${String(ev?.['index'] ?? '')}:${kind}`,
              deltaText,
            });
          } else {
            options.onWireFrame({
              dir: 'in',
              type: `stream_event:${asString(ev?.['type']) ?? 'other'}`,
              data: message,
            });
          }
        } else {
          const subtype = asString(message['subtype']);
          options.onWireFrame({
            dir: 'in',
            type: subtype ? `${type}:${subtype}` : type,
            data: message,
          });
        }
      }
      options.onMessage(message);
    }
  };
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += decoder.write(chunk);
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      readLine(line);
    }
  });

  child.stdin.on('error', () => {}); // It exited while being written to; `close` below reports it.
  child.once('error', (err) => {
    untrackPid?.();
    options.onEnd(new Error(t('worker.notStarted', { command, detail: err.message })));
  });
  // `close` rather than `exit`: everything it printed has been read by then.
  const closed = new Promise<void>((resolve) => {
    child.once('error', () => resolve());
    child.once('close', (code) => {
      untrackPid?.();
      readLine(buffer + decoder.end());
      const diag = classifyWorkerFailure(stderr);
      if (diag.detail || diag.category !== 'unknown') {
        options.onDiagnostics?.({
          ...(diag.category !== 'unknown' ? { failureCategory: diag.category } : {}),
          ...(diag.detail ? { stderrTail: diag.detail } : {}),
        });
      }
      const detail = formatWorkerDiagnostic(diag.category, diag.detail);
      options.onEnd(new Error(t('worker.exited', { code: String(code), detail })));
      resolve();
    });
  });

  const endNow = () => {
    if (child.pid === undefined) return;
    if (process.platform === 'win32' && (child.exitCode !== null || child.signalCode !== null))
      return;
    killTree(child.pid);
  };

  return {
    send: (message) => {
      if (options.onWireFrame) {
        const type = asString(message['type']) ?? 'message';
        options.onWireFrame({ dir: 'out', type, data: message });
      }
      if (child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    close: async () => {
      if (child.stdin.writable) child.stdin.end();
      const timer = setTimeout(endNow, EXIT_GRACE_MS);
      await closed;
      clearTimeout(timer);
    },
    endNow,
  };
}

/** Read the models and effort levels `claude` offers, without sending a prompt. */
export async function listClaudeModels(
  config: ClaudeCliConfig = {},
  options: { signal?: AbortSignal; cwd?: string } = {},
): Promise<WorkerModelCatalog> {
  const id = randomUUID();
  let answer!: (response: Json) => void;
  let fail!: (error: Error) => void;
  const answered = new Promise<Json>((resolve, reject) => {
    answer = resolve;
    fail = reject;
  });
  const session = openSession(config, {
    cwd: options.cwd ?? process.cwd(),
    args: ['--strict-mcp-config', '--no-session-persistence'],
    onMessage: (message) => {
      const response = asObject(message['response']);
      if (message['type'] !== 'control_response' || response?.['request_id'] !== id) return;
      const payload = asObject(response['response']);
      if (payload) answer(payload);
      else fail(new Error(redact(asString(response['error']) ?? t('claudeWorker.noReply'))));
    },
    onEnd: (error) => fail(error),
  });
  const stop = () => {
    fail(new Error(t('claudeWorker.noReply')));
    session.endNow();
  };
  const timer = setTimeout(stop, PROBE_TIMEOUT_MS);
  options.signal?.addEventListener('abort', stop, { once: true });
  if (options.signal?.aborted) stop();
  try {
    session.send({
      type: 'control_request',
      request_id: id,
      request: { subtype: 'initialize', hooks: null },
    });
    const entries = asObjects((await answered)['models']);
    // "default" only stands for another model in the list, and Settings already offers
    // "follow the tool's default".
    const fallback = entries.find((entry) => entry['value'] === 'default');
    const models: WorkerModelChoice[] = entries.flatMap((entry) => {
      const value = asString(entry['value']);
      if (!value || entry === fallback) return [];
      const levels = entry['supportedEffortLevels'];
      return [
        {
          id: value,
          name: asString(entry['displayName']) ?? value,
          thinking: Array.isArray(levels)
            ? levels.filter((level): level is string => typeof level === 'string')
            : [],
          vision: true,
          ...(fallback && entry['resolvedModel'] === fallback['resolvedModel']
            ? { isDefault: true }
            : {}),
        },
      ];
    });
    const current = models.find((model) => model.isDefault);
    return {
      runtime: config.name ?? 'claude',
      supported: true,
      ...(current ? { currentModel: current.id } : {}),
      models,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', stop);
    await session.close();
  }
}

/** A Claude Code tool call, described the way the shared permission rules read one. */
interface ClaudeToolCall {
  name: string;
  input: Json;
  kind: ToolKind;
  category: TaskStepCategory | undefined;
  /** A short name for what it acts on: a path, a command, an address. */
  title: string;
  path?: string;
  mcp?: { server: string; tool: string };
}

const TOOL_KINDS: Record<string, { kind: ToolKind; category?: TaskStepCategory }> = {
  Bash: { kind: 'execute', category: 'command' },
  PowerShell: { kind: 'execute', category: 'command' },
  Read: { kind: 'read', category: 'read' },
  Glob: { kind: 'search', category: 'search' },
  Grep: { kind: 'search', category: 'search' },
  Edit: { kind: 'edit', category: 'edit' },
  Write: { kind: 'edit', category: 'edit' },
  NotebookEdit: { kind: 'edit', category: 'edit' },
  WebFetch: { kind: 'fetch', category: 'web' },
  WebSearch: { kind: 'fetch', category: 'web' },
  Agent: { kind: 'think' },
  Task: { kind: 'think' },
};

export function describeClaudeTool(name: string, input: Json, workspace: string): ClaudeToolCall {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) {
    const [server, tool] = [mcp[1]!, mcp[2]!];
    return {
      name,
      input,
      kind: 'other',
      category: 'mcp',
      title: `${server}/${tool}`,
      mcp: { server, tool },
    };
  }
  const known = TOOL_KINDS[name];
  const path =
    asString(input['file_path']) ?? asString(input['notebook_path']) ?? asString(input['path']);
  const title =
    asString(input['command']) ??
    asString(input['pattern']) ??
    asString(input['url']) ??
    asString(input['query']) ??
    (path && workspacePath(workspace, path)) ??
    asString(input['description']) ??
    name;
  return {
    name,
    input,
    kind: known?.kind ?? 'other',
    category: known?.category,
    title,
    ...(path ? { path } : {}),
  };
}

/** The call in the shape `permissions.ts` classifies. */
function acpCall(call: ClaudeToolCall) {
  return {
    kind: call.kind,
    title: call.title,
    rawInput: call.mcp
      ? { ServerName: call.mcp.server, ToolName: call.mcp.tool, Arguments: call.input }
      : call.kind === 'execute'
        ? { ...call.input, BypassSandbox: call.input['dangerouslyDisableSandbox'] === true }
        : call.input,
    locations: call.path ? [{ path: call.path }] : [],
  };
}

const claudeName = (name: string) => name.replace(/^acp\./, 'claude.');

/** The exact change a card shows for an edit; other tools keep the shared preview. */
function editPreview(call: ClaudeToolCall): string | undefined {
  if (call.kind !== 'edit') return undefined;
  const mark = (sign: string, text: string) => text.replace(/^/gm, `${sign} `);
  const before = asString(call.input['old_string']);
  const after =
    asString(call.input['new_string']) ??
    asString(call.input['content']) ??
    asString(call.input['new_source']);
  const lines = [
    call.path,
    ...(before ? [mark('-', before)] : []),
    ...(after ? [mark('+', after)] : []),
  ];
  return cut(lines.filter(Boolean).join('\n'), PREVIEW_MAX);
}

function toAction(call: ClaudeToolCall, context: WorkerContext): WorkerAction {
  const {
    taskId: _task,
    runtime: _runtime,
    actor: _actor,
    ...operation
  } = toOperation(
    { sessionId: '', options: [], toolCall: { toolCallId: '', ...acpCall(call) } },
    context,
  );
  const preview = editPreview(call);
  return {
    ...operation,
    tool: claudeName(operation.tool),
    ...(operation.scope ? { scope: claudeName(operation.scope) } : {}),
    ...(preview ? { preview } : {}),
    nativeApproval: true,
  };
}

function stepTitle(call: ClaudeToolCall): string {
  const title = shortLine(call.title);
  if (call.mcp) return t('worker.step.mcp', { title });
  if (call.name === 'WebSearch') return t('worker.step.search', { title });
  if (call.kind === 'execute') return t('worker.step.execute', { title });
  if (call.kind === 'read') return t('worker.step.read', { title });
  if (call.kind === 'search') return t('worker.step.search', { title });
  if (call.kind === 'edit') return t('worker.step.edit', { title });
  if (call.kind === 'fetch') return t('worker.step.fetch', { title });
  return t('worker.what.other', { title });
}

/** The text of a tool result, which is a string or a list of content blocks. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  return asObjects(content)
    .flatMap((block) => asString(block['text']) ?? [])
    .join('\n');
}

/** Run one turn through `claude -p`, sending every permission request to `turn.ask`. */
export async function runClaudeTurn(
  config: ClaudeCliConfig,
  turn: WorkerTurn,
): Promise<TurnResult> {
  if (turn.signal.aborted) return { stopReason: 'cancelled', text: '' };

  const mode = resolveClaudeMode(turn.workerApprovalMode);
  const resuming = Boolean(turn.sessionId && turn.followUpPrompt);
  const gateway = turn.mcpGateway;
  const context: WorkerContext = {
    taskId: turn.taskId,
    runtime: config.name ?? 'claude',
    workspace: turn.cwd,
    ...(turn.branch ? { branch: turn.branch } : {}),
  };

  const calls = new Map<string, ClaudeToolCall>();
  /** Calls the gate was asked about: allowed ones are settled, and refused ones never ran. */
  const asked = new Map<string, Allowed | undefined>();
  const asking = new Set<Promise<void>>();
  /** Content blocks seen per message, so a finished block replaces the draft that streamed it. */
  const blocksSeen = new Map<string, number>();
  let streaming = '';
  let lastText = '';
  let problem: string | undefined;
  let started = false;
  let mainSessionId: string | undefined;
  let effectiveModel = turn.model;
  let stderrSeen = '';
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  const clearStartupTimer = () => {
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = undefined;
    }
  };

  let finish!: (result: Json) => void;
  let fail!: (error: Error) => void;
  const finished = new Promise<Json>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  finished.catch(() => {});

  const answerPermission = async (requestId: string, request: Json) => {
    const id = asString(request['tool_use_id']);
    const input = asObject(request['input']) ?? {};
    const call = describeClaudeTool(asString(request['tool_name']) ?? '', input, turn.cwd);
    if (id) asked.set(id, undefined);
    const allowed = await turn.ask(toAction(call, context)).catch(() => undefined);
    if (allowed && id) asked.set(id, allowed);
    else allowed?.settle('done');
    session.send({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: requestId,
        response: allowed
          ? { behavior: 'allow', updatedInput: input }
          : { behavior: 'deny', message: 'The user did not allow this action.' },
      },
    });
  };

  const onInit = (message: Json) => {
    if (started) return;
    clearStartupTimer();
    const sessionId = asString(message['session_id']);
    // Resume honesty: if `--resume <id>` silently started a different session, abort before the
    // model executes a bare follow-up prompt without the task brief or prior history.
    if (resuming && sessionId && sessionId !== turn.sessionId) {
      session.endNow();
      fail(
        new SessionResumeError(
          `Claude started fresh session ${sessionId} instead of resuming ${turn.sessionId}`,
        ),
      );
      return;
    }
    started = true;
    mainSessionId = sessionId;
    turn.onSessionState?.(resuming ? 'resumed' : 'fresh');
    if (sessionId) turn.onSessionId?.(sessionId);
    effectiveModel ??= asString(message['model']);
    if (effectiveModel || turn.thinking)
      turn.onRuntimeMeta?.({
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(turn.thinking ? { thinking: turn.thinking } : {}),
      });
    // An account or model without a mode gets another one; say so instead of drifting quietly.
    const effective = asString(message['permissionMode']);
    if (effective && effective !== mode && !(mode === 'default' && effective === 'manual')) {
      turn.onDiagnostics?.({ modeDegraded: `requested=${mode}, effective=${effective}` });
      turn.recordWorkspaceAudit?.({
        tool: 'claude.mode_degraded',
        effect: 'read-only',
        what: t('worker.modeDegraded', { runtime: context.runtime, requested: mode, effective }),
        where: context.runtime,
        outcome: 'failed',
      });
    }
  };

  const onStream = (message: Json) => {
    if (message['parent_tool_use_id']) return; // A subagent's words are not the worker's reply.
    const event = asObject(message['event']) ?? {};
    if (event['type'] === 'message_start')
      streaming = asString(asObject(event['message'])?.['id']) ?? '';
    if (event['type'] !== 'content_block_delta') return;
    const delta = asObject(event['delta']) ?? {};
    const itemId = `${streaming}:${String(event['index'])}`;
    const text = asString(delta['text']);
    const thought = asString(delta['thinking']);
    if (text) turn.onDelta?.({ itemId, kind: 'text', delta: text });
    if (thought) turn.onDelta?.({ itemId, kind: 'thought', delta: thought });
  };

  const onAssistant = (message: Json) => {
    const body = asObject(message['message']) ?? {};
    const messageId = asString(body['id']) ?? randomUUID();
    const nested = Boolean(message['parent_tool_use_id']);
    if (!nested) problem = asString(message['error']) ?? problem;
    for (const block of asObjects(body['content'])) {
      const index = blocksSeen.get(messageId) ?? 0;
      blocksSeen.set(messageId, index + 1);
      const itemId = `${messageId}:${index}`;
      const text = asString(block['text'])?.trim();
      const thought = asString(block['thinking'])?.trim();
      if (block['type'] === 'text' && text && !nested && !message['error']) {
        lastText = text;
        turn.step({ id: itemId, kind: 'text', title: '', status: 'done', detail: text });
      } else if (block['type'] === 'thinking' && thought && !nested) {
        turn.step({
          id: itemId,
          kind: 'thought',
          title: t('task.session.thoughtTitle'),
          status: 'done',
          detail: thought,
        });
      } else if (block['type'] === 'tool_use') {
        const id = asString(block['id']);
        const name = asString(block['name']);
        // ToolSearch only loads other tools' definitions.
        if (!id || !name || name === 'ToolSearch') continue;
        const call = describeClaudeTool(name, asObject(block['input']) ?? {}, turn.cwd);
        calls.set(id, call);
        reportCall(id, call, 'running');
      }
    }
  };

  const reportCall = (
    id: string,
    call: ClaudeToolCall,
    status: 'running' | 'done' | 'failed',
    output?: string,
  ) => {
    const detail = output || asString(call.input['command']);
    turn.step({
      id,
      kind: 'tool',
      ...(call.category ? { category: call.category } : {}),
      title: stepTitle(call),
      status,
      ...(detail ? { detail: cut(detail, STEP_DETAIL_MAX) } : {}),
    });
  };

  const onToolResult = (block: Json) => {
    const id = asString(block['tool_use_id']);
    const call = id ? calls.get(id) : undefined;
    if (!id || !call) return;
    calls.delete(id);
    const failed = block['is_error'] === true;
    const output = resultText(block['content']).trim();
    reportCall(id, call, failed ? 'failed' : 'done', output);
    if (!failed) {
      const sources = extractObservedSourcesFromTool(
        call.mcp?.tool ?? call.name,
        call.input,
        turn.cwd,
        call.kind === 'read' || call.kind === 'fetch' ? { kind: call.kind } : {},
      );
      if (sources.length > 0) turn.onSources?.(sources);
    }
    if (asked.has(id)) {
      asked.get(id)?.settle(failed ? 'failed' : 'done', failed ? output : undefined);
      asked.delete(id);
      return;
    }
    // Quokka's own tools are recorded by the gateway that runs them.
    if (gateway && call.mcp?.server === gateway.name) return;
    if (call.kind !== 'execute' && call.kind !== 'edit' && !call.mcp) return;
    const audit = autonomousAudit(
      acpCall(call),
      { ...context, sandboxed: false },
      failed ? 'failed' : 'done',
      output,
    );
    turn.recordWorkspaceAudit?.({
      ...audit,
      tool: claudeName(audit.tool),
      scope: claudeName(audit.scope),
    });
  };

  const reportUsage = (result: Json) => {
    // `modelUsage` keeps counting across a resumed session, so it is never used here. Older
    // versions have only `usage`, which is this turn's own but leaves subagents out.
    const perModel = asObject(result['model_usage_since_last_result']);
    if (perModel) {
      for (const [model, raw] of Object.entries(perModel)) {
        const usage = asObject(raw) ?? {};
        turn.onUsage?.({
          provider: 'anthropic',
          model,
          input: count(usage['inputTokens']),
          output: count(usage['outputTokens']),
          cacheRead: count(usage['cacheReadInputTokens']),
          cacheWrite: count(usage['cacheCreationInputTokens']),
        });
      }
      return;
    }
    const usage = asObject(result['usage']);
    if (!usage) return;
    turn.onUsage?.({
      provider: 'anthropic',
      ...(effectiveModel ? { model: effectiveModel } : {}),
      input: count(usage['input_tokens']),
      output: count(usage['output_tokens']),
      cacheRead: count(usage['cache_read_input_tokens']),
      cacheWrite: count(usage['cache_creation_input_tokens']),
    });
  };

  const session = openSession(config, {
    cwd: turn.cwd,
    ...(turn.trackPid ? { trackPid: turn.trackPid } : {}),
    ...(turn.onWireFrame ? { onWireFrame: turn.onWireFrame } : {}),
    ...(turn.onDiagnostics ? { onDiagnostics: turn.onDiagnostics } : {}),
    args: [
      '--include-partial-messages',
      '--permission-prompt-tool',
      'stdio',
      '--permission-mode',
      mode,
      '--disallowedTools',
      UNAVAILABLE_TOOLS.join(','),
      '--append-system-prompt',
      REPO_INSTRUCTIONS,
      ...(turn.model ? ['--model', turn.model] : []),
      ...(turn.thinking ? ['--effort', turn.thinking] : []),
      ...(resuming ? ['--resume', turn.sessionId!] : []),
      ...(gateway
        ? [
            '--mcp-config',
            // The CLI fills in the token from the environment, so it never shows in a process list.
            JSON.stringify({
              mcpServers: {
                [gateway.name]: {
                  type: 'http',
                  url: gateway.url,
                  headers: { Authorization: 'Bearer ${QUOKKA_MCP_TOKEN}' },
                },
              },
            }),
            // Quokka's gateway asks by itself; asking here too would show two cards for one call.
            '--allowedTools',
            `mcp__${gateway.name}`,
          ]
        : []),
    ],
    ...(gateway ? { env: { QUOKKA_MCP_TOKEN: gateway.token } } : {}),
    onMessage: (message) => {
      const type = message['type'];
      if (type === 'system' && message['subtype'] === 'init') onInit(message);
      else if (type === 'stream_event') onStream(message);
      else if (type === 'assistant') onAssistant(message);
      else if (type === 'user') {
        for (const block of asObjects(asObject(message['message'])?.['content']))
          if (block['type'] === 'tool_result') onToolResult(block);
      } else if (type === 'result') {
        if (message['parent_tool_use_id']) return;
        const resultSessionId = asString(message['session_id']);
        if (mainSessionId && resultSessionId && resultSessionId !== mainSessionId) return;
        clearStartupTimer();
        finish(message);
      } else if (type === 'control_request') {
        const requestId = asString(message['request_id']);
        const request = asObject(message['request']);
        if (!requestId || !request) return;
        if (request['subtype'] !== 'can_use_tool') {
          session.send({
            type: 'control_response',
            response: { subtype: 'error', request_id: requestId, error: 'Not supported' },
          });
          return;
        }
        const answering = answerPermission(requestId, request).finally(() =>
          asking.delete(answering),
        );
        asking.add(answering);
      }
    },
    onStderr: (_chunk, full) => {
      stderrSeen = full;
      if (started) return;
      const gate = detectStartupGate(full);
      if (gate?.category === 'trust_gate') {
        clearStartupTimer();
        session.endNow();
        fail(new Error(formatWorkerDiagnostic(gate.category, gate.detail)));
      }
    },
    onEnd: (error) => {
      clearStartupTimer();
      fail(error);
    },
  });

  const startupTimeoutMs = config.startupTimeoutMs ?? DEFAULT_WORKER_STARTUP_TIMEOUT_MS;
  if (startupTimeoutMs > 0) {
    startupTimer = setTimeout(() => {
      if (started) return;
      session.endNow();
      const diag = classifyWorkerFailure(stderrSeen, { timedOut: true });
      turn.onDiagnostics?.({
        ...(diag.category !== 'unknown' ? { failureCategory: diag.category } : {}),
        ...(diag.detail ? { stderrTail: diag.detail } : {}),
      });
      const detail = formatWorkerDiagnostic(
        diag.category,
        diag.detail || 'Claude CLI timed out waiting to initialize',
      );
      fail(new Error(detail));
    }, startupTimeoutMs);
    startupTimer.unref();
  }

  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => {
    clearStartupTimer();
    session.send({
      type: 'control_request',
      request_id: randomUUID(),
      request: { subtype: 'interrupt' },
    });
    killTimer ??= setTimeout(() => session.endNow(), CANCEL_GRACE_MS);
  };
  turn.signal.addEventListener('abort', onAbort, { once: true });

  try {
    session.send({
      type: 'control_request',
      request_id: randomUUID(),
      request: { subtype: 'initialize', hooks: null },
    });
    const images = (resuming ? turn.followUpImages : turn.images) ?? [];
    session.send({
      type: 'user',
      session_id: '',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          ...images.map((image) => ({
            type: 'image',
            source: {
              type: 'base64',
              media_type: image.mimeType,
              data: image.bytes.toString('base64'),
            },
          })),
          { type: 'text', text: resuming ? turn.followUpPrompt! : turn.prompt },
        ],
      },
    });

    let result: Json;
    try {
      result = await finished;
    } catch (err) {
      if (turn.signal.aborted) return { stopReason: 'cancelled', text: lastText };
      if (err instanceof SessionResumeError) throw err;
      if (resuming && !started) throw new SessionResumeError((err as Error).message);
      throw err;
    }
    reportUsage(result);
    await Promise.allSettled([...asking]);

    if (turn.signal.aborted) return { stopReason: 'cancelled', text: lastText };
    const said = asString(result['result']);
    const errors = Array.isArray(result['errors']) ? result['errors'].join('; ') : '';
    if (resuming && !started) throw new SessionResumeError(redact(errors || said || ''));
    if (result['is_error'] === true) {
      if (problem === 'authentication_failed' || result['api_error'] === 'no_credential')
        throw new UserError(t('claudeWorker.notSignedIn'));
      if (problem === 'rate_limit' || problem === 'billing_error')
        throw new UserError(t('claudeWorker.limit', { detail: redact(said ?? problem) }));
    }
    if (result['subtype'] === 'error_max_turns')
      return { stopReason: 'max_turn_requests', text: lastText };
    if (result['stop_reason'] === 'refusal')
      return { stopReason: 'refusal', text: lastText || (said ?? '') };
    if (result['is_error'] === true || result['subtype'] !== 'success')
      throw new Error(redact(errors || said || t('claudeWorker.noReply')));
    return { stopReason: 'end_turn', text: lastText || (said ?? '') };
  } finally {
    clearStartupTimer();
    turn.signal.removeEventListener('abort', onAbort);
    await session.close();
    clearTimeout(killTimer);
    for (const allowed of asked.values()) allowed?.settle('failed', 'worker exited');
  }
}

/** The external Claude Code CLI (`claude -p`) as a Quokka `WorkerRuntime`. */
export function claudeRuntime(config: ClaudeCliConfig = {}): WorkerRuntime {
  const command = config.command ?? 'claude';
  const run = (args: string[]) => [...(config.args ?? []), ...args];
  const env = config.env ? { env: config.env } : {};
  return {
    name: config.name ?? 'claude',
    isolation: 'host',
    writeGuard: 'detect',
    approvalModes: claudeApprovalModes,
    defaultApprovalMode: CLAUDE_DEFAULT_APPROVAL_MODE,
    briefProfile: { hasSystemPrompt: false, hasNativePlan: false },
    unavailable: () =>
      (config.available?.() ?? findCommand(command, config.env ?? process.env) !== undefined)
        ? undefined
        : t('claudeWorker.notInstalled'),
    version: (options) => probeCliVersion(command, run(['--version']), { ...env, ...options }),
    update: (options): Promise<WorkerUpdateRun> =>
      runCliUpdate(command, run(['update']), { ...env, ...options }),
    listModels: (options) => listClaudeModels(config, options),
    run: (turn) => runClaudeTurn(config, turn),
  };
}
