// What a plugin is to Quokka (PRODUCT 7). A plugin declares what it reaches and, when
// turned on, returns what it adds. It works only through its context: its own Needs you items, the
// programs it declares, and tasks on a repository. It never sees the approval gate or the ledger;
// its tools describe what they would do, and Quokka asks the gate, runs them and records
// them.
import type {
  Approval,
  ApprovalReplyTo,
  ChatAttachment,
  ChatMessage,
  EffectKind,
  NeedsYouItem,
  NewChatMessage,
  Routine,
  RoutineRun,
  SourceStatus,
} from '@quokka/protocol';

export type {
  Approval,
  ApprovalReplyTo,
  ChatAttachment,
  ChatMessage,
  EffectKind,
  NeedsYouItem,
  NewChatMessage,
};

/** One thing the user fills in on the plugin's row in Settings, such as an app id. */
export interface SettingField {
  /** Such as `appId`. */
  key: string;
  /** From the string catalog. */
  label: string;
  /** A secret is write-only: Settings never shows the kept value, and only the plugin reads it. */
  kind: 'text' | 'secret' | 'choice';
  /** For a choice, the first is the default. */
  options?: { value: string; label: string }[];
  /** Where to find it, from the string catalog. */
  hint?: string;
}

/** An error whose message is meant for the user, as it is. */
export class UserError extends Error {}

export interface PluginManifest {
  /**
   * Lowercase, such as `github`. It names the plugin's Needs you items (`github:…`), their
   * source, and its tools' operations (`github.comment`).
   */
  id: string;
  /** From the string catalog. */
  name: string;
  summary: string;
  /** The command-line programs it runs, such as `gh`; it can run no other. */
  programs: string[];
  /** The services it reaches, such as `github.com`, shown before it is turned on. */
  services: string[];
  /** The kinds of effect its tools and actions have, shown before it is turned on. */
  effects: EffectKind[];
  /** What the user fills in, shown on its row in Settings. */
  settings?: SettingField[];
  /**
   * The plugin answers one person on an outside service, such as the user's Feishu account. They
   * are bound by a one-time code the user opens in Settings and sends from there; `hint`, from
   * the string catalog, says where to send it.
   */
  binding?: { hint: string };
  /**
   * The plugin can be set up in one step with the service's own app, such as creating a Feishu
   * app by scanning a code (`scan`, the default) or signing in to a remote MCP server in the
   * browser (`browser`): the plugin's `setup` does it. `label` names the button and `hint` says
   * what will happen, both from the string catalog.
   */
  setup?: { label: string; hint: string; mode?: 'scan' | 'browser' };
}

/** What a one-step setup shows the user: a link, drawn as a code to scan. */
export interface SetupLink {
  url: string;
  /** How long the link works. */
  expiresInMs: number;
}

/** What a one-step setup came back with. */
export interface SetupResult {
  /** Values for the manifest's fields, secrets included. */
  config: Record<string, string>;
  /** The person who did it, bound as if they had sent a one-time code. */
  bind?: BoundPerson;
}

/** An item a source reports. Its id starts with the plugin's id and a colon. */
export type SourceItem = Omit<NeedsYouItem, 'kind' | 'source' | 'taskId' | 'approvalId'> & {
  /** Lower ranks come first; within a rank, the newest. */
  rank: number;
};

/** The plugin's own Needs you items; it can see or change no other. */
export interface PluginItems {
  /**
   * Make the plugin's items exactly `items`. One the user dismissed stays out until it is newer;
   * one a task was started from keeps naming it.
   */
  reconcile(items: SourceItem[]): void;
  get(id: string): NeedsYouItem | undefined;
  /**
   * Run the suggested action on one of the plugin's items, as pressing it does: a task the item
   * already started and that is still going is returned instead of starting another.
   */
  act(id: string): StartedTask;
}

/** Something that feeds Needs you while the plugin is on. */
export interface Source {
  start(): void;
  /** Resolves once the source will not report again. */
  stop(): Promise<void>;
  /** Shown on the plugin's row in Settings. */
  health?(): Omit<SourceStatus, 'name'>;
}

export interface StartedTask {
  id: string;
  title: string;
}

export interface TaskReferenceInput {
  /** Short identifier/label for this reference block (e.g. `ci-failed-log` or `conversation-context`). */
  label: string;
  /** Optional inline excerpt shown directly inside `<reference-data>`. */
  inlineText?: string;
  /** Optional full text to stage as a read-only file under `.quokka/context/`. */
  fullText?: string;
  /** Optional filename when staging `fullText` under `.quokka/context/`. */
  fileName?: string;
  /** True when content comes from an untrusted external source (logs, GitHub, web, etc.). */
  untrusted: boolean;
  /**
   * Which end to trim when content exceeds inline or staged-file caps.
   * Defaults to `'end'` (keep the beginning); pass `'start'` for chronological logs or
   * conversation transcripts so the newest turns at the tail are preserved.
   */
  truncateFrom?: 'start' | 'end';
}

export interface RepoTask {
  title: string;
  /** What the user sees as the task's goal. */
  goal: string;
  /** What the user asked for, for the approval model; the title by default. Never outside text. */
  intent?: string;
  /** `owner/name`. */
  repository: string;
  /** A worker the user named; otherwise the one set in Settings. */
  runtime?: string;
  /** Where this task came from, shown on the task page. */
  origin?: { kind: 'assistant' | 'needs-you' | 'routine' | 'manual'; label: string; url?: string };
  /** Optional structured reference context separated from `goal` as read-only data. */
  references?: TaskReferenceInput[];
  /**
   * Once the local copy is ready: where the worker starts and what it is told. By default the
   * default branch and the goal.
   */
  prepare?: (repo: {
    path: string;
    /** Say what the task is doing now. */
    step(text: string): void;
    /** Whether `ref` (such as `origin/main`) resolves to a commit in the local copy. */
    hasRef?(ref: string): Promise<boolean>;
    /**
     * Fetch a specific ref from `origin` (such as `refs/pull/42/head`) into the local copy and
     * return a local ref suitable for `base`.
     */
    fetchRef?(ref: string): Promise<string>;
  }) => Promise<{ base: string; goal: string; references?: TaskReferenceInput[] }>;
}

/** The person a plugin answers on its outside service. */
export interface BoundPerson {
  /** Their id there, such as a Feishu open_id. */
  id: string;
  name?: string;
}

export interface PluginBinding {
  /** Who is bound, if anyone. */
  bound(): BoundPerson | undefined;
  /**
   * Someone who is not bound sent `text`: binds them when it is the open one-time code, and says
   * whether it was. Wrong guesses close the code after a few tries.
   */
  claim(text: string, who: BoundPerson): boolean;
}

/**
 * What happens in the conversation, on approval cards and in routines, for a chat channel. A
 * routine's result is a `report` and never a message (PRODUCT 3.3); runs of a quiet-when-OK check
 * that found nothing are left out.
 */
export type ChannelUpdate =
  | { kind: 'message'; message: ChatMessage; fromChannel?: boolean }
  | { kind: 'approval'; approval: Approval }
  | { kind: 'report'; routine: Routine; run: RoutineRun }
  | { kind: 'replying'; replying: boolean };

/** Raw image or file bytes a chat channel passes into the main assistant's conversation. */
export interface ImageAttachmentInput {
  bytes: Uint8Array;
  mimeType?: string;
  filename?: string;
}

export type AttachmentInput = ImageAttachmentInput;

/** The main assistant's conversation, for a plugin that is a chat channel. */
export interface Conversation {
  /**
   * Say `text` (and/or attach images/files, or reference an earlier message/approval via `about`)
   * to the main assistant as the user. Throws a UserError, meant for them, when it cannot be taken
   * now, such as while the assistant is still replying.
   */
  send(
    text: string,
    options?: {
      images?: ImageAttachmentInput[];
      attachments?: AttachmentInput[];
      about?: NewChatMessage['about'];
    },
  ): Promise<ChatMessage>;
  /** Read a stored conversation attachment (e.g. an assistant-generated image or file) by id. */
  readAttachment?(id: string): { meta: ChatAttachment; bytes: Uint8Array } | undefined;
  /** Read a verified raster image from a task's workspace, for outbound channel delivery. */
  readTaskImage?(
    taskId: string,
    relPath: string,
  ): { bytes: Uint8Array; mimeType: string; filename?: string } | undefined;
  /** List verified raster output images produced by a task, when its workspace is intact. */
  listTaskOutputImages?(taskId: string): { path: string; mimeType: string }[];
  /** Hear every new message, replying state change, card change and routine report from now on. Returns the function that stops. */
  subscribe(listener: (update: ChannelUpdate) => void): () => void;
}

/** Approval cards, for a chat channel that lets the user answer them. */
export interface PluginApprovals {
  get(id: string): Approval | undefined;
  /** Approvals currently waiting on the user, oldest first. */
  list?(): Approval[];
  /**
   * The bound person's answer, which is the user's. Only once or deny: other ways to allow stay in
   * the app. Throws a UserError when the card is gone or already answered.
   */
  decide(id: string, answer: 'once' | 'deny'): Approval;
}

export interface PluginContext {
  readonly manifest: PluginManifest;
  readonly items: PluginItems;
  /** What the user filled in for a field of the manifest's `settings`; secrets included. */
  config(key: string): string | undefined;
  /** Small values the plugin keeps for itself, such as which message shows which card. */
  readonly storage: {
    get(key: string): string | undefined;
    /** Without a value, forgets it. */
    set(key: string, value?: string): void;
    /** Every stored key starting with `prefix` (keys returned without plugin namespace prefix). */
    list?(prefix: string): { key: string; value: string }[];
  };
  readonly binding: PluginBinding;
  readonly conversation: Conversation;
  readonly approvals: PluginApprovals;
  /** A link into the app that works from the user's phone, while a remote connection is on. */
  appLink(path: string): string | undefined;
  /** Direct deep link into the native mobile app (`quokka://...`). */
  mobileLink?(path: string): string | undefined;
  /** Tell Settings that the plugin's health status changed. */
  onHealthChange?(): void;
  /**
   * Run a program from the manifest's `programs` and resolve with what it printed; rejects when it
   * fails, or for a program the manifest does not name.
   */
  run(program: string, args: string[]): Promise<string>;
  /** Start a task on a repository, cloned or fetched by the plugin that provides repositories. */
  startRepoTask(task: RepoTask): StartedTask;
  /** Take credentials out of text before it is shown or kept. */
  redact(text: string): string;
  /** Say something went wrong, for the person running Quokka. */
  warn(message: string): void;
}

/** One action with an effect, as the user will see it on an approval card. */
export interface Operation {
  /** Starts with the plugin's id and a dot, such as `github.comment`. */
  tool: string;
  effect: EffectKind;
  /** A verb and an object, in plain words. */
  what: string;
  where: string;
  /** The exact content; for a confirm-floor action, all of it. */
  preview: string;
  reversible: boolean;
  /** One short reason it asks; by default the effect's. */
  why?: string;
  /** What "for this task" or "always" covers; by default the tool and the target. */
  scope?: string;
  /** The user may change the content before confirming, up to this length. */
  edit?: { maxLength: number };
  /** External comment or message being replied to (plain text only, never model instructions). */
  replyTo?: ApprovalReplyTo;
}

/** A raster image produced by a plugin action (PNG, JPEG, WebP, or GIF; base64-encoded). */
export interface ActionImage {
  data: string;
  mimeType?: string;
  filename?: string;
}

/** What came of an action, for the main assistant now or for a notice later. */
export interface ActionResult {
  said: string;
  taskIds?: string[];
  images?: ActionImage[];
}

/** What a tool would do with these arguments. */
export type ToolPlan =
  /** A read: it goes ahead, is recorded, and its result reaches the model as data. */
  | { op: Operation & { effect: 'read-only' }; read(): Promise<unknown> }
  /** An action: it runs once allowed; `content` is the user's changed text, when they changed it. */
  | { op: Operation; run(content?: string): ActionResult | Promise<ActionResult> };

/** A tool for the main assistant. */
export interface PluginTool {
  /** Unique across plugins, such as `reply_on_github`. */
  name: string;
  description: string;
  /** A JSON schema for the arguments, such as one built with pi-schema. */
  parameters: object;
  /** Throw a UserError when the arguments do not fit. */
  plan(args: Record<string, unknown>): ToolPlan | Promise<ToolPlan>;
  /** What the user sees while it runs, such as 读取 owner/name#12. */
  activity(args: Record<string, unknown>): string;
}

/** The suggested action on one of the plugin's items, such as fixing a failed CI run. */
export interface ItemAction {
  run(item: NeedsYouItem): StartedTask;
}

/** Marking one of the plugin's items done where it came from, such as read on GitHub. */
export interface DoneAtSource {
  /** Whether this item can be marked done. */
  can(item: NeedsYouItem): boolean;
  operation(item: NeedsYouItem): Operation;
  /** Once allowed. The item then leaves Needs you. */
  run(item: NeedsYouItem): Promise<void>;
}

/** Lightweight status snapshot for a watched pull request (Phase 2 external watch). */
export interface PullRequestWatchStatus {
  state: 'open' | 'merged' | 'closed';
  checks?: 'pending' | 'passed' | 'failed';
  /** Short human-readable summary of a failing check or review state. */
  detail?: string;
}

/** Local copies of repositories for tasks. */
export interface RepoProvider {
  /** Clone `repository` (owner/name) into `path`. */
  clone(repository: string, path: string): Promise<void>;
  /** Open a pull request for a pushed branch on the forge, returning the PR URL. */
  createPullRequest?(input: {
    repository: string;
    title: string;
    head: string;
    body: string;
    base?: string;
    draft?: boolean;
  }): Promise<string>;
  /** Return the URL of an existing pull request for `head` branch on `repository`, if any. */
  findPullRequestForBranch?(input: {
    repository: string;
    head: string;
  }): Promise<string | undefined>;
  /** Inspect the current merge/CI status of a watched pull request URL. */
  inspectPullRequest?(input: {
    repository: string;
    url: string;
  }): Promise<PullRequestWatchStatus | undefined>;
}

/** A chat channel, such as Feishu: runs while the plugin is on. */
export type Channel = Source;

/** What a plugin adds while it is on. */
export interface Contributions {
  sources?: Source[];
  channels?: Channel[];
  tools?: PluginTool[];
  /** By the action named on an item. */
  itemActions?: Partial<Record<NonNullable<NeedsYouItem['action']>, ItemAction>>;
  done?: DoneAtSource;
  repositories?: RepoProvider;
  /** A few lines for the main assistant on using the plugin's tools. */
  prompt?: string;
}

export interface Plugin {
  readonly manifest: PluginManifest;
  /** Called when the plugin is turned on, or when quokka starts with it on. */
  activate(context: PluginContext): Contributions;
  /**
   * The one-step setup the manifest offers. It runs only when the user presses its button, even
   * while the plugin is off; Quokka keeps what it returns, binds the person, and turns the
   * plugin on. Throw a UserError, meant for the user, when it fails; stop when `signal` aborts.
   */
  setup?(io: { signal: AbortSignal; show(link: SetupLink): void }): Promise<SetupResult>;
}

export function definePlugin(plugin: Plugin): Plugin {
  return plugin;
}
