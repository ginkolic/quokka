// The plugin host (PRODUCT 7). It turns plugins on and off as Settings says, gives each a context
// limited to its own Needs you items, the programs it declares, its own settings and secrets, and
// collects what the plugins that are on add. Plugins never see the gate or the ledger: their tools
// are asked about and recorded by the main assistant's tools, their item actions by Needs you
// actions. A chat channel such as Feishu talks to the main assistant and answers cards only for the
// one person the user bound with a one-time code.
import { execFile } from 'node:child_process';
import { randomInt, timingSafeEqual } from 'node:crypto';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AttachmentInput,
  BoundPerson,
  ChannelUpdate,
  ChatAttachment,
  Contributions,
  DoneAtSource,
  ImageAttachmentInput,
  ItemAction,
  NeedsYouItem,
  Plugin,
  PluginContext,
  PluginTool,
  RepoProvider,
  RepoTask,
  StartedTask,
} from '@quokka/plugin-sdk';
import type { ChatMessage, NewChatMessage, PluginState } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { ApprovalError, type ApprovalGate } from '../approvals/gate.ts';
import type { Ledger } from '../platform/ledger.ts';
import { writeSecret } from '../platform/secret-file.ts';
import { UserError } from '../shared/errors.ts';
import { redact } from '../shared/redact.ts';

/** Runs a program and resolves with what it printed; rejects when it fails. */
export type RunProgram = (program: string, args: string[]) => Promise<string>;

const RUN_TIMEOUT_MS = 30_000;

export const runProgram: RunProgram = (program, args) =>
  new Promise((resolve, reject) => {
    execFile(
      program,
      args,
      { windowsHide: true, timeout: RUN_TIMEOUT_MS, maxBuffer: 16 << 20 },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        const firstStderr = String(stderr).trim().split('\n')[0];
        const detail =
          firstStderr ||
          (err.killed
            ? `${program} timed out after ${RUN_TIMEOUT_MS / 1000}s`
            : err.message.trim());
        reject(new Error(detail, { cause: err }));
      },
    );
  });

const ID = /^[a-z][a-z0-9-]{0,31}$/;
const FIELD = /^[a-z][A-Za-z0-9]{0,31}$/;
const VALUE_MAX = 2048;
/** A binding code works once, for five minutes, and closes after a few wrong tries. */
const CODE_MS = 5 * 60_000;
const CODE_TRIES = 5;

/** The setting that says whether a plugin is on. */
export const pluginKey = (id: string) => `plugin.${id}`;
const configKey = (id: string, key: string) => `plugin.${id}.config.${key}`;
const dataKey = (id: string, key: string) => `plugin.${id}.data.${key}`;
const bindingKey = (id: string) => `plugin.${id}.binding`;

export interface PluginHostOptions {
  ledger: Ledger;
  gate: ApprovalGate;
  plugins: Plugin[];
  /** The state directory's secrets/, where secret fields are kept. */
  secrets: string;
  /** Start a task on a repository, for a plugin's context. */
  startRepoTask: (task: RepoTask) => StartedTask;
  /** Run an item's suggested action, as pressing it does. */
  act: (id: string) => StartedTask;
  /** Say something to the main assistant as the user, for a chat channel. */
  send: (
    text: string,
    options?: {
      images?: ImageAttachmentInput[];
      attachments?: AttachmentInput[];
      about?: NewChatMessage['about'];
      channel?: string;
    },
  ) => Promise<ChatMessage>;
  /** Read a stored conversation attachment by id, for outbound channel delivery. */
  readAttachment?: (id: string) => { meta: ChatAttachment; bytes: Uint8Array } | undefined;
  /** Read a verified raster image from a task's workspace, for outbound channel delivery. */
  readTaskImage?: (
    taskId: string,
    relPath: string,
  ) => { bytes: Uint8Array; mimeType: string; filename?: string } | undefined;
  /** List verified raster output images produced by a task, when its workspace is intact. */
  listTaskOutputImages?: (taskId: string) => { path: string; mimeType: string }[];
  /** The https origins the user's devices reach Quokka by, for links into the app. */
  appOrigins: () => string[];
  /** Called after an event source reconciles its Needs you items. */
  onItemsReconciled?: (source: string) => void;
  /** Replaces running programs, for tests. */
  run?: RunProgram;
  warn?: (message: string) => void;
}

interface Active {
  plugin: Plugin;
  added: Contributions;
  /** Undone when the plugin is turned off, such as its conversation subscriptions. */
  undo: Set<() => void>;
}

interface OpenCode {
  code: string;
  expiresAt: number;
  tries: number;
}

/** A one-step setup in progress, or the reason the last one failed. */
interface Setup {
  controller: AbortController;
  url?: string;
  expiresAt?: number;
  failed?: string;
}

export class PluginHost {
  private readonly options: PluginHostOptions;
  private readonly plugins = new Map<string, Plugin>();
  private readonly removable = new Set<string>();
  private readonly active = new Map<string, Active>();
  private readonly codes = new Map<string, OpenCode>();
  private readonly setups = new Map<string, Setup>();
  /** Plugin id currently executing `conversation.send()`, so its own user message is tagged `fromChannel`. */
  private sendingPlugin: string | undefined;

  constructor(options: PluginHostOptions) {
    this.options = options;
    for (const plugin of options.plugins) {
      this.register(plugin);
    }
  }

  /** Register a plugin dynamically, such as a user-added custom remote MCP server. */
  register(plugin: Plugin, options: { removable?: boolean } = {}): void {
    const { id, settings = [] } = plugin.manifest;
    if (!ID.test(id) || this.plugins.has(id)) throw new Error(`bad plugin id: ${id}`);
    for (const field of settings)
      if (!FIELD.test(field.key)) throw new Error(`plugin ${id}: bad field ${field.key}`);
    this.plugins.set(id, plugin);
    if (options.removable) this.removable.add(id);
  }

  isRemovable(id: string): boolean {
    return this.removable.has(id);
  }

  /**
   * Remove a user-added plugin: stops it, revokes grants, clears Needs you items, deletes its
   * stored settings and secret files, and unregisters it.
   */
  async unregister(id: string): Promise<void> {
    this.plugin(id);
    if (!this.removable.has(id)) throw new UserError(t('plugin.notRemovable'));
    this.cancelSetup(id);
    await this.turn(id, false);
    const { ledger, secrets } = this.options;
    ledger.db
      .prepare('DELETE FROM setting WHERE key = ? OR key LIKE ?')
      .run(pluginKey(id), `plugin.${id}.%`);
    try {
      const prefix = `plugin-${id}-`;
      for (const name of readdirSync(secrets)) {
        if (name.startsWith(prefix)) {
          rmSync(join(secrets, name), { force: true });
        }
      }
    } catch {
      // Secrets directory may not exist yet.
    }
    this.plugins.delete(id);
    this.removable.delete(id);
  }

  /** Whether Settings has the plugin on. */
  isOn(id: string): boolean {
    return this.options.ledger.setting(pluginKey(id)) === 'on';
  }

  has(id: string): boolean {
    return this.plugins.has(id);
  }

  /** Turn on the plugins Settings has on. */
  start(): void {
    for (const id of this.plugins.keys()) if (this.isOn(id)) this.activate(id);
  }

  /** Stop every plugin's sources and channels; resolves once none will write again. */
  async stop(): Promise<void> {
    for (const setup of this.setups.values()) setup.controller.abort();
    this.setups.clear();
    await Promise.all([...this.active.keys()].map((id) => this.deactivate(id)));
  }

  /**
   * Start the plugin's one-step setup, such as creating a Feishu app by scanning a code, replacing
   * one in progress. Settings hears each change. Once it succeeds, its values are kept, the person
   * who did it is bound, and the plugin is on: all the user's own doing, recorded without a card.
   */
  startSetup(id: string): void {
    const plugin = this.plugin(id);
    if (!plugin.setup || !plugin.manifest.setup) throw new UserError(t('plugin.setupUnavailable'));
    this.setups.get(id)?.controller.abort();
    const setup: Setup = { controller: new AbortController() };
    this.setups.set(id, setup);
    const { signal } = setup.controller;
    const current = () => this.setups.get(id) === setup && !signal.aborted;
    void plugin
      .setup({
        signal,
        show: (link) => {
          if (!current()) return;
          setup.url = link.url;
          setup.expiresAt = Date.now() + link.expiresInMs;
          this.changed();
        },
      })
      .then(async (result) => {
        if (!current()) return;
        await this.finishSetup(id, result.config, result.bind);
        this.setups.delete(id);
        this.changed();
      })
      .catch((err: unknown) => {
        if (!current()) return;
        if (!(err instanceof UserError)) console.error(err);
        this.setups.set(id, {
          controller: setup.controller,
          failed: err instanceof UserError ? err.message : t('plugin.setupFailed'),
        });
        this.changed();
      });
  }

  /** Stop a setup in progress, or forget why the last one failed. */
  cancelSetup(id: string): void {
    this.plugin(id);
    this.setups.get(id)?.controller.abort();
    this.setups.delete(id);
  }

  private async finishSetup(
    id: string,
    config: Record<string, string>,
    bind: BoundPerson | undefined,
  ): Promise<void> {
    const { ledger, gate } = this.options;
    const name = this.plugins.get(id)!.manifest.name;
    const outcome = gate.direct({
      taskId: 'user',
      runtime: 'quokka',
      actor: 'user',
      tool: 'settings.plugin-setup',
      effect: 'local-write',
      what: t('settings.op.pluginSetUp', { name }),
      where: t('settings.where'),
      preview: name,
      reversible: true,
    });
    if (!outcome.run) throw new UserError(t('settings.blocked'));
    try {
      if (bind) {
        const who = bind.name?.slice(0, 100);
        ledger.setSetting(
          bindingKey(id),
          JSON.stringify({ id: bind.id.slice(0, 200), ...(who ? { name: who } : {}) }),
        );
      }
      // Restarts the plugin with the new values when it is on already.
      await this.configure(id, config);
      if (!this.active.has(id)) this.activate(id);
      ledger.setSetting(pluginKey(id), 'on');
    } catch (err) {
      gate.settle(outcome.auditId, 'failed', (err as Error).message);
      throw err;
    }
    gate.settle(outcome.auditId, 'done');
  }

  private changed(): void {
    this.options.ledger.events.append({ type: 'settings.changed' });
  }

  /**
   * Turn a plugin on or off now and keep the choice. Turning one off stops its sources and
   * channels, removes its tools and its Needs you items, and takes back every grant for its
   * actions. Its settings, secrets and binding stay.
   */
  async turn(id: string, on: boolean): Promise<void> {
    this.plugin(id);
    const { ledger, gate } = this.options;
    if (on) {
      if (!this.active.has(id)) this.activate(id);
      ledger.setSetting(pluginKey(id), 'on');
      return;
    }
    ledger.setSetting(pluginKey(id), 'off');
    this.codes.delete(id);
    await this.deactivate(id);
    ledger.needsYou.reconcile(id, []);
    gate.revokeScopes(`${id}.`);
  }

  /**
   * Keep new values for a plugin's fields; one that is on starts again with them. An empty secret
   * keeps the kept one; an empty text or choice clears it.
   */
  async configure(id: string, values: Record<string, unknown>): Promise<void> {
    const fields = this.plugin(id).manifest.settings ?? [];
    const { ledger, secrets } = this.options;
    const changes: [(typeof fields)[number], string][] = [];
    for (const [key, value] of Object.entries(values)) {
      const field = fields.find((f) => f.key === key);
      if (!field || typeof value !== 'string' || value.length > VALUE_MAX)
        throw new UserError(t('api.badBody'));
      const trimmed = value.trim();
      if (field.kind === 'choice' && trimmed && !field.options?.some((o) => o.value === trimmed))
        throw new UserError(t('api.badBody'));
      changes.push([field, trimmed]);
    }
    for (const [field, value] of changes) {
      if (field.kind === 'secret') {
        if (value) writeSecret(this.secretPath(id, field.key), `${value}\n`);
      } else if (value) ledger.setSetting(configKey(id, field.key), value);
      else ledger.db.prepare('DELETE FROM setting WHERE key = ?').run(configKey(id, field.key));
    }
    if (this.active.has(id)) {
      await this.deactivate(id);
      this.activate(id);
    }
  }

  /** Open a one-time code that binds whoever sends it. Only while the plugin is on. */
  openBinding(id: string): void {
    const plugin = this.plugin(id);
    if (!plugin.manifest.binding || !this.active.has(id))
      throw new UserError(t('plugin.bindingUnavailable'));
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    this.codes.set(id, { code, expiresAt: Date.now() + CODE_MS, tries: 0 });
  }

  /** Unbind whoever is bound and close an open code. */
  removeBinding(id: string): void {
    this.plugin(id);
    this.codes.delete(id);
    this.options.ledger.db.prepare('DELETE FROM setting WHERE key = ?').run(bindingKey(id));
  }

  /** Every plugin, for Settings. */
  list(): PluginState[] {
    return [...this.plugins.values()].map(({ manifest }) => {
      const added = this.active.get(manifest.id)?.added;
      const health = [...(added?.sources ?? []), ...(added?.channels ?? [])].flatMap((s) =>
        s.health ? [s.health()] : [],
      )[0];
      const fields = (manifest.settings ?? []).map((field) => {
        const value = this.config(manifest.id, field.key);
        return {
          key: field.key,
          label: field.label,
          kind: field.kind,
          ...(field.options ? { options: field.options } : {}),
          ...(field.hint ? { hint: field.hint } : {}),
          ...(field.kind !== 'secret' && value !== undefined ? { value } : {}),
          set: value !== undefined,
        };
      });
      const code = this.openCode(manifest.id);
      const bound = this.bound(manifest.id);
      const setup = this.setups.get(manifest.id);
      return {
        id: manifest.id,
        name: manifest.name,
        summary: manifest.summary,
        on: this.active.has(manifest.id),
        programs: manifest.programs,
        services: manifest.services,
        effects: manifest.effects,
        ...(health ? { health: { name: manifest.id, ...health } } : {}),
        ...(fields.length > 0 ? { fields } : {}),
        ...(manifest.binding
          ? {
              binding: {
                hint: manifest.binding.hint,
                ...(bound ? { bound: bound.name ?? bound.id } : {}),
                ...(code
                  ? { code: code.code, expiresAt: new Date(code.expiresAt).toISOString() }
                  : {}),
              },
            }
          : {}),
        ...(manifest.setup
          ? {
              setup: {
                label: manifest.setup.label,
                hint: manifest.setup.hint,
                ...(manifest.setup.mode ? { mode: manifest.setup.mode } : {}),
                ...(setup && !setup.failed ? { running: true } : {}),
                ...(setup?.url && setup.expiresAt
                  ? { url: setup.url, expiresAt: new Date(setup.expiresAt).toISOString() }
                  : {}),
                ...(setup?.failed ? { failed: setup.failed } : {}),
              },
            }
          : {}),
        ...(this.removable.has(manifest.id) ? { removable: true } : {}),
      };
    });
  }

  /** The tools of the plugins that are on. */
  tools(): { plugin: string; tool: PluginTool }[] {
    return [...this.active].flatMap(([plugin, { added }]) =>
      (added.tools ?? []).map((tool) => ({ plugin, tool })),
    );
  }

  /** The lines the plugins that are on add for the main assistant. */
  prompts(): string[] {
    return [...this.active.values()].flatMap(({ added }) => (added.prompt ? [added.prompt] : []));
  }

  itemAction(source: string | undefined, action: string | undefined): ItemAction | undefined {
    if (!source || !action) return undefined;
    return this.active.get(source)?.added.itemActions?.[action as 'fix-ci'];
  }

  done(source: string | undefined): DoneAtSource | undefined {
    return source ? this.active.get(source)?.added.done : undefined;
  }

  /** The first plugin that is on and provides repositories. */
  repositories(): RepoProvider | undefined {
    for (const { added } of this.active.values()) if (added.repositories) return added.repositories;
    return undefined;
  }

  /**
   * Run something a plugin added, only while the plugin is still on: an action approved after its
   * plugin was turned off does not run.
   */
  guard<T>(id: string, work: () => T): T {
    if (!this.active.has(id)) throw new UserError(t('plugin.turnedOff'));
    return work();
  }

  private plugin(id: string): Plugin {
    const plugin = this.plugins.get(id);
    if (!plugin) throw new UserError(t('plugin.notFound'));
    return plugin;
  }

  private secretPath(id: string, key: string): string {
    return join(this.options.secrets, `plugin-${id}-${key}`);
  }

  private config(id: string, key: string): string | undefined {
    const field = this.plugins.get(id)?.manifest.settings?.find((f) => f.key === key);
    if (!field) return undefined;
    if (field.kind !== 'secret') return this.options.ledger.setting(configKey(id, key));
    try {
      return readFileSync(this.secretPath(id, key), 'utf8').trim() || undefined;
    } catch {
      return undefined;
    }
  }

  private openCode(id: string): OpenCode | undefined {
    const code = this.codes.get(id);
    if (code && code.expiresAt > Date.now() && code.tries < CODE_TRIES) return code;
    this.codes.delete(id);
    return undefined;
  }

  private bound(id: string): BoundPerson | undefined {
    const raw = this.options.ledger.setting(bindingKey(id));
    if (!raw) return undefined;
    try {
      const value = JSON.parse(raw) as BoundPerson;
      return typeof value.id === 'string' ? value : undefined;
    } catch {
      return undefined;
    }
  }

  private claim(id: string, text: string, who: BoundPerson): boolean {
    const open = this.openCode(id);
    if (!open || !this.active.has(id)) return false;
    const given = Buffer.from(text.trim());
    const want = Buffer.from(open.code);
    if (given.length !== want.length || !timingSafeEqual(given, want)) {
      open.tries++;
      return false;
    }
    this.codes.delete(id);
    const { ledger, gate } = this.options;
    const name = who.name?.slice(0, 100);
    const person = { id: who.id.slice(0, 200), ...(name ? { name } : {}) };
    const plugin = this.plugins.get(id)!.manifest.name;
    // The user opened the code and sent it themselves: their own change, recorded without a card.
    const outcome = gate.direct({
      taskId: 'user',
      runtime: 'quokka',
      actor: 'user',
      tool: 'settings.plugin-binding',
      effect: 'local-write',
      what: t('settings.op.pluginBound', { name: plugin, who: person.name ?? person.id }),
      where: t('settings.where'),
      preview: person.name ?? person.id,
      reversible: true,
    });
    if (!outcome.run) return false;
    ledger.atomic(() => {
      ledger.setSetting(bindingKey(id), JSON.stringify(person));
      ledger.events.append({ type: 'settings.changed' });
    });
    gate.settle(outcome.auditId, 'done');
    return true;
  }

  private activate(id: string): void {
    const plugin = this.plugins.get(id)!;
    const undo = new Set<() => void>();
    const added = plugin.activate(this.context(plugin, undo));
    const taken = new Set(this.tools().map(({ tool }) => tool.name));
    for (const tool of added.tools ?? [])
      if (taken.has(tool.name)) throw new Error(`plugin ${id}: tool ${tool.name} is taken`);
    this.active.set(id, { plugin, added, undo });
    for (const source of added.sources ?? []) source.start();
    for (const channel of added.channels ?? []) channel.start();
  }

  private async deactivate(id: string): Promise<void> {
    const active = this.active.get(id);
    if (!active) return;
    this.active.delete(id);
    for (const undo of active.undo) undo();
    await Promise.all(
      [...(active.added.sources ?? []), ...(active.added.channels ?? [])].map((s) => s.stop()),
    );
  }

  private context(plugin: Plugin, undo: Set<() => void>): PluginContext {
    const { manifest } = plugin;
    const { id } = manifest;
    const { ledger, gate } = this.options;
    const run = this.options.run ?? runProgram;
    const on = () => this.active.get(id)?.undo === undo;
    const own = (itemId: string): NeedsYouItem | undefined => {
      const item = ledger.needsYou.get(itemId);
      return item?.source === id ? item : undefined;
    };
    return {
      manifest,
      items: {
        reconcile: (items) => {
          if (!on()) return;
          for (const item of items)
            if (!item.id.startsWith(`${id}:`))
              throw new Error(`plugin ${id}: item ${item.id} is not its own`);
          ledger.needsYou.reconcile(
            id,
            items.map((item) => ({ ...item, kind: 'event' as const })),
          );
          this.options.onItemsReconciled?.(id);
        },
        get: own,
        act: (itemId) => {
          if (!own(itemId)) throw new UserError(t('needsYou.notFound'));
          return this.options.act(itemId);
        },
      },
      config: (key) => this.config(id, key),
      storage: {
        get: (key) => ledger.setting(dataKey(id, key)),
        set: (key, value) => {
          if (value === undefined)
            ledger.db.prepare('DELETE FROM setting WHERE key = ?').run(dataKey(id, key));
          else ledger.setSetting(dataKey(id, key), value);
        },
        list: (prefix) => {
          const fullPrefix = dataKey(id, prefix);
          const escaped = fullPrefix.replace(/[\\%_]/g, '\\$&');
          const rows = ledger.db
            .prepare("SELECT key, value FROM setting WHERE key LIKE ? ESCAPE '\\'")
            .all(`${escaped}%`) as unknown as { key: string; value: string }[];
          const ns = dataKey(id, '');
          return rows.map((row) => ({ key: row.key.slice(ns.length), value: row.value }));
        },
      },
      binding: {
        bound: () => this.bound(id),
        claim: (text, who) => this.claim(id, text, who),
      },
      conversation: {
        send: async (text, sendOptions) => {
          if (!on()) throw new UserError(t('plugin.turnedOff'));
          const prev = this.sendingPlugin;
          this.sendingPlugin = id;
          try {
            return await this.options.send(text, { ...sendOptions, channel: id });
          } catch (err) {
            if (err instanceof UserError) throw err;
            // The assistant's refusals (still replying, too long, unsupported vision) are meant for the user.
            const status = (err as { status?: number }).status;
            if (status === 400 || status === 409) throw new UserError((err as Error).message);
            throw err;
          } finally {
            if (this.sendingPlugin === id) this.sendingPlugin = prev;
          }
        },
        ...(this.options.readAttachment
          ? {
              readAttachment: (attachmentId: string) => this.options.readAttachment?.(attachmentId),
            }
          : {}),
        ...(this.options.readTaskImage
          ? {
              readTaskImage: (taskId: string, relPath: string) =>
                this.options.readTaskImage?.(taskId, relPath),
            }
          : {}),
        ...(this.options.listTaskOutputImages
          ? {
              listTaskOutputImages: (taskId: string) =>
                this.options.listTaskOutputImages?.(taskId) ?? [],
            }
          : {}),
        subscribe: (listener) => {
          const tell = (update: ChannelUpdate) => {
            try {
              listener(update);
            } catch (err) {
              console.error(err);
            }
          };
          const stopReports = ledger.routines.subscribeRuns((routine, run) => {
            if (on() && !run.quiet) tell({ kind: 'report', routine, run });
          });
          const stopEvents = ledger.events.subscribe((event) => {
            if (!on()) return;
            let update: ChannelUpdate | undefined;
            if (event.data.type === 'assistant.message') {
              if (ledger.chat.isRepeatedTaskEnding(event.data.message)) return;
              const fromChannel = event.data.message.role === 'user' && this.sendingPlugin === id;
              update = {
                kind: 'message',
                message: event.data.message,
                ...(event.data.message.role === 'user' ? { fromChannel } : {}),
              };
            } else if (event.data.type === 'approval.updated') {
              update = { kind: 'approval', approval: event.data.approval };
            } else if (event.data.type === 'assistant.replying') {
              update = { kind: 'replying', replying: event.data.replying };
            }
            if (update) tell(update);
          });
          const stop = () => {
            stopEvents();
            stopReports();
          };
          undo.add(stop);
          return () => {
            stop();
            undo.delete(stop);
          };
        },
      },
      approvals: {
        get: (approvalId) => gate.read(approvalId),
        list: () => gate.list(),
        decide: (approvalId, answer) => {
          if (!on()) throw new UserError(t('plugin.turnedOff'));
          if (answer !== 'once' && answer !== 'deny') throw new UserError(t('api.badBody'));
          try {
            return gate.decide(approvalId, answer);
          } catch (err) {
            if (err instanceof ApprovalError) throw new UserError(err.message);
            throw err;
          }
        },
      },
      appLink: (path) => {
        const origin = this.options.appOrigins()[0];
        return origin ? origin + path : undefined;
      },
      mobileLink: (path) => `quokka://${path.replace(/^\//, '')}`,
      onHealthChange: () => {
        if (on()) this.changed();
      },
      run: (program, args) =>
        manifest.programs.includes(program)
          ? run(program, args)
          : Promise.reject(new Error(`plugin ${id} does not declare ${program}`)),
      startRepoTask: (task) => this.options.startRepoTask(task),
      redact,
      warn: this.options.warn ?? ((message) => console.error(message)),
    };
  }
}
