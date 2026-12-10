// What the user changes in Settings: the main assistant's model, the approval mode and the grants,
// the plugins that are on, and the audit trail they read. Each change is the user's own press, so it goes through the gate
// without a card (gate.direct) and into the audit trail. The assistant's key is written to its
// secret file and never returned or recorded.
import { dirname } from 'node:path';
import type {
  ApprovalMode,
  AskRule,
  AuditAllowReason,
  AuditAskNextTimeResult,
  AuditEntry,
  AuditFilter,
  AuditPage,
  AuditTaskGroup,
  AuditUndoResult,
  DetectedAgent,
  DirectoryBrowseResult,
  LocalMountMode,
  ModelChoice,
  Settings,
  WorkerModelCatalog,
  WorkerUpdateResult,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { ApprovalGate, Operation } from '../approvals/gate.ts';
import { withMemoryNotes } from '../approvals/grant-memory.ts';
import { assessAuditUndo, executeAuditUndo } from '../approvals/undo.ts';
import {
  PROVIDERS,
  assistantSettings,
  isThinkingLevel,
  configureAssistant,
  SUBSCRIPTIONS,
  fastModelSettings,
  forgetModel,
  gatewayBaseUrl,
  gatewayPresets,
  gatewayUrls,
  hasKey,
  isAuthKind,
  isModelReady,
  keptGatewayKeys,
  keptKeys,
  modelChoices,
  normalizeGatewayBaseUrl,
  runtimeLabel,
  savedModels,
  setFastModelSetting,
  signedInProviders,
} from '../assistant/config.ts';
import { SubscriptionSignIn } from '../assistant/signin.ts';
import { TRIAGE_ENABLED_KEY } from '../needs-you/triage.ts';
import type { AuditRow, Ledger } from '../platform/ledger.ts';
import {
  browseDirectories,
  MAX_MOUNTS,
  MOUNT_ALIAS_RE,
  MOUNT_MODES,
  validateNewMount,
} from '../platform/mounts.ts';
import { prepareProjectChange } from '../platform/projects.ts';
import { getCachedSandboxToolchain } from '../sandbox/toolchain.ts';
import { BUILTIN_RUNTIME_NAME } from '../tasks/builtin-worker.ts';
import { listCachedRepos } from '../tasks/repos.ts';
import type { TaskRunner } from '../tasks/runner.ts';
import { readWorkerConfig, writeWorkerConfig } from '../tasks/worker.ts';
import type { DevicesControl } from '../devices/control.ts';
import type { McpPluginOptions } from '../mcp/plugin.ts';
import { writeStdioEnvSecrets } from '../mcp/plugin.ts';
import {
  customMcpAuditTarget,
  customMcpPlugin,
  loadCustomMcpRecords,
  parseCustomMcpSubmission,
  saveCustomMcpRecords,
} from '../plugins/custom-mcp.ts';
import type { PluginHost } from '../plugins/host.ts';
import { UserError } from '../shared/errors.ts';
import { redact } from '../shared/redact.ts';

export class SettingsError extends Error {
  readonly status: 404 | 409;
  constructor(status: 404 | 409, message: string) {
    super(message);
    this.status = status;
  }
}

const MOUNT_MODE_LABEL: Record<
  LocalMountMode,
  'mounts.mode.readOnly' | 'mounts.mode.readWrite' | 'mounts.mode.gitWorktree'
> = {
  'read-only': 'mounts.mode.readOnly',
  'read-write': 'mounts.mode.readWrite',
  'git-worktree': 'mounts.mode.gitWorktree',
};

const AUDIT_LIMIT = 50;
const AUDIT_MAX = 200;
const AUDIT_QUERY_MAX = 200;
const AUDIT_FILTERS: readonly AuditFilter[] = [
  'all',
  'auto',
  'attention',
  'failed',
  'denied',
  'outside',
];
const KEY_MAX = 512;
const MAX_DAYS = 90;
const WORKER_MODEL_MAX = 200;
const WORKER_THINKING_MAX = 64;
const WORKER_MODELS_TTL_MS = 5 * 60 * 1000;
const WORKER_VERSION_TTL_MS = 10 * 60 * 1000;

const THINKING_LABELS = {
  none: 'thinking.none',
  off: 'thinking.off',
  minimal: 'thinking.minimal',
  low: 'thinking.low',
  medium: 'thinking.medium',
  high: 'thinking.high',
  xhigh: 'thinking.xhigh',
  max: 'thinking.max',
  ultra: 'thinking.ultra',
} as const;

function thinkingLabel(level: string): string {
  const key = THINKING_LABELS[level as keyof typeof THINKING_LABELS];
  return key ? t(key) : level;
}

/** The days set for workspace cleanup, or undefined when it is off. */
export function workspaceDays(ledger: Ledger, key: string): number | undefined {
  const days = Number(ledger.setting(key));
  return Number.isInteger(days) && days >= 1 && days <= MAX_DAYS ? days : undefined;
}

export class SettingsControl {
  private readonly ledger: Ledger;
  private readonly gate: ApprovalGate;
  private readonly secrets: string;
  private readonly tasks: TaskRunner;
  private readonly workerKey: string;
  private readonly cleanupKey: string;
  private readonly devices: DevicesControl | undefined;
  private readonly plugins: PluginHost | undefined;
  private readonly mcpOptions: McpPluginOptions | undefined;
  private readonly detectedAgents: (() => DetectedAgent[]) | undefined;
  private readonly onTriageEnabled: (() => void) | undefined;
  private readonly reposDir: string | undefined;
  private readonly signIn: SubscriptionSignIn;
  private readonly workerModelCache = new Map<
    string,
    { at: number; catalog: WorkerModelCatalog }
  >();
  private readonly workerModelInFlight = new Map<string, Promise<WorkerModelCatalog>>();
  private readonly workerVersionCache = new Map<string, { at: number; version?: string }>();
  private readonly workerVersionInFlight = new Map<string, Promise<string | undefined>>();
  private readonly workerUpdateInFlight = new Map<string, number>();
  private readonly closing = new AbortController();

  constructor(options: {
    ledger: Ledger;
    gate: ApprovalGate;
    secrets: string;
    tasks: TaskRunner;
    /** The setting that names the default worker. */
    workerKey: string;
    /** The setting that holds the days before a workspace is removed. */
    cleanupKey: string;
    /** Paired devices and connections; without them, Settings lists none. */
    devices?: DevicesControl;
    /** The plugins the user can turn on; without them, Settings lists none. */
    plugins?: PluginHost;
    /** Options applied when instantiating user-added custom remote MCP plugins. */
    mcpOptions?: McpPluginOptions;
    /** Scans additional external agent CLIs installed on this computer. */
    detectedAgents?: () => DetectedAgent[];
    /** Called when the user turns on automatic read-only event triage. */
    onTriageEnabled?: () => void;
    /** Cached provider repositories directory (`<stateDir>/repos`) for composer suggestions. */
    reposDir?: string;
  }) {
    this.ledger = options.ledger;
    this.gate = options.gate;
    this.secrets = options.secrets;
    this.tasks = options.tasks;
    this.workerKey = options.workerKey;
    this.cleanupKey = options.cleanupKey;
    this.devices = options.devices;
    this.plugins = options.plugins;
    this.mcpOptions = options.mcpOptions;
    this.detectedAgents = options.detectedAgents;
    this.onTriageEnabled = options.onTriageEnabled;
    this.reposDir = options.reposDir;
    this.signIn = new SubscriptionSignIn({
      ledger: this.ledger,
      secrets: this.secrets,
      changed: () => this.ledger.events.append({ type: 'settings.changed' }),
      signedIn: (provider) =>
        this.record(
          {
            tool: 'settings.assistant-signin',
            what: t('settings.op.signIn', { provider }),
            where: t('settings.where'),
            preview: provider,
          },
          () => {},
        ),
    });
  }

  /** Ends a sign-in or background worker probe/update under way. */
  close(): void {
    this.closing.abort();
    this.signIn.close();
  }

  /** `thisDevice`: the paired device asking, if any. */
  view(thisDevice?: string): Settings {
    const setup = assistantSettings(this.ledger);
    const activeGatewayUrl =
      setup?.auth === 'gateway' ? gatewayBaseUrl(this.ledger, setup.provider) : undefined;
    const full = this.gate.fullAccess();
    return {
      assistant: {
        ...(setup
          ? {
              provider: setup.provider,
              model: setup.model,
              ...(setup.thinking ? { thinking: setup.thinking } : {}),
              ...(setup.auth ? { auth: setup.auth } : {}),
              ...(activeGatewayUrl ? { baseUrl: activeGatewayUrl } : {}),
            }
          : {}),
        hasKey: hasKey(this.ledger, this.secrets),
        keys: keptKeys(this.ledger, this.secrets),
        signedIn: signedInProviders(this.secrets),
        saved: savedModels(this.ledger),
        ...(() => {
          const fastModel = fastModelSettings(this.ledger);
          return fastModel ? { fastModel } : {};
        })(),
        providers: Object.keys(PROVIDERS),
        subscriptions: Object.keys(SUBSCRIPTIONS),
        gateways: gatewayPresets(),
        gatewayUrls: gatewayUrls(this.ledger),
        gatewayKeys: keptGatewayKeys(this.secrets),
        ...(() => {
          const signIn = this.signIn.view();
          return signIn ? { signIn } : {};
        })(),
      },
      approvals: {
        mode: this.gate.mode(),
        auto: this.gate.autoAvailable(),
        fullAccess: full.available,
        ...(full.available
          ? {}
          : {
              fullAccessReason: full.reason,
              ...(full.detail ? { fullAccessDetail: full.detail } : {}),
            }),
      },
      workers: (() => {
        const detected = this.detectedAgents?.();
        const now = Date.now();
        const runtimes = this.tasks.runtimes().map((rt) => {
          const cfg = readWorkerConfig(this.ledger, rt.name);
          const cachedVersion = rt.unavailable ? undefined : this.workerVersionCache.get(rt.name);
          if (
            !rt.unavailable &&
            rt.hasVersion &&
            (!cachedVersion || now - cachedVersion.at >= WORKER_VERSION_TTL_MS)
          ) {
            this.scheduleWorkerVersion(rt.name);
          }
          return {
            name: rt.name,
            ...(rt.unavailable ? { unavailable: rt.unavailable } : {}),
            ...(cachedVersion?.version ? { version: cachedVersion.version } : {}),
            ...(cfg.model ? { model: cfg.model } : {}),
            ...(cfg.thinking ? { thinking: cfg.thinking } : {}),
            ...(cfg.approvalMode ? { approvalMode: cfg.approvalMode } : {}),
            ...(rt.defaultApprovalMode ? { defaultApprovalMode: rt.defaultApprovalMode } : {}),
            ...(rt.approvalModes !== undefined ? { approvalModes: [...rt.approvalModes] } : {}),
            ...(rt.configurable ? { configurable: true } : {}),
            ...(rt.updatable ? { updatable: true } : {}),
            ...(this.workerUpdateInFlight.has(rt.name)
              ? {
                  updating: true,
                  updatingSince: new Date(this.workerUpdateInFlight.get(rt.name)!).toISOString(),
                }
              : {}),
          };
        });
        const builtin = this.tasks.hasBuiltin()
          ? (() => {
              const cfg = readWorkerConfig(this.ledger, BUILTIN_RUNTIME_NAME);
              const tc = getCachedSandboxToolchain();
              const toolchains = [
                ...(tc.shellAvailable === false ? [] : [tc.shell]),
                ...tc.interpreters.map((i) => i.name),
              ];
              return {
                sandboxAvailable: full.available,
                ...(!full.available && full.reason ? { sandboxReason: full.reason } : {}),
                toolchains,
                ...(cfg.model ? { model: cfg.model } : {}),
                ...(cfg.thinking ? { thinking: cfg.thinking } : {}),
              };
            })()
          : undefined;
        return {
          runtime: this.tasks.defaultRuntime(),
          runtimes,
          ...(builtin ? { builtin } : {}),
          ...(detected && detected.length > 0 ? { detected } : {}),
        };
      })(),
      cleanup: (() => {
        const days = workspaceDays(this.ledger, this.cleanupKey);
        return days === undefined ? {} : { workspaceDays: days };
      })(),
      mounts: this.ledger.mounts.list(),
      projects: this.ledger.projects.list(),
      ...(() => {
        const cached = this.reposDir ? listCachedRepos(this.reposDir) : [];
        return cached.length > 0 ? { cachedRepos: cached } : {};
      })(),
      triage: { enabled: this.ledger.setting(TRIAGE_ENABLED_KEY) === 'on' },
      grants: withMemoryNotes(this.ledger, this.gate.grants()),
      askRules: this.gate.askRules(),
      devices: this.devices?.view(thisDevice) ?? { devices: [], connections: [] },
      plugins: this.plugins?.list() ?? [],
    };
  }

  /**
   * Turn a plugin on or off. Turning one off also removes its Needs you items and takes back the
   * grants for its actions; the user sees that before pressing (PRODUCT 7).
   */
  async setPlugin(id: string, body: unknown): Promise<Settings> {
    const on = ((body ?? {}) as Record<string, unknown>)['on'];
    if (typeof on !== 'boolean') throw new UserError(t('api.badBody'));
    const plugin = this.plugins?.list().find((p) => p.id === id);
    if (!plugin || !this.plugins) throw new SettingsError(404, t('plugin.notFound'));
    const plugins = this.plugins;
    const what = t(on ? 'settings.op.pluginOn' : 'settings.op.pluginOff', { name: plugin.name });
    await this.record(
      { tool: 'settings.plugin', what, where: t('settings.where'), preview: plugin.name },
      async () => {
        await plugins.turn(id, on);
        this.ledger.events.append({ type: 'settings.changed' });
      },
    );
    return this.view();
  }

  /** Fill in a plugin's fields. Secrets are never recorded, only that they changed. */
  async setPluginConfig(id: string, body: unknown): Promise<Settings> {
    const values = ((body ?? {}) as Record<string, unknown>)['values'];
    if (!values || typeof values !== 'object' || Array.isArray(values))
      throw new UserError(t('api.badBody'));
    const { plugin, plugins } = this.plugin(id);
    const keys = Object.keys(values);
    const labels = keys.map((key) => plugin.fields?.find((f) => f.key === key)?.label ?? key);
    await this.record(
      {
        tool: 'settings.plugin-config',
        what: t('settings.op.pluginConfig', { name: plugin.name }),
        where: t('settings.where'),
        preview: labels.join('、'),
      },
      async () => {
        await plugins.configure(id, values as Record<string, unknown>);
        this.ledger.events.append({ type: 'settings.changed' });
      },
    );
    return this.view();
  }

  /** Open a one-time code that binds whoever sends it to the plugin, such as on Feishu. */
  async openPluginBinding(id: string): Promise<Settings> {
    const { plugin, plugins } = this.plugin(id);
    if (!plugin.binding || !plugin.on) throw new SettingsError(409, t('plugin.bindingUnavailable'));
    await this.record(
      {
        tool: 'settings.plugin-binding',
        what: t('settings.op.pluginBindingOpen', { name: plugin.name }),
        where: t('settings.where'),
        preview: plugin.name,
      },
      () => {
        plugins.openBinding(id);
        this.ledger.events.append({ type: 'settings.changed' });
      },
    );
    return this.view();
  }

  async removePluginBinding(id: string): Promise<Settings> {
    const { plugin, plugins } = this.plugin(id);
    await this.record(
      {
        tool: 'settings.plugin-binding',
        what: t('settings.op.pluginUnbound', { name: plugin.name }),
        where: t('settings.where'),
        preview: plugin.binding?.bound ?? plugin.name,
      },
      () => {
        plugins.removeBinding(id);
        this.ledger.events.append({ type: 'settings.changed' });
      },
    );
    return this.view();
  }

  /** Start a plugin's one-step setup, such as creating a Feishu app by scanning a code. */
  async startPluginSetup(id: string): Promise<Settings> {
    const { plugin, plugins } = this.plugin(id);
    if (!plugin.setup) throw new SettingsError(409, t('plugin.setupUnavailable'));
    await this.record(
      {
        tool: 'settings.plugin-setup',
        what: t('settings.op.pluginSetupStart', { name: plugin.name }),
        where: t('settings.where'),
        preview: plugin.name,
      },
      () => {
        plugins.startSetup(id);
        this.ledger.events.append({ type: 'settings.changed' });
      },
    );
    return this.view();
  }

  /** Stop a setup under way, or clear why the last one failed. Nothing to record. */
  cancelPluginSetup(id: string): Settings {
    const { plugins } = this.plugin(id);
    plugins.cancelSetup(id);
    this.ledger.events.append({ type: 'settings.changed' });
    return this.view();
  }

  /** Add a user-supplied remote HTTP or local stdio MCP server. Always treated as non-official. */
  async addCustomMcpPlugin(body: unknown): Promise<Settings> {
    if (!this.plugins) throw new SettingsError(404, t('plugin.notFound'));
    const plugins = this.plugins;
    const existing = loadCustomMcpRecords(this.ledger);
    const takenIds = new Set(plugins.list().map((p) => p.id));
    const { record, secretEnv } = parseCustomMcpSubmission(body, existing, takenIds, {
      ...(this.mcpOptions?.allowHttpLoopback ? { allowHttpLoopback: true } : {}),
    });
    const target = customMcpAuditTarget(record);
    await this.record(
      {
        tool: 'settings.plugin-add',
        what: t('settings.op.pluginAdd', { name: record.name }),
        where: target.where,
        preview: target.preview,
      },
      () => {
        if (secretEnv) {
          writeStdioEnvSecrets(this.secrets, record.id, secretEnv);
        }
        plugins.register(
          customMcpPlugin(record, {
            secretsDir: this.secrets,
            onChange: () => this.ledger.events.append({ type: 'settings.changed' }),
            ...this.mcpOptions,
          }),
          { removable: true },
        );
        saveCustomMcpRecords(this.ledger, [...existing, record]);
        this.ledger.events.append({ type: 'settings.changed' });
      },
    );
    return this.view();
  }

  /** Remove a user-added custom plugin, along with its credentials and grants. */
  async removePlugin(id: string): Promise<Settings> {
    const { plugin, plugins } = this.plugin(id);
    if (!plugins.isRemovable(id)) throw new SettingsError(409, t('plugin.notRemovable'));
    await this.record(
      {
        tool: 'settings.plugin-remove',
        what: t('settings.op.pluginRemove', { name: plugin.name }),
        where: t('settings.where'),
        preview: plugin.name,
      },
      async () => {
        await plugins.unregister(id);
        const remaining = loadCustomMcpRecords(this.ledger).filter((r) => r.id !== id);
        saveCustomMcpRecords(this.ledger, remaining);
        this.ledger.events.append({ type: 'settings.changed' });
      },
    );
    return this.view();
  }

  private plugin(id: string) {
    const plugin = this.plugins?.list().find((p) => p.id === id);
    if (!plugin || !this.plugins) throw new SettingsError(404, t('plugin.notFound'));
    return { plugin, plugins: this.plugins };
  }

  async setCleanup(body: unknown): Promise<Settings> {
    const days = ((body ?? {}) as Record<string, unknown>)['workspaceDays'];
    if (
      days !== undefined &&
      days !== null &&
      (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > MAX_DAYS)
    )
      throw new UserError(t('api.badBody'));
    const on = typeof days === 'number';
    const what = on
      ? t('settings.op.cleanupOn', { days: days as number })
      : t('settings.op.cleanupOff');
    await this.record(
      { tool: 'settings.cleanup', what, where: t('settings.where'), preview: what },
      () =>
        this.ledger.atomic(() => {
          if (on) this.ledger.setSetting(this.cleanupKey, String(days));
          else this.ledger.db.prepare('DELETE FROM setting WHERE key = ?').run(this.cleanupKey);
          this.ledger.events.append({ type: 'settings.changed' });
        }),
    );
    return this.view();
  }

  /** Browse immediate non-sensitive subdirectories for the user-only Settings folder picker. */
  async browseDirectory(rawPath: string | null): Promise<DirectoryBrowseResult> {
    return browseDirectories(rawPath, dirname(this.secrets));
  }

  /** Add a named local directory mount (user-only in Settings, recorded in audit trail). */
  async addMount(body: unknown): Promise<Settings> {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new UserError(t('api.badBody'));
    const rec = body as Record<string, unknown>;
    const rawAlias = rec['alias'];
    const rawPath = rec['path'];
    const rawMode = rec['mode'];
    if (
      typeof rawAlias !== 'string' ||
      typeof rawPath !== 'string' ||
      (rawMode !== undefined &&
        (typeof rawMode !== 'string' || !MOUNT_MODES.includes(rawMode as LocalMountMode)))
    ) {
      throw new UserError(t('api.badBody'));
    }
    const existing = this.ledger.mounts.list();
    if (existing.length >= MAX_MOUNTS) {
      throw new UserError(t('assistant.tooMany', { max: MAX_MOUNTS }));
    }
    const validated = await validateNewMount(
      {
        alias: rawAlias,
        path: rawPath,
        ...(rawMode !== undefined ? { mode: rawMode as LocalMountMode } : {}),
      },
      dirname(this.secrets),
    );
    if (this.ledger.mounts.get(validated.alias)) {
      throw new SettingsError(409, t('mounts.duplicateAlias', { alias: validated.alias }));
    }
    const modeLabel = t(MOUNT_MODE_LABEL[validated.mode]);
    await this.record(
      {
        tool: 'settings.mount-add',
        what: t('settings.op.mountAdd', { alias: validated.alias, mode: modeLabel }),
        where: validated.path,
        preview: `${validated.alias} (${validated.mode}) -> ${validated.path}`,
      },
      () =>
        this.ledger.atomic(() => {
          this.ledger.mounts.add(validated.alias, validated.path, validated.mode);
          this.ledger.events.append({ type: 'settings.changed' });
        }),
    );
    return this.view();
  }

  /** Update a named local directory mount's alias and/or access mode. */
  async updateMount(alias: string, body: unknown): Promise<Settings> {
    if (!MOUNT_ALIAS_RE.test(alias)) throw new SettingsError(404, t('mounts.notFound', { alias }));
    const found = this.ledger.mounts.get(alias);
    if (!found) throw new SettingsError(404, t('mounts.notFound', { alias }));
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new UserError(t('api.badBody'));
    }
    const rec = body as Record<string, unknown>;
    const rawAlias = rec['alias'];
    const rawMode = rec['mode'];
    if (rawAlias === undefined && rawMode === undefined) {
      throw new UserError(t('api.badBody'));
    }
    if (
      (rawAlias !== undefined && typeof rawAlias !== 'string') ||
      (rawMode !== undefined &&
        (typeof rawMode !== 'string' || !MOUNT_MODES.includes(rawMode as LocalMountMode)))
    ) {
      throw new UserError(t('api.badBody'));
    }
    const nextAlias = rawAlias !== undefined ? rawAlias.trim() : found.alias;
    if (!MOUNT_ALIAS_RE.test(nextAlias)) {
      throw new UserError(t('mounts.badAlias'));
    }
    const nextMode = (rawMode as LocalMountMode | undefined) ?? found.mode;
    if (nextAlias !== found.alias && this.ledger.mounts.get(nextAlias)) {
      throw new SettingsError(409, t('mounts.duplicateAlias', { alias: nextAlias }));
    }
    if (nextMode !== found.mode && nextMode === 'git-worktree') {
      await validateNewMount(
        { alias: nextAlias, path: found.path, mode: 'git-worktree' },
        dirname(this.secrets),
      );
    }
    if (nextAlias === found.alias && nextMode === found.mode) {
      return this.view();
    }
    const modeLabel = t(MOUNT_MODE_LABEL[nextMode]);
    await this.record(
      {
        tool: 'settings.mount-update',
        what: t('settings.op.mountUpdate', { alias: nextAlias, mode: modeLabel }),
        where: found.path,
        preview: `${alias} (${found.mode}) -> ${nextAlias} (${nextMode})`,
      },
      () =>
        this.ledger.atomic(() => {
          this.ledger.mounts.update(alias, { alias: nextAlias, mode: nextMode });
          this.ledger.events.append({ type: 'settings.changed' });
        }),
    );
    return this.view();
  }

  /** Remove a named local directory mount by alias. */
  async removeMount(alias: string): Promise<Settings> {
    if (!MOUNT_ALIAS_RE.test(alias)) throw new SettingsError(404, t('mounts.notFound', { alias }));
    const found = this.ledger.mounts.get(alias);
    if (!found) throw new SettingsError(404, t('mounts.notFound', { alias }));
    await this.record(
      {
        tool: 'settings.mount-remove',
        what: t('settings.op.mountRemove', { alias }),
        where: found.path,
        preview: alias,
      },
      () =>
        this.ledger.atomic(() => {
          this.ledger.mounts.remove(alias);
          this.ledger.events.append({ type: 'settings.changed' });
        }),
    );
    return this.view();
  }

  private pruneOrphanMounts(candidateAliases: Iterable<string>): void {
    const used = new Set(
      this.ledger.projects
        .list()
        .flatMap((p) => p.repositories.filter((r) => r.source === 'local').map((r) => r.ref)),
    );
    for (const alias of candidateAliases) {
      if (!used.has(alias)) this.ledger.mounts.remove(alias);
    }
  }

  private syncLocalFolderModes(
    repos: readonly { source: string; ref: string; readonly: boolean }[],
  ): void {
    const allProjects = this.ledger.projects.list();
    for (const r of repos) {
      if (r.source !== 'local') continue;
      const mount = this.ledger.mounts.get(r.ref);
      if (!mount || mount.mode === 'git-worktree') continue;
      const anyWritable = allProjects.some((p) =>
        p.repositories.some((pr) => pr.source === 'local' && pr.ref === r.ref && !pr.readonly),
      );
      const desired: LocalMountMode = anyWritable ? 'read-write' : 'read-only';
      if (mount.mode !== desired) {
        this.ledger.mounts.update(mount.alias, { alias: mount.alias, mode: desired });
      }
    }
  }

  /** Add a project: a named set of local folders (or repositories), recorded in audit trail. */
  async addProject(body: unknown): Promise<Settings> {
    const project = await prepareProjectChange(body, this.ledger, dirname(this.secrets));
    if (this.ledger.projects.byName(project.name))
      throw new SettingsError(409, t('projects.duplicateName', { name: project.name }));
    await this.record(
      {
        tool: 'settings.project-add',
        what: t('settings.op.projectAdd', { name: project.name }),
        where: t('settings.where'),
        preview: projectPreview(project),
      },
      () =>
        this.ledger.atomic(() => {
          for (const m of project.newMounts) {
            this.ledger.mounts.add(m.alias, m.path, m.mode);
          }
          this.ledger.projects.save(project);
          this.syncLocalFolderModes(project.repositories);
          this.ledger.events.append({ type: 'settings.changed' });
        }),
    );
    return this.view();
  }

  /** Replace a project's name and folders/repositories. Tasks already started keep theirs. */
  async setProject(id: string, body: unknown): Promise<Settings> {
    const found = this.ledger.projects.get(id);
    if (!found) throw new SettingsError(404, t('projects.notFound'));
    const project = await prepareProjectChange(body, this.ledger, dirname(this.secrets));
    const other = this.ledger.projects.byName(project.name);
    if (other && other.id !== id)
      throw new SettingsError(409, t('projects.duplicateName', { name: project.name }));
    const oldLocalAliases = found.repositories
      .filter((r) => r.source === 'local')
      .map((r) => r.ref);
    await this.record(
      {
        tool: 'settings.project-change',
        what: t('settings.op.projectChange', { name: project.name }),
        where: t('settings.where'),
        preview: projectPreview(project),
      },
      () =>
        this.ledger.atomic(() => {
          for (const m of project.newMounts) {
            this.ledger.mounts.add(m.alias, m.path, m.mode);
          }
          this.ledger.projects.save(project, id);
          this.syncLocalFolderModes(project.repositories);
          this.pruneOrphanMounts(oldLocalAliases);
          this.ledger.events.append({ type: 'settings.changed' });
        }),
    );
    return this.view();
  }

  /** Remove a project. Its tasks keep their repositories. */
  async removeProject(id: string): Promise<Settings> {
    const found = this.ledger.projects.get(id);
    if (!found) throw new SettingsError(404, t('projects.notFound'));
    const oldLocalAliases = found.repositories
      .filter((r) => r.source === 'local')
      .map((r) => r.ref);
    await this.record(
      {
        tool: 'settings.project-remove',
        what: t('settings.op.projectRemove', { name: found.name }),
        where: t('settings.where'),
        preview: found.name,
      },
      () =>
        this.ledger.atomic(() => {
          this.ledger.projects.remove(id);
          this.pruneOrphanMounts(oldLocalAliases);
          this.ledger.events.append({ type: 'settings.changed' });
        }),
    );
    return this.view();
  }

  /** Enable or disable automatic read-only triage for incoming event-source items. */
  async setTriage(body: unknown): Promise<Settings> {
    const enabled = ((body ?? {}) as Record<string, unknown>)['enabled'];
    if (typeof enabled !== 'boolean') throw new UserError(t('api.badBody'));
    const what = t(enabled ? 'settings.op.triageOn' : 'settings.op.triageOff');
    await this.record(
      { tool: 'settings.triage', what, where: t('settings.where'), preview: what },
      () =>
        this.ledger.atomic(() => {
          this.ledger.setSetting(TRIAGE_ENABLED_KEY, enabled ? 'on' : 'off');
          this.ledger.events.append({ type: 'settings.changed' });
        }),
    );
    if (enabled) this.onTriageEnabled?.();
    return this.view();
  }

  async setWorker(body: unknown): Promise<Settings> {
    const runtime = ((body ?? {}) as Record<string, unknown>)['runtime'];
    if (typeof runtime !== 'string' || !this.tasks.runtimes().some((r) => r.name === runtime))
      throw new UserError(t('api.badBody'));
    await this.record(
      {
        tool: 'settings.worker',
        what: t('settings.op.worker', { runtime }),
        where: t('settings.where'),
        preview: runtime,
      },
      () =>
        this.ledger.atomic(() => {
          this.ledger.setSetting(this.workerKey, runtime);
          this.ledger.events.append({ type: 'settings.changed' });
        }),
    );
    return this.view();
  }

  /** Known default or configured model per runtime for usage aggregation (#210). */
  workerDefaultModels(): Record<string, string> {
    const out: Record<string, string> = {};
    const setup = assistantSettings(this.ledger);
    if (setup) {
      out['assistant'] = setup.model;
      out[BUILTIN_RUNTIME_NAME] = `${setup.provider}/${setup.model}`;
    }
    for (const [runtime, cached] of this.workerModelCache.entries()) {
      if (cached.catalog.currentModel) out[runtime] = cached.catalog.currentModel;
    }
    return out;
  }

  /** Probe available models and thinking levels for one worker runtime (cached 5m unless refresh). */
  async workerModels(runtime: string, refresh = false): Promise<WorkerModelCatalog> {
    if (runtime === BUILTIN_RUNTIME_NAME && this.tasks.hasBuiltin()) {
      const setup = assistantSettings(this.ledger);
      const saved = savedModels(this.ledger);
      return {
        runtime: BUILTIN_RUNTIME_NAME,
        supported: true,
        ...(setup ? { currentModel: `${setup.provider}/${setup.model}` } : {}),
        ...(setup?.thinking ? { currentThinking: setup.thinking } : {}),
        models: saved.map((entry) => ({
          id: `${entry.provider}/${entry.model}`,
          name: `${entry.provider} · ${entry.model}`,
          provider: entry.provider,
          thinking: ['none', 'minimal', 'low', 'medium', 'high'],
          ...(entry.thinking ? { defaultThinking: entry.thinking } : {}),
          ...(setup && setup.provider === entry.provider && setup.model === entry.model
            ? { isDefault: true }
            : {}),
        })),
      };
    }
    const found = this.tasks.runtimes().find((r) => r.name === runtime);
    if (!found) throw new SettingsError(404, t('task.unknownRuntime', { runtime }));
    if (found.unavailable) {
      return { runtime, supported: found.configurable, models: [], error: found.unavailable };
    }
    if (!found.configurable) {
      return { runtime, supported: false, models: [] };
    }
    if (!refresh) {
      const cached = this.workerModelCache.get(runtime);
      if (cached && Date.now() - cached.at < WORKER_MODELS_TTL_MS) {
        return cached.catalog;
      }
      const inFlight = this.workerModelInFlight.get(runtime);
      if (inFlight) return inFlight;
    }
    let task!: Promise<WorkerModelCatalog>;
    task = (async (): Promise<WorkerModelCatalog> => {
      try {
        const catalog = (await this.tasks.listRuntimeModels(runtime)) ?? {
          runtime,
          supported: false,
          models: [],
        };
        if (!catalog.error) {
          this.workerModelCache.set(runtime, { at: Date.now(), catalog });
        }
        return catalog;
      } catch (err) {
        return {
          runtime,
          supported: true,
          models: [],
          error: redact(err instanceof Error ? err.message : String(err)),
        };
      } finally {
        if (this.workerModelInFlight.get(runtime) === task) {
          this.workerModelInFlight.delete(runtime);
        }
      }
    })();
    this.workerModelInFlight.set(runtime, task);
    return task;
  }

  private probeWorkerVersion(runtime: string, force = false): Promise<string | undefined> {
    if (!force) {
      const cached = this.workerVersionCache.get(runtime);
      if (cached && Date.now() - cached.at < WORKER_VERSION_TTL_MS) {
        return Promise.resolve(cached.version);
      }
      const inFlight = this.workerVersionInFlight.get(runtime);
      if (inFlight) return inFlight;
    }
    let task!: Promise<string | undefined>;
    task = (async () => {
      try {
        const version = await this.tasks.runtimeVersion(runtime, {
          signal: this.closing.signal,
        });
        const prev = this.workerVersionCache.get(runtime)?.version;
        this.workerVersionCache.set(runtime, {
          at: Date.now(),
          ...(version ? { version } : {}),
        });
        if (!force && prev !== version && !this.closing.signal.aborted) {
          try {
            this.ledger.events.append({ type: 'settings.changed' });
          } catch {
            // Ledger may already be closed during teardown.
          }
        }
        return version;
      } catch {
        this.workerVersionCache.set(runtime, { at: Date.now() });
        return undefined;
      } finally {
        if (this.workerVersionInFlight.get(runtime) === task) {
          this.workerVersionInFlight.delete(runtime);
        }
      }
    })();
    this.workerVersionInFlight.set(runtime, task);
    return task;
  }

  private scheduleWorkerVersion(runtime: string): void {
    if (this.closing.signal.aborted || this.workerVersionInFlight.has(runtime)) return;
    void this.probeWorkerVersion(runtime, false);
  }

  /** Run an external worker CLI's official update command, refresh its cached version and models. */
  async updateWorker(runtime: string): Promise<WorkerUpdateResult> {
    const found = this.tasks.runtimes().find((r) => r.name === runtime);
    if (!found) throw new SettingsError(404, t('task.unknownRuntime', { runtime }));
    if (found.unavailable) throw new SettingsError(409, found.unavailable);
    if (!found.updatable)
      throw new SettingsError(409, t('settings.workers.updateUnsupported', { runtime }));
    if (this.workerUpdateInFlight.has(runtime))
      throw new SettingsError(409, t('settings.workers.updateInProgress', { runtime }));

    this.workerUpdateInFlight.set(runtime, Date.now());
    if (!this.closing.signal.aborted) {
      this.ledger.events.append({ type: 'settings.changed' });
    }
    try {
      const previousVersion = found.hasVersion
        ? await this.probeWorkerVersion(runtime, false)
        : undefined;
      let version: string | undefined;
      await this.record(
        {
          tool: 'settings.worker-update',
          what: t('settings.op.workerUpdate', { runtime }),
          where: t('settings.where'),
          preview: previousVersion ? `${runtime} (${previousVersion})` : runtime,
        },
        async () => {
          const outcome = await this.tasks.updateRuntime(runtime, {
            signal: this.closing.signal,
          });
          if (!outcome) {
            throw new SettingsError(409, t('settings.workers.updateUnsupported', { runtime }));
          }
          if (outcome.timedOut) {
            throw new UserError(t('settings.workers.updateTimeout', { runtime }));
          }
          if (!outcome.ok) {
            throw new UserError(
              t('settings.workers.updateFailed', {
                runtime,
                detail: redact(outcome.detail || 'exit non-zero'),
              }),
            );
          }
          this.workerModelCache.delete(runtime);
          version = found.hasVersion ? await this.probeWorkerVersion(runtime, true) : undefined;
          if (!this.closing.signal.aborted) {
            this.ledger.events.append({ type: 'settings.changed' });
          }
        },
      );
      const updated = Boolean(version && previousVersion && version !== previousVersion);
      const message = updated
        ? t('settings.workers.updatedTransition', {
            previous: previousVersion!,
            version: version!,
          })
        : version && previousVersion && version === previousVersion
          ? t('settings.workers.upToDate', { version })
          : version
            ? t('settings.workers.updatedTo', { version })
            : t('settings.workers.updateDone');
      return {
        runtime,
        ...(previousVersion ? { previousVersion } : {}),
        ...(version ? { version } : {}),
        updated,
        message,
      };
    } finally {
      this.workerUpdateInFlight.delete(runtime);
      if (!this.closing.signal.aborted) {
        this.ledger.events.append({ type: 'settings.changed' });
      }
    }
  }

  /** Save or clear one worker runtime's default model, thinking, and native approval mode. */
  async setWorkerConfig(runtime: string, body: unknown): Promise<Settings> {
    const isBuiltin = runtime === BUILTIN_RUNTIME_NAME && this.tasks.hasBuiltin();
    const runtimeInfo = this.tasks.runtimes().find((r) => r.name === runtime);
    if (!isBuiltin && !runtimeInfo)
      throw new SettingsError(404, t('task.unknownRuntime', { runtime }));
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new UserError(t('api.badBody'));
    const change = body as Record<string, unknown>;
    const rawModel = change['model'];
    const rawThinking = change['thinking'];
    const rawApprovalMode = change['approvalMode'];
    if (
      rawModel !== undefined &&
      rawModel !== null &&
      (typeof rawModel !== 'string' || rawModel.length > WORKER_MODEL_MAX)
    )
      throw new UserError(t('api.badBody'));
    if (
      rawThinking !== undefined &&
      rawThinking !== null &&
      (typeof rawThinking !== 'string' || rawThinking.length > WORKER_THINKING_MAX)
    )
      throw new UserError(t('api.badBody'));
    if (
      rawApprovalMode !== undefined &&
      rawApprovalMode !== null &&
      (typeof rawApprovalMode !== 'string' || rawApprovalMode.length > 64)
    )
      throw new UserError(t('api.badBody'));

    const prev = readWorkerConfig(this.ledger, runtime);
    const nextModel =
      rawModel === undefined
        ? prev.model
        : rawModel === null || rawModel.trim() === ''
          ? undefined
          : rawModel.trim();
    const nextThinking =
      rawThinking === undefined
        ? prev.thinking
        : rawThinking === null || rawThinking.trim() === ''
          ? undefined
          : rawThinking.trim();
    const nextApprovalMode =
      rawApprovalMode === undefined
        ? prev.approvalMode
        : rawApprovalMode === null || rawApprovalMode.trim() === ''
          ? undefined
          : rawApprovalMode.trim();
    if (isBuiltin) {
      if (
        nextModel &&
        !savedModels(this.ledger).some((entry) => `${entry.provider}/${entry.model}` === nextModel)
      ) {
        throw new UserError(t('settings.workers.builtinBadModel'));
      }
      if (nextThinking && !isThinkingLevel(nextThinking)) {
        throw new UserError(t('api.badBody'));
      }
      if (nextApprovalMode !== undefined) {
        throw new UserError(t('settings.workers.badApprovalMode'));
      }
    } else if (nextApprovalMode !== undefined) {
      const supported = runtimeInfo?.approvalModes ?? [];
      if (!supported.some((m) => m.id === nextApprovalMode)) {
        throw new UserError(t('settings.workers.badApprovalMode'));
      }
    }
    const next = {
      ...(nextModel ? { model: nextModel } : {}),
      ...(nextThinking ? { thinking: nextThinking } : {}),
      ...(nextApprovalMode ? { approvalMode: nextApprovalMode } : {}),
    };
    const modelSummary =
      next.model && next.thinking
        ? t('settings.workers.summary', {
            model: next.model,
            thinking: thinkingLabel(next.thinking),
          })
        : next.model
          ? next.model
          : next.thinking
            ? t('settings.workers.summaryThinkingOnly', { thinking: thinkingLabel(next.thinking) })
            : undefined;
    const modeLabel = next.approvalMode
      ? (runtimeInfo?.approvalModes?.find((m) => m.id === next.approvalMode)?.label ??
        next.approvalMode)
      : undefined;
    const summaryParts = [
      ...(modelSummary ? [modelSummary] : []),
      ...(modeLabel ? [t('settings.workers.approvalSummary', { mode: modeLabel })] : []),
    ];
    const summary =
      summaryParts.length > 0 ? summaryParts.join(' · ') : t('settings.op.workerConfigDefault');

    await this.record(
      {
        tool: 'settings.worker-config',
        what: t('settings.op.workerConfig', { runtime, summary }),
        where: t('settings.where'),
        preview: `${runtime} · ${summary}`,
      },
      () =>
        this.ledger.atomic(() => {
          writeWorkerConfig(this.ledger, runtime, next);
          this.ledger.events.append({ type: 'settings.changed' });
        }),
    );
    return this.view();
  }

  models(
    provider: string | null,
    auth: string | null,
    baseUrl: string | null = null,
  ): Promise<ModelChoice[]> {
    if (!provider || (auth !== null && !isAuthKind(auth))) throw new UserError(t('api.badBody'));
    return modelChoices(provider, auth ?? 'key', {
      ledger: this.ledger,
      secrets: this.secrets,
      ...(baseUrl ? { baseUrl } : {}),
    });
  }

  probeModels(body: unknown): Promise<ModelChoice[]> {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new UserError(t('api.badBody'));
    const input = body as Record<string, unknown>;
    const { provider, auth, baseUrl, key } = input;
    if (
      typeof provider !== 'string' ||
      !provider ||
      (auth !== undefined && !isAuthKind(auth)) ||
      (baseUrl !== undefined && typeof baseUrl !== 'string') ||
      (key !== undefined && (typeof key !== 'string' || key.length > KEY_MAX))
    )
      throw new UserError(t('api.badBody'));
    return modelChoices(provider, auth ?? 'key', {
      ledger: this.ledger,
      secrets: this.secrets,
      ...(baseUrl ? { baseUrl } : {}),
      ...(key ? { key } : {}),
    });
  }

  /** Start signing in to a subscription; only the user's press does. */
  startSignIn(body: unknown): Settings {
    const provider = ((body ?? {}) as Record<string, unknown>)['provider'];
    if (typeof provider !== 'string') throw new UserError(t('api.badBody'));
    this.signIn.start(provider);
    return this.view();
  }

  replySignIn(body: unknown): Settings {
    this.signIn.reply(((body ?? {}) as Record<string, unknown>)['answer']);
    return this.view();
  }

  cancelSignIn(): Settings {
    this.signIn.cancel();
    return this.view();
  }

  async setAssistant(body: unknown): Promise<Settings> {
    const change = (body ?? {}) as Record<string, unknown>;
    const { provider, model, key, thinking, auth, baseUrl, clearKey } = change;
    if (
      typeof provider !== 'string' ||
      typeof model !== 'string' ||
      (key !== undefined && (typeof key !== 'string' || key.length > KEY_MAX)) ||
      (thinking !== undefined && !isThinkingLevel(thinking)) ||
      (auth !== undefined && !isAuthKind(auth)) ||
      (baseUrl !== undefined && typeof baseUrl !== 'string') ||
      (clearKey !== undefined && typeof clearKey !== 'boolean')
    )
      throw new UserError(t('api.badBody'));
    const trimmedModel = model.trim();
    const resolvedAuth = auth ?? 'key';
    const target = {
      provider,
      model: trimmedModel,
      ...(resolvedAuth === 'subscription' || resolvedAuth === 'gateway'
        ? { auth: resolvedAuth }
        : {}),
    };
    // The page offers only the levels the model supports, so the one asked for is the one kept.
    const runtime =
      thinking === undefined
        ? runtimeLabel(target)
        : t('settings.op.runtime', {
            runtime: runtimeLabel(target),
            thinking: t(`thinking.${thinking}`),
          });
    const newKey = typeof key === 'string' && key !== '' ? key : undefined;
    const rawBaseUrl = typeof baseUrl === 'string' && baseUrl.trim() !== '' ? baseUrl : undefined;
    const normalizedUrl =
      resolvedAuth === 'gateway'
        ? rawBaseUrl
          ? normalizeGatewayBaseUrl(rawBaseUrl, provider)
          : gatewayBaseUrl(this.ledger, provider)
        : undefined;
    const basePreview = normalizedUrl
      ? t('settings.op.withGatewayUrl', { runtime, url: normalizedUrl })
      : runtime;
    const preview = clearKey
      ? t('settings.op.clearedKey', { runtime: basePreview })
      : newKey === undefined
        ? basePreview
        : t('settings.op.withKey', { runtime: basePreview });
    // The key is never part of what is recorded.
    await this.record(
      {
        tool: 'settings.assistant',
        what: t('settings.op.assistant', { runtime }),
        where: t('settings.where'),
        preview,
      },
      async () => {
        await configureAssistant(this.ledger, this.secrets, {
          provider,
          model: trimmedModel,
          ...(newKey === undefined ? {} : { key: newKey }),
          ...(thinking === undefined ? {} : { thinking }),
          ...(auth === undefined ? {} : { auth }),
          ...(rawBaseUrl === undefined ? {} : { baseUrl: rawBaseUrl }),
          ...(clearKey === true ? { clearKey: true } : {}),
        });
        this.ledger.events.append({ type: 'settings.changed' });
      },
    );
    return this.view();
  }

  /**
   * Pick an existing saved model for fast background jobs (approval judge, triage, closure
   * suggestions, history summaries), or clear to follow the main assistant model.
   */
  async setFastModel(body: unknown): Promise<Settings> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new UserError(t('api.badBody'));
    }
    const change = body as Record<string, unknown>;
    const rawProvider = change['provider'];
    const rawModel = change['model'];
    const rawAuth = change['auth'];
    const clearing =
      (rawProvider === undefined || rawProvider === null || rawProvider === '') &&
      (rawModel === undefined || rawModel === null || rawModel === '');
    if (clearing) {
      if (rawAuth !== undefined && rawAuth !== null && rawAuth !== '') {
        throw new UserError(t('api.badBody'));
      }
      await this.record(
        {
          tool: 'settings.assistant-fast-model',
          what: t('settings.op.fastModelFollow'),
          where: t('settings.where'),
          preview: t('settings.assistant.fastModelFollow'),
        },
        () => {
          setFastModelSetting(this.ledger, null);
          this.ledger.events.append({ type: 'settings.changed' });
        },
      );
      return this.view();
    }
    if (
      typeof rawProvider !== 'string' ||
      typeof rawModel !== 'string' ||
      (rawAuth !== undefined && !isAuthKind(rawAuth))
    ) {
      throw new UserError(t('api.badBody'));
    }
    const provider = rawProvider.trim();
    const model = rawModel.trim();
    if (!provider || !model) throw new UserError(t('api.badBody'));
    const resolvedAuth = rawAuth ?? 'key';
    const authOf = (entry: { auth?: string | undefined }) =>
      entry.auth === 'subscription' || entry.auth === 'gateway' ? entry.auth : 'key';
    const matched = savedModels(this.ledger).find(
      (entry) =>
        entry.provider === provider && entry.model === model && authOf(entry) === resolvedAuth,
    );
    if (!matched) throw new SettingsError(404, t('settings.assistant.notSaved'));
    const target = {
      provider: matched.provider,
      model: matched.model,
      ...(resolvedAuth === 'subscription' || resolvedAuth === 'gateway'
        ? { auth: resolvedAuth }
        : {}),
    };
    if (!isModelReady(this.ledger, this.secrets, target)) {
      throw new SettingsError(409, t('settings.assistant.fastModelNotReady'));
    }
    const runtime = runtimeLabel(target);
    await this.record(
      {
        tool: 'settings.assistant-fast-model',
        what: t('settings.op.fastModel', { runtime }),
        where: t('settings.where'),
        preview: runtime,
      },
      () => {
        setFastModelSetting(this.ledger, target);
        this.ledger.events.append({ type: 'settings.changed' });
      },
    );
    return this.view();
  }

  /**
   * Take a saved model off the list; the provider's key goes with the last model that used it. The
   * model in use cannot be taken off: switch to another first.
   */
  async forgetModel(
    provider: string | null,
    model: string | null,
    auth: string | null = null,
  ): Promise<Settings> {
    if (!provider || !model || (auth !== null && !isAuthKind(auth)))
      throw new UserError(t('api.badBody'));
    const resolvedAuth = auth ?? 'key';
    const target = {
      provider,
      model,
      ...(resolvedAuth === 'subscription' || resolvedAuth === 'gateway'
        ? { auth: resolvedAuth }
        : {}),
    };
    const authOf = (entry: { auth?: string | undefined }) =>
      entry.auth === 'subscription' || entry.auth === 'gateway' ? entry.auth : 'key';
    const saved = savedModels(this.ledger);
    if (
      !saved.some(
        (entry) =>
          entry.provider === provider && entry.model === model && authOf(entry) === resolvedAuth,
      )
    )
      throw new SettingsError(404, t('settings.assistant.notSaved'));
    const current = assistantSettings(this.ledger);
    if (
      current?.provider === provider &&
      current.model === model &&
      authOf(current) === resolvedAuth
    )
      throw new SettingsError(409, t('settings.assistant.forgetInUse'));
    const runtime = runtimeLabel(target);
    const last = !saved.some(
      (entry) =>
        entry.provider === provider && entry.model !== model && authOf(entry) === resolvedAuth,
    );
    const hasCredential =
      resolvedAuth === 'subscription'
        ? signedInProviders(this.secrets).includes(provider)
        : resolvedAuth === 'gateway'
          ? keptGatewayKeys(this.secrets).includes(provider)
          : keptKeys(this.ledger, this.secrets).includes(provider);
    await this.record(
      {
        tool: 'settings.assistant-forget',
        what: t('settings.op.forget', { runtime }),
        where: t('settings.where'),
        preview:
          !last || !hasCredential
            ? runtime
            : t(
                resolvedAuth === 'subscription'
                  ? 'settings.op.forgetWithSignIn'
                  : 'settings.op.forgetWithKey',
                {
                  runtime,
                  provider,
                },
              ),
      },
      () => {
        forgetModel(this.ledger, this.secrets, target);
        const builtinCfg = readWorkerConfig(this.ledger, BUILTIN_RUNTIME_NAME);
        if (builtinCfg.model === `${provider}/${model}`) {
          writeWorkerConfig(this.ledger, BUILTIN_RUNTIME_NAME, {
            ...(builtinCfg.thinking ? { thinking: builtinCfg.thinking } : {}),
          });
        }
        this.ledger.events.append({ type: 'settings.changed' });
      },
    );
    return this.view();
  }

  async setApprovalMode(body: unknown): Promise<Settings> {
    const mode = ((body ?? {}) as Record<string, unknown>)['mode'];
    if (mode !== 'ask' && mode !== 'auto' && mode !== 'full') throw new UserError(t('api.badBody'));
    if (mode === 'full' && !this.gate.fullAccess().available)
      throw new SettingsError(409, t('settings.fullUnavailable'));
    if (mode === 'auto' && !this.gate.autoAvailable())
      throw new SettingsError(409, t('settings.autoUnavailable'));
    const label = t(`settings.mode.${mode}`);
    await this.record(
      {
        tool: 'settings.approval-mode',
        what: t('settings.op.mode', { mode: label }),
        where: t('settings.where'),
        preview: label,
      },
      () => this.gate.setMode(mode),
    );
    return this.view();
  }

  async revokeGrant(id: number): Promise<Settings> {
    const grant = this.gate.grants().find((g) => g.id === id);
    if (!grant) throw new SettingsError(404, t('settings.grantNotFound'));
    await this.record(
      {
        tool: 'settings.revoke-grant',
        what: t('settings.op.revoke', { what: grant.what }),
        where: grant.where,
        preview: grant.what,
      },
      () => void this.gate.revokeGrant(id),
    );
    return this.view();
  }

  async revokeAskRule(id: number): Promise<Settings> {
    const rule = this.gate.askRules().find((r) => r.id === id);
    if (!rule) throw new SettingsError(404, t('audit.askRuleNotFound'));
    await this.record(
      {
        tool: 'settings.revoke-ask-rule',
        what: t('audit.op.revokeAskRule', { what: rule.what }),
        where: rule.target ?? t('settings.where'),
        preview: rule.what,
      },
      () => void this.gate.revokeAskRule(id),
    );
    return this.view();
  }

  private inferAllowReason(row: AuditRow): AuditAllowReason | undefined {
    if (row.decision !== 'allowed' || row.decidedBy === 'user') return undefined;
    if (row.reason) return row.reason;
    if (row.decidedBy === 'approval-model') return 'approval-model';
    if (row.decidedBy === 'grant') return 'grant';
    if (
      row.decidedBy === 'mode' &&
      (row.effect === 'read-only' || row.effect === 'local-write') &&
      row.actor.startsWith('worker:')
    ) {
      return 'workspace';
    }
    return 'mode';
  }

  private formatAuditEntry(
    row: AuditRow,
    undone: boolean,
    taskTitleCache: Map<string, { title: string; runtime?: string } | null>,
    preloaded?: {
      mode: ApprovalMode;
      askRules: readonly AskRule[];
    },
  ): AuditEntry {
    let taskTitle: string | undefined;
    if (
      row.taskId &&
      row.taskId !== 'assistant' &&
      row.taskId !== 'user' &&
      row.taskId !== 'routine'
    ) {
      if (!taskTitleCache.has(row.taskId)) {
        const found = this.ledger
          .stmt('SELECT title, runtime FROM task WHERE id = ?')
          .get(row.taskId) as { title: string; runtime: string } | undefined;
        taskTitleCache.set(
          row.taskId,
          found ? { title: found.title, runtime: found.runtime } : null,
        );
      }
      taskTitle = taskTitleCache.get(row.taskId)?.title;
    }

    const allowReason = this.inferAllowReason(row);
    const undoCheck = assessAuditUndo(row, this.ledger, undone);
    const autoAllowed = row.decision === 'allowed' && row.decidedBy !== 'user';
    const askRule = autoAllowed
      ? preloaded
        ? preloaded.askRules.find(
            (r) => r.tool === row.tool && (r.scope === undefined || r.scope === row.scope),
          )
        : this.gate.matchingAskRule(row.tool, row.scope)
      : undefined;
    const grantStillActive =
      autoAllowed && row.decidedBy === 'grant'
        ? this.gate.hasActiveGrant(row.grantId, row.scope, row.taskId)
        : false;
    const gateMode = preloaded ? preloaded.mode : this.gate.mode();
    const canAskNextTime =
      autoAllowed &&
      row.effect !== 'read-only' &&
      !askRule &&
      (row.decidedBy !== 'grant' || grantStillActive || gateMode !== 'ask');

    return {
      id: row.id,
      at: row.at.toISOString(),
      ...(row.taskId === undefined ? {} : { taskId: row.taskId }),
      ...(taskTitle === undefined ? {} : { taskTitle }),
      actor: row.actor,
      tool: row.tool,
      effect: row.effect,
      what: row.what,
      ...(row.target === undefined ? {} : { target: row.target }),
      decision: row.decision,
      decidedBy: row.decidedBy,
      ...(allowReason === undefined ? {} : { allowReason }),
      ...(row.reasonCode === undefined ? {} : { reasonCode: row.reasonCode }),
      ...(row.approvalMode === undefined ? {} : { approvalMode: row.approvalMode }),
      ...(row.approvalId === undefined ? {} : { approvalId: row.approvalId }),
      ...(row.proposalCreatedAt === undefined
        ? {}
        : { proposalCreatedAt: row.proposalCreatedAt.toISOString() }),
      ...(row.proposalOutcome === undefined ? {} : { proposalOutcome: row.proposalOutcome }),
      ...(row.subjectTaskId === undefined ? {} : { subjectTaskId: row.subjectTaskId }),
      ...(row.outcome === undefined ? {} : { outcome: row.outcome }),
      ...(row.detail === undefined ? {} : { detail: row.detail }),
      canUndo: undoCheck.canUndo,
      ...(!undoCheck.canUndo && undoCheck.reason
        ? { undoUnavailableReason: undoCheck.reason }
        : {}),
      ...(undone ? { undone: true } : {}),
      canAskNextTime,
      ...(askRule ? { askRuleId: askRule.id } : {}),
      ...(row.outsideWorkspace ? { outsideWorkspace: true } : {}),
    };
  }

  private groupAuditEntries(
    entries: AuditEntry[],
    taskTitleCache: Map<string, { title: string; runtime?: string } | null>,
  ): AuditTaskGroup[] {
    const groups: AuditTaskGroup[] = [];
    const byKey = new Map<string, AuditTaskGroup>();
    for (const entry of entries) {
      let key: string;
      let title: string;
      let taskId: string | undefined;
      let actor: string | undefined;
      if (entry.taskId === 'assistant') {
        key = 'assistant';
        title = t('audit.group.assistant');
        actor = 'assistant';
      } else if (entry.taskId === 'user' || entry.taskId === 'settings') {
        key = 'user';
        title = t('audit.group.user');
        actor = 'user';
      } else if (entry.taskId === 'routine' || entry.actor === 'routine') {
        key = 'routine';
        title = t('audit.group.routine');
        actor = 'routine';
      } else if (entry.taskId) {
        key = entry.taskId;
        taskId = entry.taskId;
        const meta = taskTitleCache.get(entry.taskId);
        title = entry.taskTitle ?? meta?.title ?? entry.taskId;
        actor = meta?.runtime ?? entry.actor.replace(/^worker:/, '');
      } else {
        key = 'other';
        title = t('audit.group.other');
        actor = entry.actor;
      }
      let group = byKey.get(key);
      if (!group) {
        group = {
          key,
          ...(taskId === undefined ? {} : { taskId }),
          title,
          ...(actor === undefined ? {} : { actor }),
          entries: [],
        };
        byKey.set(key, group);
        groups.push(group);
      }
      group.entries.push(entry);
    }
    return groups;
  }

  audit(
    before: string | null,
    limit: string | null,
    filter: string | null = null,
    q: string | null = null,
    extra: {
      range?: string | null;
      since?: string | null;
      taskId?: string | null;
      groupBy?: string | null;
    } = {},
  ): AuditPage {
    const parse = (value: string | null) => {
      if (value === null) return undefined;
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1) throw new UserError(t('api.badBody'));
      return n;
    };
    const max = Math.min(parse(limit) ?? AUDIT_LIMIT, AUDIT_MAX);
    const beforeId = parse(before);
    let parsedFilter: AuditFilter | undefined;
    if (filter !== null && filter !== '') {
      if (!AUDIT_FILTERS.includes(filter as AuditFilter)) throw new UserError(t('api.badBody'));
      parsedFilter = filter as AuditFilter;
    }
    const query = q?.trim();
    if (query !== undefined && query.length > AUDIT_QUERY_MAX)
      throw new UserError(t('api.badBody'));

    const range = extra.range ?? null;
    if (range !== null && range !== '' && range !== 'all' && range !== 'today') {
      throw new UserError(t('api.badBody'));
    }
    let sinceMs: number | undefined;
    if (extra.since !== null && extra.since !== undefined && extra.since !== '') {
      const parsedSince = Date.parse(extra.since);
      if (!Number.isFinite(parsedSince)) throw new UserError(t('api.badBody'));
      sinceMs = parsedSince;
    } else if (range === 'today') {
      const midnight = new Date();
      midnight.setHours(0, 0, 0, 0);
      sinceMs = midnight.getTime();
    }

    const taskId = extra.taskId?.trim() || undefined;
    if (taskId !== undefined && taskId.length > 128) throw new UserError(t('api.badBody'));

    const groupBy = extra.groupBy ?? null;
    if (groupBy !== null && groupBy !== '' && groupBy !== 'none' && groupBy !== 'task') {
      throw new UserError(t('api.badBody'));
    }

    const listOpts = {
      ...(parsedFilter === undefined ? {} : { filter: parsedFilter }),
      ...(query ? { q: query } : {}),
      ...(sinceMs === undefined ? {} : { since: sinceMs }),
      ...(taskId === undefined ? {} : { taskId }),
    };

    // Derive `total` directly from `effectCounts()` (each row lands in exactly one bucket),
    // eliminating a redundant full scan of `audit`.
    const effects = this.ledger.audit.effectCounts(listOpts);
    const total = effects.readOnly + effects.workspace + effects.outside;
    // One more than asked, to know whether older entries exist.
    const rows = this.ledger.audit.list({
      ...listOpts,
      ...(beforeId === undefined ? {} : { before: beforeId }),
      limit: max + 1,
    });
    const page = rows.slice(0, max);
    const undone = this.ledger.audit.undoneIds(page.map((r) => r.id));
    const taskTitleCache = new Map<string, { title: string; runtime?: string } | null>();
    const uniqueTaskIds = [
      ...new Set(
        page
          .map((r) => r.taskId)
          .filter(
            (id): id is string =>
              Boolean(id) && id !== 'assistant' && id !== 'user' && id !== 'routine',
          ),
      ),
    ];
    if (uniqueTaskIds.length > 0) {
      const placeholders = uniqueTaskIds.map(() => '?').join(', ');
      const taskRows = this.ledger.db
        .prepare(`SELECT id, title, runtime FROM task WHERE id IN (${placeholders})`)
        .all(...uniqueTaskIds) as unknown as { id: string; title: string; runtime: string }[];
      for (const id of uniqueTaskIds) taskTitleCache.set(id, null);
      for (const tr of taskRows) {
        taskTitleCache.set(tr.id, { title: tr.title, runtime: tr.runtime });
      }
    }
    const preloaded = {
      mode: this.gate.mode(),
      askRules: this.gate.askRules(),
    };
    const entries = page.map((row) =>
      this.formatAuditEntry(row, undone.has(row.id), taskTitleCache, preloaded),
    );
    return {
      entries,
      total,
      effects,
      ...(rows.length > max ? { nextBefore: page[page.length - 1]!.id } : {}),
      ...(groupBy === 'task' ? { groups: this.groupAuditEntries(entries, taskTitleCache) } : {}),
    };
  }

  /** Undo an auto-allowed reversible audit step through the approval gate and audit trail. */
  async undoAudit(id: number): Promise<AuditUndoResult> {
    if (!Number.isInteger(id) || id < 1) throw new UserError(t('api.badBody'));
    const row = this.ledger.audit.get(id);
    if (!row) throw new SettingsError(404, t('audit.notFound'));
    const alreadyUndone = this.ledger.audit.isUndone(id);
    const assessment = assessAuditUndo(row, this.ledger, alreadyUndone);
    if (!assessment.canUndo || !row.undoSpec) {
      throw new SettingsError(409, assessment.reason ?? t('audit.undo.notSupported'));
    }

    const outcome = this.gate.direct({
      taskId: row.taskId ?? 'user',
      runtime: 'quokka',
      actor: 'user',
      tool: 'audit.undo',
      effect: row.undoSpec.kind === 'git.delete_remote_branch' ? 'external-write' : 'local-write',
      what: t('audit.op.undo', { what: row.what }),
      where: row.target ?? t('settings.where'),
      preview: row.what,
      reversible: true,
    });
    if (!outcome.run) throw new SettingsError(409, t('audit.undo.blocked'));

    const repoProvider = this.plugins?.repositories();
    try {
      await executeAuditUndo(row.undoSpec, this.ledger, {
        ...(repoProvider ? { repoProvider } : {}),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.gate.settle(outcome.auditId, 'failed', detail);
      this.ledger.audit.recordUndo(row.id, outcome.auditId, 'failed', detail);
      throw new SettingsError(
        409,
        err instanceof UserError ? err.message : t('audit.undo.failed', { detail: redact(detail) }),
      );
    }

    this.gate.settle(outcome.auditId, 'done');
    this.ledger.audit.recordUndo(row.id, outcome.auditId, 'done');
    const taskTitleCache = new Map<string, { title: string; runtime?: string } | null>();
    return {
      entry: this.formatAuditEntry(row, true, taskTitleCache),
      undoAuditId: outcome.auditId,
    };
  }

  /** Turn the rule that auto-allowed an audit step into "ask me next time". */
  async askNextTime(id: number): Promise<AuditAskNextTimeResult> {
    if (!Number.isInteger(id) || id < 1) throw new UserError(t('api.badBody'));
    const row = this.ledger.audit.get(id);
    if (!row) throw new SettingsError(404, t('audit.notFound'));
    if (row.decision !== 'allowed' || row.decidedBy === 'user') {
      throw new SettingsError(409, t('audit.askNextTime.notEligible'));
    }

    let revokedGrantIds: number[] = [];
    let rule: AskRule | undefined;
    await this.record(
      {
        tool: 'settings.ask-next-time',
        what: t('audit.op.askNextTime', { what: row.what }),
        where: row.target ?? t('settings.where'),
        preview: row.what,
      },
      () => {
        if (row.decidedBy === 'grant') {
          revokedGrantIds = this.gate.revokeMatchingGrants(row.grantId, row.scope, row.taskId);
          if (this.gate.mode() !== 'ask' || revokedGrantIds.length === 0) {
            rule = this.gate.addAskRule({
              tool: row.tool,
              what: row.what,
              ...(row.target === undefined ? {} : { target: row.target }),
              auditId: row.id,
            });
          }
        } else {
          rule = this.gate.addAskRule({
            tool: row.tool,
            what: row.what,
            ...(row.target === undefined ? {} : { target: row.target }),
            auditId: row.id,
          });
        }
      },
    );

    const taskTitleCache = new Map<string, { title: string; runtime?: string } | null>();
    const undone = this.ledger.audit.isUndone(id);
    return {
      entry: this.formatAuditEntry(row, undone, taskTitleCache),
      ...(revokedGrantIds.length > 0 ? { revokedGrantIds } : {}),
      ...(rule ? { rule } : {}),
    };
  }

  private record(
    op: Pick<Operation, 'tool' | 'what' | 'where' | 'preview'>,
    perform: () => void | Promise<void>,
  ): Promise<void> {
    return userChange(this.gate, op, perform);
  }
}

/**
 * A change the user made with their own press: through the gate without a card (gate.direct) and
 * into the audit trail, settled with what came of it.
 */
export async function userChange(
  gate: ApprovalGate,
  op: Pick<Operation, 'tool' | 'what' | 'where' | 'preview'>,
  perform: () => void | Promise<void>,
): Promise<void> {
  const outcome = gate.direct({
    taskId: 'user',
    runtime: 'quokka',
    actor: 'user',
    effect: 'local-write',
    reversible: true,
    ...op,
  });
  if (!outcome.run) throw new SettingsError(409, t('settings.blocked'));
  try {
    await perform();
  } catch (err) {
    gate.settle(outcome.auditId, 'failed', err instanceof Error ? err.message : undefined);
    throw err;
  }
  gate.settle(outcome.auditId, 'done');
}

/** What a project change card shows: one repository per line, read-only ones marked. */
function projectPreview(project: {
  name: string;
  repositories: { ref: string; readonly: boolean }[];
}): string {
  return [
    project.name,
    ...project.repositories.map(
      (r) => `- ${r.ref}${r.readonly ? ` (${t('projects.readonlyMark')})` : ''}`,
    ),
  ].join('\n');
}
