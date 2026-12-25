// The always-on service. It owns the state directory, serves the API on this machine, runs the
// plugins the user turned on (which keep Needs you current from their event sources), and runs the
// main assistant and the tasks it hands out.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin } from '@quokka/plugin-sdk';
import { DEFAULT_MOBILE_UPDATES_DIR, MobileUpdatesSync } from './api/mobile-updates.ts';
import { serveApi } from './api/server.ts';
import { ApprovalGate, type GateOptions } from './approvals/gate.ts';
import { t } from '@quokka/strings';
import { UserError } from './shared/errors.ts';
import { acpRuntime, runAcpTurn, type AcpRuntime } from './tasks/acp-worker.ts';
import { codexRuntime } from './tasks/codex-worker.ts';
import { claudeRuntime } from './tasks/claude-worker.ts';
import { detectExternalAgents } from './tasks/detect.ts';
import { piCliRuntime } from './tasks/pi-cli-worker.ts';
import type { WorkerRuntime } from './tasks/worker.ts';
import { TaskRunner, type RunnerOptions } from './tasks/runner.ts';
import { createClosureJudge } from './tasks/closure-suggester.ts';
import { TaskWatchReconciler } from './tasks/watch-reconciler.ts';
import { TaskWatchdog, type WatchdogOptions } from './tasks/watchdog.ts';
import { NeedsYouActions } from './needs-you/actions.ts';
import type { FeishuOptions } from '@quokka/plugin-feishu';
import type { RunGh } from '@quokka/plugin-github';
import type { WebOptions } from '@quokka/plugin-web';
import type { CloneRepo } from './tasks/repos.ts';
import { BUILT_IN_BEFORE, DEFAULT_ON, bundledPlugins } from './plugins/bundled.ts';
import { catalogPlugins, loadOfficialCatalog } from './plugins/catalog.ts';
import { customMcpPlugin, loadCustomMcpRecords } from './plugins/custom-mcp.ts';
import { PluginHost, pluginKey, type RunProgram } from './plugins/host.ts';
import { QuokkaMcpGateway } from './mcp/gateway.ts';
import type { McpPluginOptions } from './mcp/plugin.ts';
import { signInPath } from './api/web-session.ts';
import { Ledger } from './platform/ledger.ts';
import { repairGitConfigEnvironment } from './platform/process.ts';
import { restrictSecrets } from './platform/secrets-acl.ts';
import { lockState, type StateLock } from './platform/state-lock.ts';
import { ensureApiToken, ensureStopToken, statePaths, type StatePaths } from './platform/state.ts';
import { MainAssistant } from './assistant/assistant.ts';
import { AttachmentStore } from './assistant/attachments.ts';
import {
  fastModelSpec,
  loadFastRuntime,
  loadRuntime,
  readyFastLabel,
  readyLabel,
  readyVision,
  type AssistantRuntime,
} from './assistant/config.ts';
import { RepoTasks } from './tasks/repo-tasks.ts';
import { ensureBrief, Scheduler } from './routines/scheduler.ts';
import { RoutineControl } from './routines/control.ts';
import { SettingsControl, workspaceDays } from './settings/control.ts';
import { SkillControl } from './skills/control.ts';
import { SkillRegistry } from './skills/store.ts';
import { MemoryControl } from './memory/control.ts';
import { Dreamer, type DreamerOptions } from './memory/dream.ts';
import { Housekeeping } from './platform/housekeeping.ts';
import { piJudge, type ApprovalJudge } from './approvals/judge.ts';
import { normalizePiUsage } from './usage/store.ts';
import { DevicesControl } from './devices/control.ts';
import { CloudflareTunnel, ledgerStore, type CloudflaredCommand } from './devices/cloudflare.ts';
import { TailscaleServe, type CheckReach, type RunTailscale } from './devices/tailscale.ts';
import { InboxWorker } from './proactivity/inbox.ts';
import { ToolDiffObserver } from './proactivity/observer.ts';
import { OpenLoopEngine, type OpenLoopEngineOptions } from './proactivity/loops.ts';
import { DeferredCallManager, registerBuiltinDeferredHandlers } from './proactivity/deferred.ts';
import { WarmPrecomputer, type WarmPrecomputerOptions } from './proactivity/warm-precompute.ts';
import { QuarantinedReader } from './proactivity/camel.ts';
import {
  ProactiveDecisionEngine,
  type ProactiveDecisionEngineOptions,
} from './proactivity/decision.ts';
import { TrackBPreparer } from './proactivity/preparer.ts';
import {
  OutboxDispatcher,
  PROACTIVE_NEEDS_YOU_SOURCE,
  type OutboxDispatcherOptions,
} from './proactivity/outbox.ts';
import {
  registerSpecActivationHandler,
  SPEC_ACTIVATE_DEFERRED_TOOL,
  SpecEvolutionEngine,
  type SpecEvolutionEngineOptions,
} from './proactivity/evolution.ts';
import { ProactivityControl } from './proactivity/control.ts';

export interface Daemon {
  readonly paths: StatePaths;
  readonly ledger: Ledger;
  /** Every action with an effect asks here first. */
  readonly gate: ApprovalGate;
  readonly tasks: TaskRunner;
  readonly plugins: PluginHost;
  readonly skills: SkillRegistry;
  readonly mcpGateway: QuokkaMcpGateway;
  readonly assistant: MainAssistant;
  readonly scheduler: Scheduler;
  readonly dreamer: Dreamer;
  readonly watchdog: TaskWatchdog;
  readonly watchReconciler: TaskWatchReconciler;
  readonly inboxWorker: InboxWorker;
  readonly observer: ToolDiffObserver;
  readonly openLoopEngine: OpenLoopEngine;
  readonly deferredCalls: DeferredCallManager;
  readonly warmPrecomputer: WarmPrecomputer;
  readonly quarantinedReader: QuarantinedReader;
  readonly decisionEngine: ProactiveDecisionEngine;
  readonly trackBPreparer: TrackBPreparer;
  readonly outboxDispatcher: OutboxDispatcher;
  readonly specEvolution: SpecEvolutionEngine;
  /** Where the daemon listens, such as http://127.0.0.1:4747. The API is under /api. */
  readonly url: string;
  /** A link that signs a browser in to the web app, valid for ten minutes. */
  signInUrl(): string;
  /** Settles once the daemon has stopped, whoever asked. */
  readonly stopped: Promise<void>;
  /** Stop and release the state directory. Safe to call more than once. */
  stop(): Promise<void>;
}

export interface DaemonOptions {
  stateDir: string;
  /** The API's port on 127.0.0.1; 0, the default, picks a free one. */
  port?: number;
  /** The built web app; apps/web/dist by default. */
  webRoot?: string;
  /** The bundled official plugin catalog JSON; apps/daemon/catalog/official.json by default. */
  catalogPath?: string;
  /** Override candidate directories for mobile OTA bundles (used in tests). */
  mobileUpdatesDirs?: (string | undefined)[];
  /** Override base URL for rolling mobile OTA release sync (used in tests). */
  mobileOtaBaseUrl?: string;
  /** Gate options. */
  gate?: GateOptions;
  /** The runtimes workers can use; agy, pi, codex, and claude by default. */
  runtimes?: Record<string, WorkerRuntime>;
  /** The worker when the user has not picked one in Settings; the first runtime by default. */
  defaultRuntime?: string;
  /**
   * Replace `gh` and cloning in the GitHub plugin, for tests. Replacing `gh` also stops it reading
   * notifications unless `poll` says otherwise.
   */
  github?: { run?: RunGh; clone?: CloneRepo; poll?: boolean };
  /** Replaces the Feishu connection, for tests. */
  feishu?: FeishuOptions;
  /** Replaces web search and fetch I/O, for tests. */
  web?: WebOptions;
  /** Replaces MCP HTTP/OAuth I/O, for tests. */
  mcp?: McpPluginOptions;
  /** The plugins that can be turned on; the bundled ones by default. */
  plugins?: Plugin[];
  /** Turn these plugins on at start, as if the user had, for tests. */
  pluginsOn?: string[];
  /** Replaces running the programs plugins declare, for tests. */
  runProgram?: RunProgram;
  /** Replaces agy's ACP turn, for tests. */
  runTurn?: typeof runAcpTurn;
  /** Replaces the model set up with `quokka assistant`, for tests. */
  assistantRuntime?: () => Promise<AssistantRuntime | undefined>;
  /** Replaces the optional background fast model (judge, closure, triage, summaries), for tests. */
  fastRuntime?: () => Promise<AssistantRuntime | undefined>;
  /**
   * The approval model for Auto; by default the main assistant's model. null leaves Auto
   * unavailable, for tests.
   */
  judge?: ApprovalJudge | null;
  /** Create the daily brief on first start; true by default. */
  createBrief?: boolean;
  /** How often due routines are looked for; 30 seconds by default. */
  routineIntervalMs?: number;
  /** How soon after start due routines are first checked; 20 seconds by default. */
  routineFirstMs?: number;
  /** When the first housekeeping round runs after start; a minute by default. */
  housekeepingFirstMs?: number;
  /** Overrides for background Dreaming schedule/thresholds (used in tests). */
  dream?: Omit<DreamerOptions, 'ledger' | 'runtime' | 'isBusy'>;
  /** Overrides for the background Open Loop engine (used in tests). */
  openLoops?: Omit<OpenLoopEngineOptions, 'ledger' | 'observer'>;
  /** Overrides for Track A Warm Precomputer (used in tests). */
  warmPrecompute?: Omit<
    WarmPrecomputerOptions,
    'ledger' | 'plugins' | 'fastRuntime' | 'runtime' | 'isBusy'
  >;
  /** Overrides for the Constrained POMDP decision engine (used in tests). */
  decision?: Omit<
    ProactiveDecisionEngineOptions,
    'ledger' | 'reader' | 'outbox' | 'preparer' | 'isAssistantBusy'
  >;
  /** Overrides for the focus-protected Outbox dispatcher (used in tests). */
  outbox?: Omit<OutboxDispatcherOptions, 'ledger' | 'isAssistantBusy'>;
  /** Overrides for the weekly counterfactual Spec Evolution engine (used in tests). */
  evolution?: Omit<SpecEvolutionEngineOptions, 'ledger' | 'gate' | 'runtime' | 'isBusy'>;
  /** Overrides for the background Task Watchdog schedule/thresholds (used in tests). */
  watchdog?: Omit<WatchdogOptions, 'ledger' | 'onAlert'>;
  /** Override daemon-side Closure Judge; null disables it in tests. */
  judgeClosure?: RunnerOptions['judgeClosure'] | null;
  /** Overrides for external read-only skill discovery directories (pass `[]` in tests). */
  skills?: { externalDirs?: string[] };
  /** Replace the tailscale CLI and the end-to-end check, for tests. */
  tailscale?: { run?: RunTailscale; check?: CheckReach };
  /** Replace cloudflared and the end-to-end check, for tests. */
  cloudflare?: {
    command?: CloudflaredCommand;
    check?: CheckReach;
    connectMs?: number;
    pollMs?: number;
  };
  /** How often a live event stream sends a comment line; 25 seconds by default. */
  heartbeatMs?: number;
}

/**
 * agy, Google's Antigravity CLI, signed in by the user, through its ACP server. Its own sandbox
 * and native approval mode (`default`, `accept-edits`, `auto` via ACP `session/set_mode`) govern
 * standard turns; `full-access` launches without `--sandbox` and with
 * `--dangerously-skip-permissions` plus client-side fallback for residual prompts, while Quokka
 * still hard-blocks `acp.switch_mode` and enforces its own confirm floor on Quokka MCP tools.
 */
export const AGY: AcpRuntime = {
  name: 'agy',
  command: 'agy',
  args: ['acp', '--disable-telemetry', '--sandbox'],
  env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
  mode: 'auto',
  modeConfig: {
    'full-access': {
      args: ['acp', '--disable-telemetry', '--dangerously-skip-permissions'],
      sandboxed: false,
      autoApprovePermissions: true,
    },
  },
  approvalModes: () => [
    {
      id: 'default',
      label: t('worker.mode.agy.default.label'),
      description: t('worker.mode.agy.default.desc'),
    },
    {
      id: 'accept-edits',
      label: t('worker.mode.agy.acceptEdits.label'),
      description: t('worker.mode.agy.acceptEdits.desc'),
    },
    {
      id: 'auto',
      label: t('worker.mode.agy.auto.label'),
      description: t('worker.mode.agy.auto.desc'),
    },
    {
      id: 'full-access',
      label: t('worker.mode.agy.fullAccess.label'),
      description: t('worker.mode.agy.fullAccess.desc'),
    },
  ],
  isolation: 'workspace-sandbox',
  versionArgs: ['--version'],
  updateArgs: ['update'],
};

/** The setting that names the worker tasks use when they name none. */
export const WORKER_KEY = 'worker.runtime';
/** The setting that turns workspace cleanup on, with its days. */
export const CLEANUP_KEY = 'cleanup.workspaceDays';

/** Take the state directory, or throw a UserError when another daemon or a restore holds it. */
export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  // Before anything runs git, here or in a worker.
  repairGitConfigEnvironment();
  const paths = statePaths(options.stateDir);
  const lock: StateLock = await lockState(paths.root);
  let ledger: Ledger | undefined;
  try {
    mkdirSync(paths.root, { recursive: true });
    // Before the first credential is written, so it never exists with a wider ACL.
    restrictSecrets(paths.secrets);
    const token = ensureStopToken(paths);
    const fresh = !existsSync(paths.ledger);
    ledger = Ledger.open(paths.ledger);
    // What was part of Quokka before plugins existed stays on for an install that had it;
    // a fresh install records it off, so its next start is not taken for an old install.
    for (const id of BUILT_IN_BEFORE)
      if (ledger.setting(pluginKey(id)) === undefined)
        ledger.setSetting(pluginKey(id), fresh ? 'off' : 'on');
    if (options.plugins === undefined)
      for (const id of DEFAULT_ON)
        if (ledger.setting(pluginKey(id)) === undefined) ledger.setSetting(pluginKey(id), 'on');
    for (const id of options.pluginsOn ?? []) ledger.setSetting(pluginKey(id), 'on');
    const apiToken = ensureApiToken(paths);
    const opened = ledger;
    const assistantRuntime = options.assistantRuntime ?? (() => loadRuntime(opened, paths.secrets));
    const fastRuntime =
      options.fastRuntime ??
      options.assistantRuntime ??
      (() => loadFastRuntime(opened, paths.secrets));
    // A model is set up: always so when tests replace it.
    const assistantReady = () =>
      options.assistantRuntime !== undefined || readyLabel(opened, paths.secrets) !== undefined;
    const fastReady = () =>
      options.fastRuntime !== undefined ||
      options.assistantRuntime !== undefined ||
      readyFastLabel(opened, paths.secrets) !== undefined;
    const judge =
      options.judge === null
        ? undefined
        : (options.judge ??
          piJudge({
            runtime: fastRuntime,
            ready: fastReady,
            failed: t('approval.why.judgeFailed'),
            onUsage: ({ provider, model, usage: rawUsage }) => {
              const usage = normalizePiUsage(rawUsage);
              if (!usage) return;
              opened.usage.record({
                source: 'approval-judge',
                runtime: 'assistant',
                ...(provider ? { provider } : {}),
                ...(model ? { model } : {}),
                reported: true,
                input: usage.input,
                output: usage.output,
                cacheRead: usage.cacheRead,
                cacheWrite: usage.cacheWrite,
                total: usage.total,
                calls: usage.calls,
              });
            },
          }));
    const gate = new ApprovalGate(ledger, {
      ...(judge ? { judge } : {}),
      ...options.gate,
      blockRules: [
        ...(options.gate?.blockRules ?? []),
        // A worker that switched to its own permissive mode would stop asking the gate.
        (op) => (op.tool === 'acp.switch_mode' ? t('worker.keepMode') : undefined),
      ],
    });
    let pluginsRef: PluginHost | undefined;
    const runtimes: Record<string, WorkerRuntime> = options.runtimes ?? {
      agy: acpRuntime(AGY, options.runTurn),
      pi: piCliRuntime({ stateRoot: paths.root }),
      codex: codexRuntime(),
      claude: claudeRuntime(),
    };
    const skills = new SkillRegistry({
      ledger,
      managedDir: paths.skills,
      ...(options.skills?.externalDirs !== undefined
        ? { externalDirs: options.skills.externalDirs }
        : {}),
    });
    const fallback = options.defaultRuntime ?? Object.keys(runtimes)[0]!;
    let assistantRef: MainAssistant | undefined;
    let watchdogRef: TaskWatchdog | undefined;
    let mcpGatewayRef: QuokkaMcpGateway | undefined;
    let apiUrl: string | undefined;
    const closureJudge =
      options.judgeClosure === null
        ? undefined
        : (options.judgeClosure ??
          createClosureJudge({
            runtime: fastRuntime,
            ready: () =>
              options.fastRuntime !== undefined ||
              (options.assistantRuntime === undefined &&
                readyFastLabel(opened, paths.secrets) !== undefined),
            onUsage: ({ provider, model, usage: rawUsage }) => {
              const sample = normalizePiUsage(rawUsage);
              if (!sample) return;
              opened.usage.record({
                source: 'task',
                runtime: 'pi',
                ...(provider ? { provider } : {}),
                ...(model ? { model } : {}),
                reported: true,
                input: sample.input,
                output: sample.output,
                cacheRead: sample.cacheRead,
                cacheWrite: sample.cacheWrite,
                total: sample.total,
                calls: 1,
              });
            },
          }));
    const tasks = new TaskRunner({
      ledger,
      gate,
      workspaces: paths.workspaces,
      runtimes,
      skills,
      get mcpGateway() {
        return mcpGatewayRef;
      },
      defaultRuntime: () => {
        const picked = opened.setting(WORKER_KEY);
        if (picked && runtimes[picked]) return picked;
        if (options.defaultRuntime) return fallback;
        // Prefer the first available external CLI when the user has not picked one in Settings.
        const available = Object.entries(runtimes).find(
          ([, rt]) => rt.unavailable?.() === undefined,
        );
        return available ? available[0] : fallback;
      },
      repoProvider: () => pluginsRef?.repositories(),
      onTaskEnded: (task) => {
        watchdogRef?.check();
        assistantRef?.notifyTaskEnded(task);
      },
      enabledCapabilities: () =>
        (pluginsRef?.list() ?? []).filter((p) => p.on).map((p) => p.name || p.id),
      ...(closureJudge ? { judgeClosure: closureJudge } : {}),
    });
    const github = options.github;
    const mcpOptions: McpPluginOptions = {
      secretsDir: paths.secrets,
      onChange: () => opened.events.append({ type: 'settings.changed' }),
      ...options.mcp,
    };
    const plugins: PluginHost = new PluginHost({
      ledger,
      gate,
      plugins: options.plugins ?? [
        ...bundledPlugins({
          github: {
            ...(github?.run ? { run: github.run } : {}),
            ...(github?.clone ? { clone: github.clone } : {}),
            poll: github?.poll ?? github?.run === undefined,
          },
          ...(options.feishu ? { feishu: options.feishu } : {}),
          ...(options.web ? { web: options.web } : {}),
        }),
        ...catalogPlugins(loadOfficialCatalog(options.catalogPath), mcpOptions),
      ],
      secrets: paths.secrets,
      startRepoTask: (task) => repoTasks.start(task),
      act: (id) => actions.act(id),
      send: async (text, sendOptions) => {
        const items = [...(sendOptions?.images ?? []), ...(sendOptions?.attachments ?? [])];
        const ids: string[] = [];
        try {
          for (const item of items) {
            ids.push(
              assistant.uploadAttachment(Buffer.from(item.bytes), item.mimeType, item.filename).id,
            );
          }
          return await assistant.send(
            text,
            sendOptions?.about,
            ids.length > 0 ? ids : undefined,
            undefined,
            sendOptions?.channel ? { channel: sendOptions.channel } : undefined,
          );
        } catch (err) {
          if (ids.length > 0) assistant.deleteOrphanAttachments(ids);
          throw err;
        }
      },
      readAttachment: (id) => {
        const found = assistant.readAttachment(id);
        if (!found) return undefined;
        return {
          meta: found.meta,
          bytes: new Uint8Array(found.bytes.buffer, found.bytes.byteOffset, found.bytes.byteLength),
        };
      },
      appOrigins: () => devices.remoteOrigins(),
      ...(options.runProgram ? { run: options.runProgram } : {}),
    });
    pluginsRef = plugins;
    if (options.plugins === undefined) {
      for (const record of loadCustomMcpRecords(ledger)) {
        if (!plugins.has(record.id)) {
          plugins.register(customMcpPlugin(record, mcpOptions), { removable: true });
        }
      }
    }
    const repoTasks = new RepoTasks({
      ledger,
      gate,
      tasks,
      reposDir: paths.repos,
      provider: () => plugins.repositories(),
    });
    let outboxDispatcherRef: OutboxDispatcher | undefined;
    const actions = new NeedsYouActions({
      ledger,
      gate,
      plugins,
      onAct: (item) => {
        if (item.source === PROACTIVE_NEEDS_YOU_SOURCE) {
          outboxDispatcherRef?.recordEngagement({ needsYouId: item.id }, 'acted');
        }
      },
      onDismiss: (item) => {
        if (item.source === PROACTIVE_NEEDS_YOU_SOURCE) {
          outboxDispatcherRef?.recordDismissal({ needsYouId: item.id });
        }
      },
    });
    const attachments = new AttachmentStore(ledger, paths.attachments);
    const open = ledger;
    let schedulerRef: Scheduler | undefined;
    let warmPrecomputerRef: WarmPrecomputer | undefined;
    let openLoopEngineRef: OpenLoopEngine | undefined;
    const assistant = new MainAssistant({
      ledger,
      gate,
      tasks,
      actions,
      repoTasks,
      plugins,
      skills,
      attachments,
      reposDir: paths.repos,
      watchdogAlerts: () => watchdogRef?.alerts() ?? [],
      runRoutineNow: (id) => {
        const routine = open.routines.get(id);
        if (!routine || !schedulerRef) return;
        void schedulerRef.runNow(id);
      },
      onUserMessage: () => warmPrecomputerRef?.abortCurrent(),
      onEngageNeedsYouItem: (itemId) => {
        outboxDispatcherRef?.recordEngagement({ needsYouId: itemId }, 'acted');
      },
      runtime: assistantRuntime,
      fastRuntime,
      label: () => readyLabel(open, paths.secrets),
      vision: () => readyVision(open, paths.secrets),
    });
    assistantRef = assistant;
    if (options.createBrief !== false) ensureBrief(ledger);
    let watchReconcilerRef: TaskWatchReconciler | undefined;
    const scheduler = new Scheduler({
      ledger,
      runCheck: (routine, context) => assistant.runRoutine(routine, context),
      onRoutineRan: (routine, outcome, now) => {
        openLoopEngineRef?.onRoutineRan(routine, outcome, now);
        watchReconcilerRef?.onRoutineRan(routine, outcome, now);
      },
      ...(options.routineIntervalMs === undefined ? {} : { intervalMs: options.routineIntervalMs }),
      ...(options.routineFirstMs === undefined ? {} : { firstMs: options.routineFirstMs }),
    });
    schedulerRef = scheduler;
    const instance = randomUUID();
    let listening = 0;
    const devices: DevicesControl = new DevicesControl({
      ledger,
      gate,
      // Tailscale first: private to the user's devices, so pairing links go through it when on.
      connectors: [
        new TailscaleServe({
          port: () => listening,
          instance,
          ...options.tailscale,
        }),
        new CloudflareTunnel({
          port: () => listening,
          instance,
          store: ledgerStore(ledger, paths.secrets),
          // Settings shows that the tunnel stopped, without waiting for the next read.
          onExit: () => void devices.refresh().catch((err: unknown) => console.error(err)),
          ...options.cloudflare,
        }),
      ],
    });
    const settings = new SettingsControl({
      ledger,
      gate,
      secrets: paths.secrets,
      tasks,
      workerKey: WORKER_KEY,
      cleanupKey: CLEANUP_KEY,
      devices,
      plugins,
      mcpOptions,
      detectedAgents: () => detectExternalAgents(),
      reposDir: paths.repos,
    });
    const dreamer = new Dreamer({
      ledger,
      runtime: assistantRuntime,
      isBusy: () => assistant.isWorking(),
      ...options.dream,
    });
    const observer = new ToolDiffObserver({ ledger, plugins });
    const openLoopEngine = new OpenLoopEngine({
      ledger,
      observer,
      ...options.openLoops,
    });
    openLoopEngineRef = openLoopEngine;
    const deferredCalls = new DeferredCallManager({
      ledger,
      gate,
      plugins,
      onSettled: (approvalId, state) => {
        if (state !== 'denied' && state !== 'expired' && state !== 'void') return;
        const call = open.proactivity.deferred.get(approvalId);
        if (call?.toolName === SPEC_ACTIVATE_DEFERRED_TOOL) {
          const candidateVersion = Number(call.toolArgs['candidateVersion']);
          if (Number.isInteger(candidateVersion)) {
            open.proactivity.specs.reject(candidateVersion);
          }
        }
      },
    });
    registerBuiltinDeferredHandlers(deferredCalls, { ledger, actions });
    registerSpecActivationHandler(deferredCalls, ledger);
    const warmPrecomputer = new WarmPrecomputer({
      ledger,
      plugins,
      fastRuntime,
      runtime: assistantRuntime,
      isBusy: () => assistant.isWorking(),
      ...options.warmPrecompute,
    });
    warmPrecomputerRef = warmPrecomputer;
    const quarantinedReader = new QuarantinedReader({
      ledger,
      fastRuntime,
      fallbackRuntime: assistantRuntime,
      allowMainFallback: false,
    });
    const outboxDispatcher = new OutboxDispatcher({
      ledger,
      isAssistantBusy: () => assistant.isWorking(),
      ...options.outbox,
    });
    outboxDispatcherRef = outboxDispatcher;
    const trackBPreparer = new TrackBPreparer({
      ledger,
      gate,
      plugins,
      outbox: outboxDispatcher,
      fastRuntime,
      fallbackRuntime: assistantRuntime,
      allowMainFallback: false,
    });
    const decisionEngine = new ProactiveDecisionEngine({
      ledger,
      reader: quarantinedReader,
      outbox: outboxDispatcher,
      preparer: trackBPreparer,
      isAssistantBusy: () => assistant.isWorking(),
      ...options.decision,
    });
    const specEvolution = new SpecEvolutionEngine({
      ledger,
      gate,
      runtime: assistantRuntime,
      isBusy: () => assistant.isWorking(),
      ...options.evolution,
    });
    const inboxWorker = new InboxWorker({
      inbox: ledger.inbox,
      handlers: {
        approval_resolved: (event) => deferredCalls.handleApprovalResolved(event),
        observer_delta: async (event) => {
          await decisionEngine.handleInboxEvent(event);
        },
        timer_due: async (event) => {
          await decisionEngine.handleInboxEvent(event);
        },
        task_ended: () => {
          outboxDispatcher.flushDue();
        },
      },
    });
    const proactivity = new ProactivityControl({
      ledger,
      gate,
      outbox: outboxDispatcher,
      evolution: specEvolution,
      triageTier: () => decisionEngine.currentTier(),
    });
    const memory = new MemoryControl({ ledger, gate, dreamer });
    const skillControl = new SkillControl({ registry: skills, gate, ledger });
    const mcpGateway = new QuokkaMcpGateway({
      plugins,
      gate,
      skills,
      localOrigin: () => apiUrl,
    });
    mcpGatewayRef = mcpGateway;
    const mobileUpdatesDir = join(paths.root, 'mobile-updates');
    const mobileOtaSyncEnabled =
      process.env['QUOKKA_MOBILE_OTA_SYNC'] !== '0' && process.env['NODE_ENV'] !== 'test';
    const mobileUpdatesSync =
      options.mobileOtaBaseUrl !== undefined || (mobileOtaSyncEnabled && options.port !== undefined)
        ? new MobileUpdatesSync({
            targetDir: mobileUpdatesDir,
            ...(options.mobileOtaBaseUrl ? { baseUrl: options.mobileOtaBaseUrl } : {}),
            ...(process.env['QUOKKA_MOBILE_OTA_URL']
              ? { baseUrl: process.env['QUOKKA_MOBILE_OTA_URL'] }
              : {}),
          })
        : undefined;
    const api = await serveApi({
      ledger,
      gate,
      tasks,
      repoTasks,
      actions,
      assistant,
      routines: new RoutineControl({ ledger, gate, scheduler }),
      settings,
      memory,
      proactivity,
      skills: skillControl,
      mcpGateway,
      devices,
      instance,
      token: apiToken,
      port: options.port ?? 0,
      ...(options.webRoot === undefined ? {} : { webRoot: options.webRoot }),
      ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
      ...(process.env['QUOKKA_DEV_LOCAL_PAIRING']?.trim() === '1' ? { devLocalPairing: true } : {}),
      mobileUpdatesDirs: options.mobileUpdatesDirs ?? [
        mobileUpdatesDir,
        DEFAULT_MOBILE_UPDATES_DIR,
      ],
      ...(mobileUpdatesSync ? { mobileUpdatesSync } : {}),
    });
    if (mobileUpdatesSync) void mobileUpdatesSync.sync(true);
    apiUrl = api.url;
    listening = Number(new URL(api.url).port);
    // Whether Tailscale is already serving us, so devices get in from the first request; starts the
    // Cloudflare tunnel the user left on.
    void devices.refresh().catch((err: unknown) => console.error(err));
    const housekeeping = new Housekeeping({
      ledger,
      workspaceDays: () => workspaceDays(opened, CLEANUP_KEY),
      workspacesRoot: paths.workspaces,
      pruneAttachments: (beforeMs) => attachments.pruneOrphans(beforeMs),
      ...(options.housekeepingFirstMs === undefined
        ? {}
        : { firstMs: options.housekeepingFirstMs }),
    });
    const watchdog = new TaskWatchdog({
      ledger,
      onAlert: (alert) => assistant.notifyWatchdogAlert(alert),
      ...options.watchdog,
    });
    watchdogRef = watchdog;
    const stopWatchdogEvents = ledger.events.subscribe((event) => {
      if (
        event.data.type === 'approval.updated' &&
        event.data.approval.state === 'waiting' &&
        event.data.approval.taskId !== 'assistant'
      ) {
        watchdogRef?.check();
      }
    });
    const watchReconciler = new TaskWatchReconciler({
      ledger,
      repoProvider: () => plugins.repositories(),
      observer,
    });
    watchReconcilerRef = watchReconciler;
    let stopping: Promise<void> | undefined;
    let settle!: () => void;
    const stopped = new Promise<void>((resolve) => (settle = resolve));
    // The lock does not keep the process alive, by design; the daemon does until it is stopped.
    const alive = setInterval(() => {}, 1 << 30);
    const stop = () =>
      (stopping ??= (async () => {
        // Writers first, then consumers/readers, then the ledger they share.
        await plugins.stop();
        mcpGateway.close();
        await watchReconciler.stop();
        stopWatchdogEvents();
        await watchdog.stop();
        await housekeeping.stop();
        await specEvolution.stop();
        await warmPrecomputer.stop();
        await dreamer.stop();
        await openLoopEngine.stop();
        await scheduler.stop();
        await inboxWorker.stop();
        await outboxDispatcher.stop();
        gate.closeTimers();
        settings.close();
        await assistant.close();
        await tasks.close();
        await api.close();
        await devices.close();
        open.close();
        await lock.release();
        clearInterval(alive);
        settle();
      })());
    lock.setStopHandler(token, stop);
    plugins.start();
    outboxDispatcher.start();
    inboxWorker.start();
    openLoopEngine.start();
    scheduler.start();
    housekeeping.start();
    watchdog.start();
    watchReconciler.start();
    dreamer.start();
    warmPrecomputer.start();
    specEvolution.start();
    const signInUrl = () => api.url + signInPath(apiToken);
    return {
      paths,
      ledger,
      gate,
      tasks,
      plugins,
      skills,
      mcpGateway,
      assistant,
      scheduler,
      dreamer,
      watchdog,
      watchReconciler,
      inboxWorker,
      observer,
      openLoopEngine,
      deferredCalls,
      warmPrecomputer,
      quarantinedReader,
      decisionEngine,
      trackBPreparer,
      outboxDispatcher,
      specEvolution,
      url: api.url,
      signInUrl,
      stopped,
      stop,
    };
  } catch (err) {
    ledger?.close();
    await lock.release();
    throw err;
  }
}
