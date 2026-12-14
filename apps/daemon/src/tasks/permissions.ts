// An ACP worker's permission request, as an operation for the approval gate. ACP says only what
// kind of tool it is and where it acts; the mapping stays on the cautious side: a kind it does not
// know is an external write, and a path it cannot place counts as outside the workspace.
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { RequestPermissionRequest, ToolKind } from '@agentclientprotocol/sdk';
import type { ApprovalReasonCode, EffectKind } from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { Operation } from '../approvals/gate.ts';
import { isReadOnlyGhApiCommand, isReadOnlyShellCommand } from '../approvals/command-classify.ts';
import { reasonShortText } from '../approvals/reason.ts';
import { PROTECTED_WRITES } from '../platform/process.ts';

const PREVIEW_MAX = 20_000;
const TITLE_MAX = 80;

/** Resolve symlinks and Windows 8.3 short paths consistently with `fs/promises.realpath`. */
function canonical(file: string): string {
  // Never call realpathSync on UNC network paths (\\server\share): on Windows that performs a
  // blocking SMB lookup (freezing the daemon and risking outbound NTLM leakage to untrusted hosts).
  if (/^\\\\[^?.\s]/.test(file)) return file;
  try {
    return realpathSync.native(file);
  } catch {
    const parent = dirname(file);
    return parent === file ? file : join(canonical(parent), basename(file));
  }
}

/** Some agents write Windows paths as /C:/Users/...; also strip file:// URLs. */
export function localPath(path: string): string {
  let p = path;
  if (p.startsWith('file://')) {
    const raw = p.slice('file://'.length);
    try {
      p = decodeURIComponent(raw);
    } catch {
      p = raw;
    }
  }
  if (/^\/[A-Za-z]:[\\/]/.test(p)) p = p.slice(1);
  return resolve(p);
}

/** Whether `path` really resolves inside `workspace` (following symlinks). */
export function inside(workspace: string, path: string): boolean {
  const rel = relative(canonical(resolve(workspace)), canonical(localPath(path)));
  const fold = process.platform === 'win32' || process.platform === 'darwin';
  const r = fold ? rel.toLowerCase() : rel;
  return r === '' || (r !== '..' && !r.startsWith('..' + sep) && !isAbsolute(r));
}

/** Whether a path touches git/editor/agent config directories that must never be written freely. */
export function isProtectedPath(workspace: string, path: string): boolean {
  const rel = relative(canonical(resolve(workspace)), canonical(localPath(path)));
  if (rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return false;
  return rel.split(/[\\/]/).some((part) => {
    const lower = part.toLowerCase().replace(/(?:::\$data|[. ])+$/g, '');
    return PROTECTED_WRITES.includes(lower) || lower === '.pi' || lower === '.codex';
  });
}

const EFFECT: Record<ToolKind, EffectKind> = {
  read: 'read-only',
  search: 'read-only',
  think: 'read-only',
  fetch: 'read-only',
  edit: 'local-write',
  move: 'local-write',
  delete: 'local-write',
  execute: 'external-write',
  switch_mode: 'external-write',
  other: 'external-write',
};

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Identify an ACP-proxied MCP tool call (which some ACP agents such as `agy` report with
 * `kind: 'execute'` and `rawInput: { ServerName, ToolName, Arguments }` or title `MCP Tool ...`)
 * so it is classified truthfully as an MCP tool rather than a shell command.
 */
export function mcpToolInfo(call: {
  title?: string | null | undefined;
  rawInput?: unknown;
}): { server?: string; tool: string; label: string } | undefined {
  const raw =
    call.rawInput && typeof call.rawInput === 'object' && !Array.isArray(call.rawInput)
      ? (call.rawInput as Record<string, unknown>)
      : undefined;
  if (raw) {
    const tool = text(raw['ToolName']) ?? text(raw['toolName']) ?? text(raw['tool_name']);
    const server = text(raw['ServerName']) ?? text(raw['serverName']) ?? text(raw['server_name']);
    if (tool) {
      return {
        ...(server ? { server } : {}),
        tool,
        label: server ? `${server}/${tool}` : tool,
      };
    }
  }
  const title = text(call.title);
  const match = title ? /^MCP\s+Tool\s+(.+)$/i.exec(title.trim()) : null;
  if (match?.[1]) {
    const tool = match[1].trim();
    return { tool, label: tool };
  }
  return undefined;
}

/** The exact command, change or input the tool will use. */
function preview(call: RequestPermissionRequest['toolCall']): string {
  const raw = (call.rawInput ?? {}) as Record<string, unknown>;
  const command = text(raw['CommandLine']) ?? text(raw['command']) ?? text(raw['cmd']);
  if (call.kind === 'execute' && command && !mcpToolInfo(call)) return command;
  const diffs = (call.content ?? []).flatMap((c) =>
    c.type === 'diff' ? [`${c.path}\n${c.newText}`] : [],
  );
  const shown = diffs.length > 0 ? diffs.join('\n\n') : JSON.stringify(raw, null, 2);
  return shown.length > PREVIEW_MAX ? `${shown.slice(0, PREVIEW_MAX)}\n…` : shown;
}

/**
 * Whether an execute call asks to run outside the agent's own sandbox. agy sets `BypassSandbox`
 * when it retries a command its sandbox refused; such a run can reach the network, the user's
 * credentials and files outside the workspace, so it never shares a grant with a sandboxed run.
 */
export function bypassesSandbox(rawInput: unknown): boolean {
  if (!rawInput || typeof rawInput !== 'object') return false;
  const raw = rawInput as Record<string, unknown>;
  return raw['BypassSandbox'] === true || raw['bypassSandbox'] === true;
}

/** The directory a command runs in, relative to the workspace ('' at its root), or absolute outside it. */
function commandCwd(raw: Record<string, unknown>, workspace: string): string {
  const cwd = text(raw['Cwd']) ?? text(raw['cwd']);
  if (cwd === undefined) return '';
  if (!inside(workspace, cwd)) return localPath(cwd);
  return relative(canonical(resolve(workspace)), canonical(localPath(cwd))).replaceAll('\\', '/');
}

/**
 * What a grant for this command covers: the command text, where it runs, and whether it stays in
 * the sandbox. A sandboxed command in the workspace root keeps the `acp.execute:<command>` scope
 * older grants were recorded with, so those grants still cover exactly what they were given for.
 */
export function executeScope(command: string, rawInput: unknown, workspace: string): string {
  const raw = (rawInput && typeof rawInput === 'object' ? rawInput : {}) as Record<string, unknown>;
  const cwd = commandCwd(raw, workspace);
  const where = cwd === '' ? '' : ` @ ${cwd}`;
  return bypassesSandbox(raw)
    ? `acp.execute.outside-sandbox:${command}${where}`
    : `acp.execute:${command}${where}`;
}

export interface WorkerContext {
  taskId: string;
  runtime: string;
  workspace: string;
  /** The workspace's branch, to name the workspace on cards. */
  branch?: string;
}

export function toOperation(request: RequestPermissionRequest, ctx: WorkerContext): Operation {
  const call = request.toolCall;
  const kind: ToolKind = call.kind ?? 'other';
  // The card's title stays one short line; the full command or change is in the preview.
  const full = (call.title ?? kind).split('\n')[0]!;
  const title = full.length > TITLE_MAX ? `${full.slice(0, TITLE_MAX)}…` : full;
  const paths = (call.locations ?? []).map((l) => l.path);
  const raw = (call.rawInput ?? {}) as Record<string, unknown>;
  const mcp = mcpToolInfo(call);
  const isShellExecute = kind === 'execute' && !mcp;
  const command = text(raw['CommandLine']) ?? text(raw['command']) ?? full;
  const readOnlyGhApi = isShellExecute && isReadOnlyGhApiCommand(command);
  const effect: EffectKind = readOnlyGhApi
    ? 'read-only'
    : mcp
      ? 'external-write'
      : (EFFECT[kind] ?? 'external-write');
  const outsideSandbox = isShellExecute && !readOnlyGhApi && bypassesSandbox(raw);
  let boundary: Operation['boundary'];
  const touchesProtected =
    effect === 'local-write' && paths.some((p) => isProtectedPath(ctx.workspace, p));
  if (effect === 'local-write' || kind === 'read' || kind === 'search')
    boundary =
      paths.length > 0 && !touchesProtected && paths.every((p) => inside(ctx.workspace, p))
        ? 'inside'
        : 'outside';
  // A path inside the workspace, or the workspace itself, is named by the task's branch rather
  // than by a long folder path; a path outside is shown in full.
  const one = paths.length === 1 ? localPath(paths[0]!) : undefined;
  const workspaceName = ctx.branch
    ? t('worker.where', { branch: ctx.branch })
    : t('worker.whereStandalone');
  const where =
    one === undefined
      ? workspaceName
      : inside(ctx.workspace, one)
        ? `${workspaceName} · ${relative(canonical(resolve(ctx.workspace)), canonical(one)).replaceAll('\\', '/')}`
        : one;
  const mcpTitle = mcp
    ? mcp.label.length > TITLE_MAX
      ? `${mcp.label.slice(0, TITLE_MAX)}…`
      : mcp.label
    : undefined;
  const what = mcp
    ? t('worker.what.mcp', { title: mcpTitle! })
    : isShellExecute
      ? outsideSandbox
        ? t('worker.what.executeOutsideSandbox', { title })
        : t('worker.what.execute', { title })
      : kind === 'edit'
        ? t('worker.what.edit', { title })
        : kind === 'delete'
          ? t('worker.what.delete', { title })
          : kind === 'move'
            ? t('worker.what.move', { title })
            : kind === 'fetch'
              ? t('worker.what.fetch', { title })
              : kind === 'switch_mode'
                ? t('worker.what.switchMode', { title })
                : effect === 'read-only'
                  ? t('worker.what.read', { title })
                  : t('worker.what.other', { title });
  let reasonCode: ApprovalReasonCode | undefined;
  let why: string | undefined;
  if (mcp) {
    reasonCode = 'worker_external_tool';
    why = t('worker.why.mcp');
  } else if (outsideSandbox) {
    reasonCode = 'worker_extra_permissions';
    why = t('worker.why.executeOutsideSandbox');
  } else if (isShellExecute) {
    reasonCode = 'worker_shell_command';
    why = t('worker.why.execute');
  } else if (kind === 'switch_mode') {
    reasonCode = 'worker_switch_mode';
    why = reasonShortText('worker_switch_mode');
  } else if (touchesProtected) {
    reasonCode = 'worker_protected_write';
    why = t('worker.why.protectedWrite');
  } else if (boundary === 'outside' && effect === 'read-only') {
    reasonCode = 'worker_read_outside';
    why = t('worker.why.readOutside');
  } else if (boundary === 'outside' && effect === 'local-write') {
    reasonCode = 'worker_write_outside';
    why = reasonShortText('worker_write_outside');
  } else if (boundary === 'inside' && effect === 'local-write') {
    reasonCode = 'worker_workspace_write';
    why = reasonShortText('worker_workspace_write');
  } else if (kind === 'fetch') {
    reasonCode = 'worker_network_access';
    why = reasonShortText('worker_network_access');
  } else if (effect === 'external-write') {
    reasonCode = 'worker_external_tool';
    why = reasonShortText('worker_external_tool');
  }
  return {
    taskId: ctx.taskId,
    runtime: ctx.runtime,
    actor: `worker:${ctx.runtime}`,
    tool: mcp ? 'acp.mcp' : `acp.${kind}`,
    effect,
    what,
    where,
    preview: preview(call),
    // A command can do anything; a deletion cannot be taken back. Edits that stay in the workspace
    // and proven read-only commands (such as `gh api` GET) can. The runner knows whether the
    // workspace is the user's own folder, where edits cannot.
    reversible: ((kind === 'edit' || kind === 'move') && boundary === 'inside') || readOnlyGhApi,
    // "For this task" covers the same command run the same way, or the same files.
    scope: mcp
      ? `acp.mcp:${mcp.label}`
      : isShellExecute
        ? executeScope(command, raw, ctx.workspace)
        : `acp.${kind}:${paths.map(localPath).join('|') || title}`,
    // A command outside the sandbox gets the approval model's outbound scrutiny, not the
    // ordinary-shell-command reading.
    ...(outsideSandbox
      ? { boundary: 'outside' as const }
      : boundary === undefined
        ? {}
        : { boundary }),
    ...(isShellExecute && !outsideSandbox ? { shellCommand: true } : {}),
    ...(reasonCode === undefined ? {} : { reasonCode }),
    ...(why === undefined ? {} : { why }),
  };
}

/** The option that says yes once, or no once; never "always", which the gate keeps itself. */
export function answerOption(
  request: RequestPermissionRequest,
  allow: boolean,
): { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } {
  // Never allow_always: the agent would stop asking, and the gate could no longer decide.
  const wanted = allow ? ['allow_once'] : ['reject_once', 'reject_always'];
  for (const kind of wanted) {
    const option = request.options.find((o) => o.kind === kind);
    if (option) return { outcome: 'selected', optionId: option.optionId };
  }
  return { outcome: 'cancelled' };
}

/** A tool call the agent ran on its own, in the shape the runner records after the fact. */
export interface AutonomousAudit {
  tool: string;
  effect: EffectKind;
  what: string;
  where: string;
  scope: string;
  reversible: boolean;
  reasonCode: ApprovalReasonCode;
  outcome: 'done' | 'failed';
  detail?: string;
}

/** A path as the workspace names it, or in full when it lies outside. */
export function workspacePath(workspace: string, path: string): string {
  const local = localPath(path);
  return inside(workspace, local)
    ? relative(canonical(resolve(workspace)), canonical(local)).replaceAll('\\', '/') || '.'
    : local;
}

/**
 * Classify a call the agent ran in its own autonomous mode (Auto / Full) without asking, by what
 * it really did: a command inside the agent's sandbox stays in the workspace (the sandbox keeps
 * it off the network, away from credentials and from files outside), a command outside the
 * sandbox is an external write, and a file change is a local write inside or outside the
 * workspace. Paths are named relative to the workspace.
 */
export function autonomousAudit(
  call: {
    kind: ToolKind;
    title?: string | null;
    rawInput?: unknown;
    locations?: { path: string }[] | null;
  },
  ctx: WorkerContext & { sandboxed?: boolean },
  outcome: 'done' | 'failed',
  output?: string,
): AutonomousAudit {
  const locations = (call.locations ?? []).filter((l) => typeof l?.path === 'string');
  // Files are named by their workspace path, never by the raw `/C:/Users/...` the agent sends; a
  // command without a title is named by its command line.
  const raw = (call.rawInput ?? {}) as Record<string, unknown>;
  const title =
    call.kind !== 'execute' && locations.length > 0
      ? locations.map((l) => workspacePath(ctx.workspace, l.path)).join(', ')
      : (call.title ?? text(raw['CommandLine']) ?? text(raw['command']));
  const op = toOperation(
    {
      sessionId: '',
      options: [],
      toolCall: {
        toolCallId: '',
        kind: call.kind,
        ...(title ? { title } : {}),
        ...(call.rawInput === undefined ? {} : { rawInput: call.rawInput }),
        locations,
      },
    },
    ctx,
  );
  const isMcp = mcpToolInfo(call) !== undefined;
  const sandboxed =
    !isMcp && ctx.sandboxed !== false && call.kind === 'execute' && !bypassesSandbox(call.rawInput);
  // Looking at files is not leaving the workspace, with or without a sandbox. A path outside it is
  // marked on its own (`reachesOutside`).
  const readsOnly =
    !isMcp &&
    call.kind === 'execute' &&
    !bypassesSandbox(call.rawInput) &&
    isReadOnlyShellCommand(
      text(raw['CommandLine']) ?? text(raw['command']) ?? text(raw['cmd']) ?? call.title ?? '',
    );
  const effect: EffectKind = readsOnly ? 'read-only' : sandboxed ? 'local-write' : op.effect;
  // agy reports a command that exited non-zero as a completed tool call; it still failed.
  const exit = isMcp ? null : /Command exited with code (-?\d+)/.exec(output ?? '');
  const failed = outcome === 'failed' || (exit !== null && exit[1] !== '0');
  return {
    tool: op.tool,
    effect,
    what: op.what,
    where: op.where,
    scope: op.scope ?? `${op.tool}:${op.where}`,
    reversible: op.reversible,
    reasonCode:
      op.boundary === 'inside' && effect === 'local-write'
        ? 'auto_allowed_workspace'
        : 'auto_allowed_worker_autonomous',
    outcome: failed ? 'failed' : 'done',
    ...(failed && output ? { detail: output.slice(0, 1500) } : {}),
  };
}
