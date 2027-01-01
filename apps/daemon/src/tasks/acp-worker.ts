// A worker that speaks the Agent Client Protocol: the daemon is the ACP client, the runtime's own
// CLI (signed in by the user) is the agent. Every permission request the agent sends is answered
// by the approval gate; every session update becomes part of the task's record. The client offers
// no file system or terminal of its own, so the agent works with its own tools inside the
// workspace and asks before anything else.
import { Readable, Writable } from 'node:stream';
import {
  client,
  ndJsonStream,
  PROTOCOL_VERSION,
  type RequestPermissionRequest,
  type SessionUpdate,
  type StopReason,
  type ToolKind,
} from '@agentclientprotocol/sdk';
import type {
  TaskStepCategory,
  WorkerApprovalModeChoice,
  WorkerModelCatalog,
  WorkerModelChoice,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { WorkerMcpGatewayInfo } from '../mcp/gateway.ts';
import { killTree } from '../platform/process.ts';
import { findCommand, probeCliVersion, runCliUpdate, spawnCli } from './cli.ts';
import { normalizeAcpUsage } from '../usage/store.ts';
import { answerOption, autonomousAudit, mcpToolInfo, toOperation } from './permissions.ts';
import {
  extractObservedSourcesFromTool,
  type ObservedSource,
  type RawPlanEntry,
} from './research.ts';
import {
  SessionResumeError,
  type Allowed,
  type WorkerImage,
  type WorkerIsolation,
  type WorkerRuntime,
  type WorkerTurn,
  type WorkerUpdateRun,
} from './worker.ts';

/** Per-mode launch & permission overrides for an ACP runtime (e.g. `agy`'s `full-access`). */
export interface AcpModeConfig {
  /** CLI arguments for this mode, replacing `AcpRuntime.args`. */
  args?: readonly string[];
  /** Whether commands stay inside the agent's sandbox in this mode (defaults to `isolation === 'workspace-sandbox'`). */
  sandboxed?: boolean;
  /**
   * Auto-approve residual `session/request_permission` prompts client-side (except hard-blocked
   * `acp.switch_mode`) as a fallback when a CLI's full-access flag still emits edge-case requests.
   */
  autoApprovePermissions?: boolean;
}

/** How to start a runtime's ACP server. */
export interface AcpRuntime {
  /** The name tasks and approvals show, such as `agy`. */
  name: string;
  command: string;
  args: string[];
  /** Extra environment variables merged into `process.env` when spawning this ACP CLI. */
  env?: Readonly<Record<string, string>>;
  /** The agent's own default native mode when `workerApprovalMode` is unset. */
  mode?: string;
  /** Per-mode launch and permission overrides (e.g. `agy`'s `full-access`). */
  modeConfig?: Readonly<Record<string, AcpModeConfig>>;
  /** Native approval modes this ACP runtime offers in Settings → Workers. */
  approvalModes?: () => readonly WorkerApprovalModeChoice[];
  /** Mechanical isolation tier of this ACP runtime (`'host'` when omitted). */
  isolation?: WorkerIsolation;
  /** Arguments to print the installed CLI version; defaults to `['--version']`. */
  versionArgs?: string[];
  /** Arguments to run the CLI's official self-update command (such as `['update']`). */
  updateArgs?: string[];
}

/**
 * Resolve which native ACP mode to apply for a turn: follows the worker's own configured native
 * approval mode (falling back to `config.mode`) instead of Quokka's global Ask/Auto/Full mode.
 */
export function resolveAcpMode(
  config: Pick<AcpRuntime, 'mode' | 'approvalModes'>,
  turn: Pick<WorkerTurn, 'workerApprovalMode'>,
): { mode?: string; autonomous: boolean } {
  const allowed = config.approvalModes?.().map((m) => m.id);
  const requested = turn.workerApprovalMode?.trim();
  const mode =
    requested && (!allowed || allowed.length === 0 || allowed.includes(requested))
      ? requested
      : config.mode;
  return { ...(mode ? { mode } : {}), autonomous: Boolean(mode && mode !== 'default') };
}

/** Build the CLI arguments for an ACP turn, applying any mode-specific override (e.g. `full-access`). */
export function resolveAcpArgs(
  config: Pick<AcpRuntime, 'args' | 'modeConfig'>,
  mode?: string,
): string[] {
  const override = mode ? config.modeConfig?.[mode]?.args : undefined;
  return override ? [...override] : [...config.args];
}

/** Merge any runtime-specific environment variables into `process.env` for spawning an ACP CLI. */
export function resolveAcpEnv(
  config: Pick<AcpRuntime, 'env'>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv | undefined {
  if (!config.env || Object.keys(config.env).length === 0) return undefined;
  return { ...baseEnv, ...config.env };
}

function isMethodNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  return code === -32601;
}

export interface TurnHooks {
  /** Whether the agent may go ahead. */
  permission(request: RequestPermissionRequest): Promise<boolean>;
  update(update: SessionUpdate, sessionId?: string): void;
}

export interface TurnResult {
  stopReason: StopReason;
  /** What the agent wrote during the turn. */
  text: string;
}

/** How long a cancelled agent gets to finish before it is ended. */
const CANCEL_GRACE_MS = 5000;
const PROBE_TIMEOUT_MS = 10_000;
const ACP_THINKING_ORDER = [
  'none',
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
] as const;

interface AcpSelectOption {
  value: string;
  name?: string;
}

interface AcpConfigOption {
  id: string;
  category?: string | null;
  type?: string;
  currentValue?: string;
  options?: unknown[];
}

function flattenSelectOptions(raw: unknown): AcpSelectOption[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpSelectOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec['value'] === 'string') {
      out.push({
        value: rec['value'],
        ...(typeof rec['name'] === 'string' ? { name: rec['name'] } : {}),
      });
    } else if (Array.isArray(rec['options'])) {
      out.push(...flattenSelectOptions(rec['options']));
    }
  }
  return out;
}

function findConfigOption(
  options: AcpConfigOption[] | undefined,
  category: string,
): AcpConfigOption | undefined {
  if (!options) return undefined;
  return options.find((o) => o.category === category || o.id === category);
}

/** Extract a normalized model and thinking catalog from an ACP `session/new` response. */
export function parseAcpModelCatalog(
  runtimeName: string,
  sessionResult: {
    configOptions?: unknown;
    models?: {
      currentModelId?: string;
      availableModels?: { modelId?: string; name?: string }[];
    };
  },
): WorkerModelCatalog {
  const configOptions = Array.isArray(sessionResult.configOptions)
    ? (sessionResult.configOptions as AcpConfigOption[])
    : undefined;
  const modelOpt = findConfigOption(configOptions, 'model');
  const thinkingOpt = findConfigOption(configOptions, 'thought_level');
  const availableModels = Array.isArray(sessionResult.models?.availableModels)
    ? sessionResult.models!.availableModels
    : [];

  if (modelOpt) {
    const modelEntries = flattenSelectOptions(modelOpt.options);
    const thinkingEntries = flattenSelectOptions(thinkingOpt?.options);
    const knownLevels = new Set<string>([
      ...ACP_THINKING_ORDER,
      ...thinkingEntries.map((tOpt) => tOpt.value),
    ]);
    const availIds = new Set(
      availableModels.map((m) => (typeof m.modelId === 'string' ? m.modelId : '')).filter(Boolean),
    );
    const fallbackThinking = thinkingEntries.map((o) => o.value);
    const currentModel =
      typeof modelOpt.currentValue === 'string' ? modelOpt.currentValue : undefined;
    const currentThinking =
      typeof thinkingOpt?.currentValue === 'string' ? thinkingOpt.currentValue : undefined;

    const models: WorkerModelChoice[] = modelEntries.map((entry) => {
      let thinking: string[] = [];
      if (availIds.size > 0) {
        const prefix = `${entry.value}-`;
        const matched = new Set<string>();
        for (const id of availIds) {
          if (id.startsWith(prefix)) {
            const suffix = id.slice(prefix.length);
            if (knownLevels.has(suffix)) matched.add(suffix);
          }
        }
        if (matched.size > 0) {
          const ordered = ACP_THINKING_ORDER.filter((lvl) => matched.has(lvl));
          const extra = [...matched].filter(
            (lvl) => !(ACP_THINKING_ORDER as readonly string[]).includes(lvl),
          );
          thinking = [...ordered, ...extra];
        } else if (!availIds.has(entry.value) && fallbackThinking.length > 0) {
          thinking = fallbackThinking;
        }
      } else if (fallbackThinking.length > 0) {
        thinking = fallbackThinking;
      }
      return {
        id: entry.value,
        name: entry.name ?? entry.value,
        thinking,
        ...(entry.value === currentModel ? { isDefault: true } : {}),
        ...(entry.value === currentModel && currentThinking
          ? { defaultThinking: currentThinking }
          : {}),
      };
    });

    return {
      runtime: runtimeName,
      supported: true,
      ...(currentModel ? { currentModel } : {}),
      ...(currentThinking ? { currentThinking } : {}),
      models,
    };
  }

  if (availableModels.length > 0) {
    const currentModel =
      typeof sessionResult.models?.currentModelId === 'string'
        ? sessionResult.models.currentModelId
        : undefined;
    const models: WorkerModelChoice[] = availableModels.flatMap((m) =>
      typeof m.modelId === 'string' && m.modelId
        ? [
            {
              id: m.modelId,
              name: typeof m.name === 'string' && m.name ? m.name : m.modelId,
              thinking: [],
              ...(m.modelId === currentModel ? { isDefault: true } : {}),
            },
          ]
        : [],
    );
    return {
      runtime: runtimeName,
      supported: true,
      ...(currentModel ? { currentModel } : {}),
      models,
    };
  }

  return {
    runtime: runtimeName,
    supported: false,
    models: [],
  };
}

/** Probe models and thinking levels by opening and immediately closing an ACP session. */
export async function listAcpModels(
  runtime: AcpRuntime,
  options: { signal?: AbortSignal; cwd?: string } = {},
): Promise<WorkerModelCatalog> {
  const cwd = options.cwd ?? process.cwd();
  const env = resolveAcpEnv(runtime);
  const child = spawnCli(runtime.command, runtime.args, { cwd, ...(env ? { env } : {}) });
  const end = () => {
    if (child.pid === undefined) return;
    if (process.platform === 'win32' && (child.exitCode !== null || child.signalCode !== null))
      return;
    killTree(child.pid);
  };
  let stderr = '';
  child.stderr.on('data', (data) => (stderr = (stderr + String(data)).slice(-4000)));
  const exited = new Promise<never>((_, reject) => {
    child.once('error', (err) =>
      reject(new Error(t('worker.notStarted', { command: runtime.command, detail: err.message }))),
    );
    child.once('exit', (code) => {
      const last = stderr.trim().split('\n').at(-1) ?? '';
      reject(new Error(t('worker.exited', { code: String(code), detail: last })));
    });
  });
  exited.catch(() => {});

  const timer = new Promise<never>((_, reject) => {
    const id = setTimeout(
      () => reject(new Error(`${runtime.name} model probe timed out`)),
      PROBE_TIMEOUT_MS,
    );
    id.unref();
  });
  timer.catch(() => {});

  const onAbort = () => end();
  options.signal?.addEventListener('abort', onAbort, { once: true });

  const stream = ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  );
  const app = client({ name: 'quokka' });
  try {
    return await Promise.race([
      exited,
      timer,
      app.connectWith(stream, async (ctx) => {
        await ctx.request('initialize', {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        });
        const created = (await ctx.request('session/new', {
          cwd,
          mcpServers: [],
        })) as unknown as {
          configOptions?: unknown;
          models?: {
            currentModelId?: string;
            availableModels?: { modelId?: string; name?: string }[];
          };
        };
        return parseAcpModelCatalog(runtime.name, created);
      }),
    ]);
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    end();
  }
}

function buildAcpPromptBlocks(
  text: string,
  images?: readonly WorkerImage[],
): ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] {
  const blocks: (
    { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
  )[] = [{ type: 'text', text }];
  for (const img of images ?? []) {
    blocks.push({
      type: 'image',
      data: img.bytes.toString('base64'),
      mimeType: img.mimeType,
    });
  }
  return blocks;
}

export async function runAcpTurn(
  runtime: AcpRuntime,
  options: {
    cwd: string;
    prompt: string;
    followUpPrompt?: string;
    images?: readonly WorkerImage[];
    followUpImages?: readonly WorkerImage[];
    sessionId?: string;
    onSessionId?: (sessionId: string) => void;
    onSessionState?: (state: 'resumed' | 'fresh') => void;
    model?: string;
    thinking?: string;
    mode?: string;
    onRuntimeMeta?: (meta: { model?: string; thinking?: string }) => void;
    onModeReconciled?: (info: {
      requested: string;
      effective: string;
      degraded: boolean;
      available: string[];
    }) => void;
    onUsage?: WorkerTurn['onUsage'];
    trackPid?: WorkerTurn['trackPid'];
    onWireFrame?: WorkerTurn['onWireFrame'];
    onDiagnostics?: WorkerTurn['onDiagnostics'];
    mcpGateway?: WorkerMcpGatewayInfo;
    signal: AbortSignal;
    hooks: TurnHooks;
  },
): Promise<TurnResult> {
  const targetMode = options.mode ?? runtime.mode;
  const env = resolveAcpEnv(runtime);
  const child = spawnCli(runtime.command, resolveAcpArgs(runtime, targetMode), {
    cwd: options.cwd,
    ...(env ? { env } : {}),
  });
  const untrackPid =
    child.pid !== undefined ? options.trackPid?.(child.pid, runtime.command) : undefined;
  // The agent and everything it started, so nothing is left holding the workspace. On Windows only
  // while the agent runs: once it has exited its id may belong to another program, and taskkill
  // can no longer find its children anyway.
  const end = () => {
    if (child.pid === undefined) return;
    if (process.platform === 'win32' && (child.exitCode !== null || child.signalCode !== null))
      return;
    killTree(child.pid);
  };
  let stderr = '';
  child.stderr.on('data', (data) => {
    const text = String(data);
    stderr = (stderr + text).slice(-4000);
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
  const exited = new Promise<never>((_, reject) => {
    child.once('error', (err) => {
      untrackPid?.();
      reject(new Error(t('worker.notStarted', { command: runtime.command, detail: err.message })));
    });
    child.once('exit', (code) => {
      untrackPid?.();
      if (stderr.trim()) options.onDiagnostics?.({ stderrTail: stderr.trim().slice(-1200) });
      const last = stderr.trim().split('\n').at(-1) ?? '';
      reject(new Error(t('worker.exited', { code: String(code), detail: last })));
    });
  });
  // Nothing waits on this rejection once the turn has settled.
  exited.catch(() => {});

  const rawStdin = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
  const rawStdout = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
  const wireTap = (dir: 'in' | 'out') => {
    const onWire = options.onWireFrame!;
    const td = new TextDecoder();
    let buf = '';
    const emitLine = (line: string) => {
      if (!line.trim()) return;
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        const method = typeof parsed['method'] === 'string' ? parsed['method'] : 'response';
        if (dir === 'in' && method === 'session/update') {
          const params = parsed['params'] as
            { sessionId?: string; update?: Record<string, unknown> } | undefined;
          const upd = params?.update;
          const kind = typeof upd?.['sessionUpdate'] === 'string' ? upd['sessionUpdate'] : 'update';
          const content = upd?.['content'] as { type?: string; text?: string } | undefined;
          if (
            (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') &&
            content?.type === 'text' &&
            typeof content.text === 'string'
          ) {
            onWire({
              dir,
              type: `session/update:${kind}`,
              data: parsed,
              deltaKey: `${params?.sessionId ?? ''}:${kind}`,
              deltaText: content.text,
            });
            return;
          }
          onWire({ dir, type: `session/update:${kind}`, data: parsed });
          return;
        }
        onWire({ dir, type: method, data: parsed });
      } catch {
        onWire({ dir, type: 'raw', data: line });
      }
    };
    return new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buf += td.decode(chunk, { stream: true });
        for (let at = buf.indexOf('\n'); at >= 0; at = buf.indexOf('\n')) {
          emitLine(buf.slice(0, at));
          buf = buf.slice(at + 1);
        }
        controller.enqueue(chunk);
      },
      flush() {
        const tail = buf + td.decode();
        if (tail.trim()) emitLine(tail);
      },
    });
  };

  let acpWritable = rawStdin;
  let acpReadable = rawStdout;
  if (options.onWireFrame) {
    const outTap = wireTap('out');
    void outTap.readable.pipeTo(rawStdin).catch(() => {});
    acpWritable = outTap.writable;
    acpReadable = rawStdout.pipeThrough(wireTap('in'));
  }

  const stream = ndJsonStream(acpWritable, acpReadable);
  let text = '';
  let lastText = '';
  let activeSessionId: string | undefined;
  let prompting = false;
  // While a session is being resumed, the agent replays its history as session updates (ACP
  // `session/load`). Those belong to earlier turns: they must not reach this turn's reply, steps,
  // plan, sources, audit records or usage. The flag stays up from the load request until this
  // turn's prompt is sent, so a replayed update that arrives after the load response is dropped too.
  let replaying = false;
  let reportedModel: string | undefined = options.model;
  let emittedUsageFromUpdate = false;
  const emitAcpUsage = (raw: unknown) => {
    const norm = normalizeAcpUsage(raw);
    if (!norm) return false;
    options.onUsage?.({
      ...(reportedModel ? { model: reportedModel } : {}),
      input: norm.input,
      output: norm.output,
      cacheRead: norm.cacheRead,
      cacheWrite: norm.cacheWrite,
      total: norm.total,
      calls: norm.calls,
    });
    return true;
  };
  const app = client({ name: 'quokka' })
    .onRequest('session/request_permission', async ({ params }) => ({
      outcome: answerOption(params, await options.hooks.permission(params)),
    }))
    .onNotification('session/update', ({ params }) => {
      if (replaying || !prompting) return;
      const updateSessionId =
        typeof params.sessionId === 'string' && params.sessionId ? params.sessionId : undefined;
      const isSubagent = Boolean(
        updateSessionId && activeSessionId && updateSessionId !== activeSessionId,
      );
      const update = params.update;
      const rawUpdate = update as unknown as Record<string, unknown>;
      const metaUsage =
        rawUpdate['_meta'] && typeof rawUpdate['_meta'] === 'object'
          ? (rawUpdate['_meta'] as Record<string, unknown>)['usage']
          : undefined;
      if (
        rawUpdate['sessionUpdate'] === 'usage_update' ||
        rawUpdate['usage'] !== undefined ||
        metaUsage !== undefined
      ) {
        if (emitAcpUsage(rawUpdate['usage'] ?? metaUsage ?? rawUpdate) && !isSubagent) {
          emittedUsageFromUpdate = true;
        }
      }
      if (!isSubagent) {
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
          text += update.content.text;
          const trimmed = text.trim();
          if (trimmed) lastText = trimmed;
        } else if (update.sessionUpdate === 'tool_call') {
          // Keep intermediate narration before tool calls separate from the final reply segment so
          // `result.text` matches codex and pi workers (last assistant message only).
          const trimmed = text.trim();
          if (trimmed) lastText = trimmed;
          text = '';
        }
      }
      options.hooks.update(update, updateSessionId);
    });

  try {
    return await Promise.race([
      exited,
      app.connectWith(stream, async (ctx) => {
        const init = (await ctx.request('initialize', {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        })) as
          | {
              agentCapabilities?: {
                mcpCapabilities?: { http?: boolean };
                promptCapabilities?: { image?: boolean };
                sessionCapabilities?: { resume?: unknown };
                session_capabilities?: { resume?: unknown };
              };
            }
          | undefined;
        const supportsImagePrompt = init?.agentCapabilities?.promptCapabilities?.image === true;
        const supportsSessionResume = Boolean(
          init?.agentCapabilities?.sessionCapabilities?.resume ||
          init?.agentCapabilities?.session_capabilities?.resume,
        );
        const acpMcpServers =
          options.mcpGateway && init?.agentCapabilities?.mcpCapabilities?.http === true
            ? [
                {
                  type: 'http' as const,
                  name: options.mcpGateway.name,
                  url: options.mcpGateway.url,
                  headers: [{ name: 'Authorization', value: `Bearer ${options.mcpGateway.token}` }],
                },
              ]
            : [];
        const applyConfig = async (
          sid: string,
          initialOptions: AcpConfigOption[] | undefined,
          modelsInfo?: { currentModelId?: string; availableModels?: { modelId?: string }[] },
        ) => {
          let currentOpts = initialOptions;
          if (options.model) {
            const modelOpt = findConfigOption(currentOpts, 'model');
            if (modelOpt) {
              if (modelOpt.currentValue !== options.model) {
                const res = (await ctx.request('session/set_config_option', {
                  sessionId: sid,
                  configId: modelOpt.id,
                  value: options.model,
                })) as { configOptions?: AcpConfigOption[] } | undefined;
                if (Array.isArray(res?.configOptions)) currentOpts = res.configOptions;
              }
            } else if (modelsInfo?.availableModels?.some((m) => m.modelId === options.model)) {
              await (
                ctx as unknown as {
                  request(method: string, params: Record<string, unknown>): Promise<unknown>;
                }
              )
                .request('session/set_model', { sessionId: sid, modelId: options.model })
                .catch(() => {});
            }
          }
          if (options.thinking) {
            const thinkingOpt = findConfigOption(currentOpts, 'thought_level');
            if (thinkingOpt && thinkingOpt.currentValue !== options.thinking) {
              const allowedValues = flattenSelectOptions(thinkingOpt.options).map((o) => o.value);
              if (allowedValues.length === 0 || allowedValues.includes(options.thinking)) {
                const res = (await ctx.request('session/set_config_option', {
                  sessionId: sid,
                  configId: thinkingOpt.id,
                  value: options.thinking,
                })) as { configOptions?: AcpConfigOption[] } | undefined;
                if (Array.isArray(res?.configOptions)) currentOpts = res.configOptions;
              }
            }
          }
          const finalModel =
            options.model ??
            findConfigOption(currentOpts, 'model')?.currentValue ??
            modelsInfo?.currentModelId;
          if (finalModel) reportedModel = finalModel;
          const finalThinking =
            options.thinking ?? findConfigOption(currentOpts, 'thought_level')?.currentValue;
          if (finalModel || finalThinking) {
            options.onRuntimeMeta?.({
              ...(finalModel ? { model: finalModel } : {}),
              ...(finalThinking ? { thinking: finalThinking } : {}),
            });
          }
        };

        if (options.sessionId && options.followUpPrompt) {
          let loadResult:
            | {
                modes?: { availableModes?: { id?: string }[] };
                configOptions?: AcpConfigOption[];
                models?: { currentModelId?: string; availableModels?: { modelId?: string }[] };
              }
            | undefined;
          const requestMethod = (
            ctx as unknown as {
              request(method: string, params: Record<string, unknown>): Promise<unknown>;
            }
          ).request.bind(ctx);
          const resumeParams = {
            sessionId: options.sessionId,
            cwd: options.cwd,
            mcpServers: acpMcpServers,
          };
          replaying = true;
          try {
            if (supportsSessionResume) {
              try {
                loadResult = (await requestMethod(
                  'session/resume',
                  resumeParams,
                )) as typeof loadResult;
              } catch (resumeErr) {
                if (!isMethodNotFoundError(resumeErr)) throw resumeErr;
                loadResult = (await ctx.request('session/load', resumeParams)) as typeof loadResult;
              }
            } else {
              loadResult = (await ctx.request('session/load', resumeParams)) as typeof loadResult;
            }
          } catch (err) {
            if (options.signal.aborted) return { stopReason: 'cancelled' as const, text: '' };
            throw new SessionResumeError(err instanceof Error ? err.message : String(err));
          }
          const sid = options.sessionId;
          activeSessionId = sid;
          options.onSessionState?.('resumed');
          options.onSessionId?.(sid);
          const loadModes = loadResult?.modes?.availableModes;
          const loadCurrentMode =
            (loadResult?.modes as { currentModeId?: string } | undefined)?.currentModeId ??
            'default';
          const hasModeLaunchOverride = Boolean(
            targetMode && runtime.modeConfig?.[targetMode]?.args?.length,
          );
          if (targetMode) {
            const availIds = Array.isArray(loadModes)
              ? loadModes.map((m) => m.id).filter((id): id is string => Boolean(id))
              : [];
            if (Array.isArray(loadModes) ? availIds.includes(targetMode) : !hasModeLaunchOverride) {
              try {
                await ctx.request('session/set_mode', {
                  sessionId: sid,
                  modeId: targetMode,
                });
                options.onModeReconciled?.({
                  requested: targetMode,
                  effective: targetMode,
                  degraded: false,
                  available: availIds,
                });
              } catch {
                options.onModeReconciled?.({
                  requested: targetMode,
                  effective: loadCurrentMode,
                  degraded: !hasModeLaunchOverride && loadCurrentMode !== targetMode,
                  available: availIds,
                });
              }
            } else if (hasModeLaunchOverride) {
              options.onModeReconciled?.({
                requested: targetMode,
                effective: targetMode,
                degraded: false,
                available: availIds,
              });
            } else if (availIds.length > 0) {
              options.onModeReconciled?.({
                requested: targetMode,
                effective: loadCurrentMode,
                degraded: loadCurrentMode !== targetMode,
                available: availIds,
              });
            }
          }
          await applyConfig(sid, loadResult?.configOptions, loadResult?.models);
          const cancel = () => {
            void ctx.notify('session/cancel', { sessionId: sid }).catch(() => {});
            setTimeout(end, CANCEL_GRACE_MS).unref();
          };
          if (options.signal.aborted) cancel();
          options.signal.addEventListener('abort', cancel, { once: true });
          // Everything from here on answers this turn's prompt.
          replaying = false;
          prompting = true;
          try {
            const response = (await ctx.request('session/prompt', {
              sessionId: sid,
              prompt: buildAcpPromptBlocks(
                options.followUpPrompt!,
                supportsImagePrompt ? options.followUpImages : undefined,
              ),
            })) as { stopReason: StopReason; usage?: unknown; _meta?: { usage?: unknown } };
            if (!emittedUsageFromUpdate) {
              emitAcpUsage(response.usage ?? response._meta?.usage);
            }
            return { stopReason: response.stopReason, text: text.trim() || lastText };
          } catch (err) {
            if (options.signal.aborted) {
              return { stopReason: 'cancelled' as const, text: text.trim() || lastText };
            }
            throw err;
          } finally {
            options.signal.removeEventListener('abort', cancel);
          }
        }
        const created = (await ctx.request('session/new', {
          cwd: options.cwd,
          mcpServers: acpMcpServers,
        })) as unknown as {
          sessionId: string;
          modes?: { currentModeId?: string; availableModes?: { id?: string }[] };
          configOptions?: AcpConfigOption[];
          models?: { currentModelId?: string; availableModels?: { modelId?: string }[] };
        };
        const sid = created.sessionId;
        activeSessionId = sid;
        options.onSessionState?.('fresh');
        options.onSessionId?.(sid);
        const modes = created.modes?.availableModes ?? [];
        const createdCurrentMode = created.modes?.currentModeId ?? 'default';
        const hasModeLaunchOverride = Boolean(
          targetMode && runtime.modeConfig?.[targetMode]?.args?.length,
        );
        if (targetMode) {
          const availIds = modes.map((m) => m.id).filter((id): id is string => Boolean(id));
          if (availIds.includes(targetMode)) {
            await ctx.request('session/set_mode', {
              sessionId: sid,
              modeId: targetMode,
            });
            options.onModeReconciled?.({
              requested: targetMode,
              effective: targetMode,
              degraded: false,
              available: availIds,
            });
          } else if (hasModeLaunchOverride) {
            options.onModeReconciled?.({
              requested: targetMode,
              effective: targetMode,
              degraded: false,
              available: availIds,
            });
          } else if (availIds.length > 0) {
            options.onModeReconciled?.({
              requested: targetMode,
              effective: createdCurrentMode,
              degraded: createdCurrentMode !== targetMode,
              available: availIds,
            });
          }
        }
        await applyConfig(sid, created.configOptions, created.models);
        const cancel = () => {
          void ctx.notify('session/cancel', { sessionId: sid }).catch(() => {});
          setTimeout(end, CANCEL_GRACE_MS).unref();
        };
        if (options.signal.aborted) cancel();
        options.signal.addEventListener('abort', cancel, { once: true });
        prompting = true;
        try {
          const promptBlocks = buildAcpPromptBlocks(
            options.prompt,
            supportsImagePrompt ? options.images : undefined,
          );
          const response = (await ctx.request('session/prompt', {
            sessionId: sid,
            prompt: promptBlocks,
          })) as { stopReason: StopReason; usage?: unknown; _meta?: { usage?: unknown } };
          if (!emittedUsageFromUpdate) {
            emitAcpUsage(response.usage ?? response._meta?.usage);
          }
          return { stopReason: response.stopReason, text: text.trim() || lastText };
        } catch (err) {
          if (options.signal.aborted) {
            return { stopReason: 'cancelled' as const, text: text.trim() || lastText };
          }
          throw err;
        } finally {
          options.signal.removeEventListener('abort', cancel);
        }
      }),
    ]);
  } finally {
    untrackPid?.();
    end();
  }
}

/** A runtime's ACP server as a worker: its permission requests go to the gate, its updates to the record. */
export function acpRuntime(
  config: AcpRuntime,
  runTurn = runAcpTurn,
  probeModels = listAcpModels,
  deps: {
    version?: (options?: { signal?: AbortSignal }) => Promise<string | undefined>;
    update?: (options?: { signal?: AbortSignal }) => Promise<WorkerUpdateRun>;
  } = {},
): WorkerRuntime {
  const realCli = runTurn === runAcpTurn;
  const checkAvailable = realCli ? () => findCommand(config.command) !== undefined : () => true;
  const probeEnv = resolveAcpEnv(config);
  const version =
    deps.version ??
    (realCli
      ? (options?: { signal?: AbortSignal }) =>
          probeCliVersion(config.command, config.versionArgs ?? ['--version'], {
            ...options,
            ...(probeEnv ? { env: probeEnv } : {}),
          })
      : undefined);
  const update =
    deps.update ??
    (realCli && config.updateArgs && config.updateArgs.length > 0
      ? (options?: { signal?: AbortSignal }) =>
          runCliUpdate(config.command, config.updateArgs!, options)
      : undefined);
  return {
    name: config.name,
    isolation: config.isolation ?? 'host',
    writeGuard: 'detect',
    ...(config.approvalModes ? { approvalModes: config.approvalModes } : {}),
    ...(config.mode ? { defaultApprovalMode: config.mode } : {}),
    briefProfile: { hasSystemPrompt: false, hasNativePlan: true },
    unavailable: () =>
      checkAvailable() ? undefined : t('worker.notInstalled', { command: config.command }),
    ...(version ? { version } : {}),
    ...(update ? { update } : {}),
    listModels: (options) => probeModels(config, options),
    async run(turn) {
      // Actions the gate let through, settled when the agent says how the tool call ended.
      const pending = new Map<string, Allowed>();
      const kinds = new Map<string, ToolKind | undefined>();
      const askedIds = new Set<string>();
      const autoApprovedIds = new Set<string>();
      const recordedIds = new Set<string>();
      const pendingSources = new Map<string, ObservedSource[]>();
      const inputs = new Map<string, CallInput>();
      const { mode: resolvedMode, autonomous } = resolveAcpMode(config, turn);
      const modeCfg = resolvedMode ? config.modeConfig?.[resolvedMode] : undefined;
      const sandboxed = modeCfg?.sandboxed ?? config.isolation === 'workspace-sandbox';
      const autoApprovePermissions = modeCfg?.autoApprovePermissions === true;
      const recordState: RecordState = {
        pending,
        kinds,
        askedIds,
        autoApprovedIds,
        recordedIds,
        pendingSources,
        inputs,
        autonomous,
        sandboxed,
        textBuf: '',
        textSeq: 0,
        thoughtBuf: '',
        thoughtSeq: 0,
      };
      let activeSessionId: string | undefined = turn.sessionId;
      const scopeToolId = (sessionId: string | undefined, toolCallId: string): string =>
        sessionId && activeSessionId && sessionId !== activeSessionId
          ? `${sessionId}:${toolCallId}`
          : toolCallId;
      const result = await runTurn(config, {
        cwd: turn.cwd,
        prompt: turn.prompt,
        ...(turn.followUpPrompt ? { followUpPrompt: turn.followUpPrompt } : {}),
        ...(turn.images ? { images: turn.images } : {}),
        ...(turn.followUpImages ? { followUpImages: turn.followUpImages } : {}),
        ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
        onSessionId: (sid) => {
          activeSessionId = sid;
          turn.onSessionId?.(sid);
        },
        ...(turn.onSessionState ? { onSessionState: turn.onSessionState } : {}),
        ...(turn.model ? { model: turn.model } : {}),
        ...(turn.thinking ? { thinking: turn.thinking } : {}),
        ...(resolvedMode ? { mode: resolvedMode } : {}),
        ...(turn.onRuntimeMeta ? { onRuntimeMeta: turn.onRuntimeMeta } : {}),
        onModeReconciled: (info) => {
          if (!info.degraded) return;
          recordState.autonomous = info.effective !== 'default';
          const detail = `requested=${info.requested}, effective=${info.effective}, available=[${info.available.join(', ')}]`;
          console.warn(`[quokka] ${config.name} mode degraded: ${detail}`);
          turn.onDiagnostics?.({ modeDegraded: detail });
          turn.recordWorkspaceAudit?.({
            tool: 'acp.mode_degraded',
            effect: 'read-only',
            what: t('worker.modeDegraded', {
              runtime: config.name,
              requested: info.requested,
              effective: info.effective,
            }),
            where: config.name,
            outcome: 'failed',
            detail,
            approvalMode: turn.approvalMode ?? 'ask',
          });
        },
        ...(turn.onUsage ? { onUsage: turn.onUsage } : {}),
        ...(turn.trackPid ? { trackPid: turn.trackPid } : {}),
        ...(turn.onWireFrame ? { onWireFrame: turn.onWireFrame } : {}),
        ...(turn.onDiagnostics ? { onDiagnostics: turn.onDiagnostics } : {}),
        ...(turn.mcpGateway ? { mcpGateway: turn.mcpGateway } : {}),
        signal: turn.signal,
        hooks: {
          permission: async (request) => {
            const reqSessionId =
              typeof request.sessionId === 'string' && request.sessionId
                ? request.sessionId
                : undefined;
            const scopedId = scopeToolId(reqSessionId, request.toolCall.toolCallId);
            const {
              taskId: _,
              runtime: __,
              actor: ___,
              ...action
            } = toOperation(request, {
              taskId: turn.taskId,
              runtime: config.name,
              workspace: turn.cwd,
              ...(turn.branch ? { branch: turn.branch } : {}),
            });
            const hasAllowOption = request.options.some((o) => o.kind === 'allow_once');
            if (autoApprovePermissions && action.tool !== 'acp.switch_mode' && hasAllowOption) {
              autoApprovedIds.add(scopedId);
              if (request.toolCall.kind) kinds.set(scopedId, request.toolCall.kind);
              rememberInput(inputs, scopedId, request.toolCall);
              return true;
            }
            askedIds.add(scopedId);
            const allowed = await turn.ask({ ...action, nativeApproval: true });
            if (allowed) pending.set(scopedId, allowed);
            return allowed !== undefined;
          },
          update: (update, sessionId) =>
            record(turn, update, recordState, {
              ...(sessionId ? { sessionId } : {}),
              isSubagent: Boolean(sessionId && activeSessionId && sessionId !== activeSessionId),
            }),
        },
      });
      flushAcpStreams(turn, recordState);
      return { stopReason: result.stopReason, text: result.text };
    },
  };
}

const ACP_TITLE_MAX = 80;

function cleanTitle(raw: string): string {
  let s = raw.replace(/\s+/g, ' ').trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    const inner = s.slice(1, -1);
    if (!/(?<!\\)"/.test(inner)) s = inner;
  }
  s = s.replaceAll('\\"', '"').replaceAll('\\\\', '\\').trim();
  // Strip noisy ACP `File ` prefix when followed directly by a path or filename.
  s = s.replace(/^File\s+(?=\S)/, '');
  if (s.length > ACP_TITLE_MAX) s = `${s.slice(0, ACP_TITLE_MAX).trimEnd()}…`;
  return s.trim();
}

const STEP_WITH_TITLE = {
  search: 'worker.step.search',
  fetch: 'worker.step.fetch',
  read: 'worker.step.read',
  edit: 'worker.step.edit',
  move: 'worker.step.move',
  delete: 'worker.step.delete',
  execute: 'worker.step.execute',
  think: 'worker.step.think',
} as const;

const STEP_BARE = {
  search: 'worker.step.searchBare',
  fetch: 'worker.step.fetchBare',
  read: 'worker.step.readBare',
  edit: 'worker.step.editBare',
  move: 'worker.step.moveBare',
  delete: 'worker.step.deleteBare',
  execute: 'worker.step.executeBare',
  think: 'worker.step.thinkBare',
} as const;

/** Format an ACP tool call title into plain, readable text with a concise action prefix (DESIGN 1.6). */
export function formatAcpStepTitle(
  rawTitle: string | undefined,
  kind: ToolKind | undefined,
  rawInput?: unknown,
): string {
  const mcp = mcpToolInfo({ title: rawTitle, rawInput });
  if (mcp) {
    const label = cleanTitle(mcp.label);
    return t('worker.step.mcp', { title: label });
  }
  const cleaned = rawTitle ? cleanTitle(rawTitle) : '';
  const k = kind && kind in STEP_WITH_TITLE ? (kind as keyof typeof STEP_WITH_TITLE) : undefined;
  if (!k) return cleaned;
  if (!cleaned) return t(STEP_BARE[k]);
  // Avoid double-prefixing titles that are already localized in Chinese.
  if (/^[\u4e00-\u9fff]/.test(cleaned)) return cleaned;
  return t(STEP_WITH_TITLE[k], { title: cleaned });
}

function extractAcpSources(
  update: {
    title?: string | null | undefined;
    locations?: { path: string }[] | null | undefined;
    rawInput?: unknown;
  },
  kind: ToolKind | undefined,
  workspace: string,
): ObservedSource[] {
  const kindHint = kind === 'read' ? 'read' : kind === 'fetch' ? 'fetch' : 'other';
  const locations = (update.locations ?? [])
    .map((loc) => loc?.path)
    .filter((p): p is string => typeof p === 'string' && p.length > 0);
  const rawInput =
    update.rawInput && typeof update.rawInput === 'object' && !Array.isArray(update.rawInput)
      ? (update.rawInput as Record<string, unknown>)
      : {};
  const title = typeof update.title === 'string' ? update.title : '';
  return extractObservedSourcesFromTool(title, rawInput, workspace, {
    kind: kindHint,
    locations,
    ...(title ? { title } : {}),
  });
}

function mergeObservedSources(
  existing: ObservedSource[] | undefined,
  added: ObservedSource[],
): ObservedSource[] {
  if (!existing || existing.length === 0) return added;
  if (added.length === 0) return existing;
  const seen = new Set(existing.map((s) => s.ref));
  const merged = [...existing];
  for (const item of added) {
    if (seen.has(item.ref)) continue;
    seen.add(item.ref);
    merged.push(item);
  }
  return merged;
}

const ACP_AUDITABLE_KINDS = new Set<ToolKind>(['execute', 'edit', 'move', 'delete']);

interface RecordState {
  pending: Map<string, Allowed>;
  kinds: Map<string, ToolKind | undefined>;
  askedIds: Set<string>;
  autoApprovedIds: Set<string>;
  recordedIds: Set<string>;
  pendingSources: Map<string, ObservedSource[]>;
  /** What each call was asked to do, for classifying it once it has run. */
  inputs: Map<string, CallInput>;
  autonomous: boolean;
  sandboxed: boolean;
  textBuf: string;
  textSeq: number;
  thoughtBuf: string;
  thoughtSeq: number;
}

function acpCategory(
  kind: ToolKind | undefined,
  title?: string | null,
  rawInput?: unknown,
): TaskStepCategory | undefined {
  if (mcpToolInfo({ title, rawInput })) return 'mcp';
  if (kind === 'read') return 'read';
  if (kind === 'search') return 'search';
  if (kind === 'edit' || kind === 'delete' || kind === 'move') return 'edit';
  if (kind === 'execute') return 'command';
  if (kind === 'fetch') return 'web';
  return undefined;
}

function flushAcpThought(turn: WorkerTurn, state: RecordState): void {
  const thought = state.thoughtBuf.trim();
  if (!thought) return;
  const itemId = `acp-thought:${state.thoughtSeq}`;
  state.thoughtBuf = '';
  state.thoughtSeq += 1;
  turn.step({
    id: itemId,
    kind: 'thought',
    title: t('task.session.thoughtTitle'),
    status: 'done',
    detail: thought,
  });
}

function flushAcpText(turn: WorkerTurn, state: RecordState): void {
  const text = state.textBuf.trim();
  if (!text) return;
  const itemId = `acp-text:${state.textSeq}`;
  state.textBuf = '';
  state.textSeq += 1;
  turn.step({
    id: itemId,
    kind: 'text',
    title: '',
    status: 'done',
    detail: text,
  });
}

function flushAcpStreams(turn: WorkerTurn, state: RecordState): void {
  flushAcpThought(turn, state);
  flushAcpText(turn, state);
}

interface CallInput {
  title?: string;
  rawInput?: unknown;
  locations?: { path: string }[];
}

/** Keep what a tool call or its update says it will do; later updates fill in or replace it. */
function rememberInput(
  inputs: Map<string, CallInput>,
  id: string,
  update: { title?: string | null; rawInput?: unknown; locations?: { path: string }[] | null },
): void {
  const known = inputs.get(id) ?? {};
  inputs.set(id, {
    ...known,
    ...(update.title ? { title: update.title } : {}),
    ...(update.rawInput === undefined ? {} : { rawInput: update.rawInput }),
    ...(update.locations && update.locations.length > 0 ? { locations: update.locations } : {}),
  });
}

function recordAutonomousAcpAudit(
  turn: WorkerTurn,
  toolCallId: string,
  kind: ToolKind | undefined,
  status: 'done' | 'failed',
  output: string | undefined,
  state: RecordState,
): void {
  const input = state.inputs.get(toolCallId);
  state.inputs.delete(toolCallId);
  const wasAutoApproved = state.autoApprovedIds.delete(toolCallId);
  const resolvedKind = kind ?? (wasAutoApproved ? 'other' : undefined);
  if (!state.autonomous || !resolvedKind) return;
  if (!wasAutoApproved && !ACP_AUDITABLE_KINDS.has(resolvedKind)) return;
  // One record per call: the gate already recorded a call it was asked about.
  if (state.askedIds.has(toolCallId) || state.recordedIds.has(toolCallId)) return;
  state.recordedIds.add(toolCallId);
  const audit = autonomousAudit(
    { kind: resolvedKind, ...input },
    {
      taskId: turn.taskId,
      runtime: '',
      workspace: turn.cwd,
      sandboxed: state.sandboxed,
      ...(turn.branch ? { branch: turn.branch } : {}),
    },
    status,
    output,
  );
  turn.recordWorkspaceAudit?.({
    ...audit,
    approvalMode: turn.approvalMode ?? 'ask',
  });
}

/** The agent's progress, as steps in the task's record. */
function record(
  turn: WorkerTurn,
  update: SessionUpdate,
  state: RecordState,
  scope: { sessionId?: string; isSubagent?: boolean } = {},
): void {
  const { pending, kinds, pendingSources } = state;
  const isSubagent = scope.isSubagent === true;
  const scopedToolId = (toolCallId: string) =>
    isSubagent && scope.sessionId ? `${scope.sessionId}:${toolCallId}` : toolCallId;
  if (update.sessionUpdate === 'plan') {
    if (isSubagent) return;
    const rawEntries = (update as { entries?: unknown }).entries;
    if (Array.isArray(rawEntries)) {
      const entries: RawPlanEntry[] = rawEntries.flatMap((item) => {
        if (!item || typeof item !== 'object') return [];
        const rec = item as Record<string, unknown>;
        return [
          {
            text: rec['content'] ?? rec['text'],
            ...(rec['detail'] === undefined ? {} : { detail: rec['detail'] }),
            status: rec['status'],
          },
        ];
      });
      turn.onPlan?.(entries);
    }
    return;
  }
  if (update.sessionUpdate === 'agent_thought_chunk' && update.content.type === 'text') {
    if (isSubagent) return;
    const chunk = update.content.text;
    if (chunk) {
      state.thoughtBuf += chunk;
      turn.onDelta?.({
        itemId: `acp-thought:${state.thoughtSeq}`,
        kind: 'thought',
        delta: chunk,
      });
    }
    return;
  }
  if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
    if (isSubagent) return;
    const chunk = update.content.text;
    if (chunk) {
      flushAcpThought(turn, state);
      state.textBuf += chunk;
      turn.onDelta?.({
        itemId: `acp-text:${state.textSeq}`,
        kind: 'text',
        delta: chunk,
      });
    }
    return;
  }
  if (update.sessionUpdate === 'tool_call') {
    if (!isSubagent) flushAcpStreams(turn, state);
    const id = scopedToolId(update.toolCallId);
    kinds.set(id, update.kind);
    rememberInput(state.inputs, id, update);
    const formattedTitle = formatAcpStepTitle(update.title, update.kind, update.rawInput);
    const category = acpCategory(update.kind, update.title, update.rawInput);
    const sources = extractAcpSources(update, update.kind, turn.cwd);
    if (update.status === 'completed') {
      if (sources.length > 0) turn.onSources?.(sources);
    } else if (update.status !== 'failed' && sources.length > 0) {
      pendingSources.set(id, sources);
    }
    turn.step({
      id,
      kind: 'tool',
      ...(category ? { category } : {}),
      title: formattedTitle,
      status:
        update.status === 'failed' ? 'failed' : update.status === 'completed' ? 'done' : 'running',
      ...(update.rawInput === undefined
        ? {}
        : { detail: JSON.stringify(update.rawInput, null, 2) }),
    });
    if (update.status === 'completed' || update.status === 'failed') {
      recordAutonomousAcpAudit(
        turn,
        id,
        update.kind,
        update.status === 'completed' ? 'done' : 'failed',
        undefined,
        state,
      );
      kinds.delete(id);
    }
  } else if (update.sessionUpdate === 'tool_call_update') {
    const id = scopedToolId(update.toolCallId);
    const kind = update.kind ?? kinds.get(id);
    if (update.kind != null) kinds.set(id, update.kind);
    rememberInput(state.inputs, id, update);
    const mergedSources = mergeObservedSources(
      pendingSources.get(id),
      extractAcpSources(update, kind ?? undefined, turn.cwd),
    );
    if (update.status !== 'completed' && update.status !== 'failed') {
      if (mergedSources.length > 0) pendingSources.set(id, mergedSources);
      return;
    }
    if (update.status === 'completed' && mergedSources.length > 0) {
      turn.onSources?.(mergedSources);
    }
    pendingSources.delete(id);
    const output = (update.content ?? []).flatMap((c) =>
      c.type === 'content' && c.content.type === 'text' ? [c.content.text] : [],
    );
    const remembered = state.inputs.get(id);
    const title = update.title
      ? formatAcpStepTitle(update.title, kind, update.rawInput ?? remembered?.rawInput)
      : '';
    const detail = output.length ? output.join('\n') : undefined;
    const category = acpCategory(
      kind ?? undefined,
      update.title ?? remembered?.title,
      update.rawInput ?? remembered?.rawInput,
    );
    turn.step({
      id,
      kind: 'tool',
      ...(category ? { category } : {}),
      title,
      status: update.status === 'completed' ? 'done' : 'failed',
      ...(detail ? { detail } : {}),
    });
    const settledStatus = update.status === 'completed' ? 'done' : 'failed';
    const pendingAllowed = pending.get(id);
    if (pendingAllowed) {
      pendingAllowed.settle(settledStatus);
      pending.delete(id);
      state.inputs.delete(id);
    } else {
      recordAutonomousAcpAudit(turn, id, kind, settledStatus, detail, state);
    }
    kinds.delete(id);
  }
}
