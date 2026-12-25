// Needs you, tasks, routines, settings and the conversation with the assistant, kept in sync with the daemon: each read
// once, then every change from the event stream. Framework-free; the web and mobile apps render what
// it reports. While the connection is down it keeps the last known state, and when it comes back it
// picks up from the last event it saw.
import type {
  Approval,
  ApprovalAnswer,
  ApprovalDecision,
  ApprovalMode,
  AssistantChange,
  AssistantState,
  FastModelChange,
  AuditAskNextTimeResult,
  AuditFilter,
  AuditPage,
  AuditUndoResult,
  ChatActivity,
  ChatAttachment,
  ChatDraft,
  ChatMessage,
  ConnectorName,
  DeviceKind,
  DevicesSetup,
  DirectoryBrowseResult,
  DreamRun,
  MemoryChange,
  MemoryCreate,
  MemoryNode,
  MemoryView,
  OpenLoopPatch,
  OpenLoopView,
  ProactiveEvolutionRunView,
  ProactiveSpecOverview,
  ProactiveSpecVersionView,
  ProactivityStats,
  WarmContextItem,
  NewCustomMcpPlugin,
  NewLocalMount,
  UpdateLocalMount,
  ProjectChange,
  TaskRepositoryChoice,
  NewSkill,
  SkillDetail,
  SkillSummary,
  ModelChoice,
  OpenedPairing,
  PairResult,
  Settings,
  Event,
  Routine,
  RoutineChange,
  RoutineRun,
  RoutineRunPage,
  NeedsYouBatchAction,
  NeedsYouBatchResult,
  NeedsYouItem,
  NewChatMessage,
  NewTask,
  Task,
  TaskDiff,
  TaskDraft,
  TaskFile,
  TaskFileContent,
  TaskNextRequest,
  TaskPrRequest,
  TaskStep,
  TaskTurn,
  UsageRange,
  UsageSummary,
  WorkerConfigChange,
  WorkerModelCatalog,
  WorkerUpdateResult,
} from '@quokka/protocol';

/**
 * connecting: no list yet. live: the list is current. reconnecting: showing the last known list
 * while the connection is down. signedOut: the daemon does not know this client.
 */
export type Connection = 'connecting' | 'live' | 'reconnecting' | 'signedOut';

export interface NeedsYouState {
  /** Undefined until the first list arrives. */
  items: NeedsYouItem[] | undefined;
  /** The cards waiting on an answer, by id, for the items whose kind is approval. */
  approvals: Record<string, Approval>;
  /**
   * Cards this client saw waiting that have since been answered, expired or voided, by id, so they
   * can say what came of them before they leave (DESIGN 3, states). Newest last, at most 20.
   */
  settled: Record<string, Approval>;
  /** Every task, newest first. */
  tasks: Task[];
  /**
   * Live step updates received via SSE, keyed by task id, so detail pages update incrementally.
   * Only added to what a page read itself: a task that is not running can lose its entry, and a
   * full resync drops them all, so a page reads the steps again when its entry goes away.
   */
  liveSteps?: Record<string, TaskStep[]> | undefined;
  /** The conversation; undefined until it is read. */
  assistant: ConversationState | undefined;
  /** Routines, in the order they next run; undefined until they are read. */
  routines: Routine[] | undefined;
  /** Settings; undefined until they are read. */
  settings: Settings | undefined;
  connection: Connection;
}

export interface ConversationState extends AssistantState {
  /** The reply so far while it streams; empty otherwise. Never kept. */
  draft: string;
  /** Quiet status while thinking or running a tool before text arrives. */
  draftStatus?: string;
  /** Live tool calls in the current streaming turn; cleared once kept. */
  draftActivity?: ChatActivity[];
}

/** Live streaming draft state delivered independently of global app state. */
export interface DraftSnapshot {
  text: string;
  status?: string;
  activity?: ChatActivity[];
}

/** Lightweight external store for high-frequency streaming drafts (compatible with useSyncExternalStore). */
export interface DraftStore {
  getSnapshot(): DraftSnapshot;
  subscribe(listener: () => void): () => void;
  set(next: DraftSnapshot): void;
  reset(): void;
}

export const EMPTY_DRAFT: DraftSnapshot = Object.freeze({ text: '' });

/** Decode an incoming SSE `draft` payload (either a full snapshot or an incremental `delta` suffix). */
export function applyDraftUpdate(prevText: string, payload: ChatDraft): DraftSnapshot {
  const text = typeof payload.delta === 'string' ? prevText + payload.delta : payload.text;
  const activity = payload.activity && payload.activity.length > 0 ? payload.activity : undefined;
  if (!text && !payload.status && !activity) return EMPTY_DRAFT;
  return {
    text,
    ...(payload.status ? { status: payload.status } : {}),
    ...(activity ? { activity } : {}),
  };
}

/** Create a lightweight subscribable store for live streaming drafts. */
export function createDraftStore(): DraftStore {
  let snapshot: DraftSnapshot = EMPTY_DRAFT;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next) {
      if (
        next.text === snapshot.text &&
        next.status === snapshot.status &&
        next.activity === snapshot.activity
      ) {
        return;
      }
      snapshot = !next.text && !next.status && !next.activity ? EMPTY_DRAFT : next;
      notify();
    },
    reset() {
      if (snapshot === EMPTY_DRAFT) return;
      snapshot = EMPTY_DRAFT;
      notify();
    },
  };
}

/** Live streaming drafts for one task, keyed by itemId. */
export type TaskDraftSnapshot = Readonly<Record<string, TaskDraft>>;

export const EMPTY_TASK_DRAFTS: TaskDraftSnapshot = Object.freeze({});

/** Lightweight external store for high-frequency per-task streaming drafts (`event: task.draft`). */
export interface TaskDraftStore {
  getTaskSnapshot(taskId: string): TaskDraftSnapshot;
  subscribe(listener: () => void): () => void;
  subscribeTask(taskId: string, listener: () => void): () => void;
  apply(draft: TaskDraft): void;
  clearTask(taskId: string): void;
  reset(): void;
}

/** Decode an incoming SSE `task.draft` payload (full snapshot or incremental `delta` suffix). */
export function applyTaskDraftUpdate(prev: TaskDraft | undefined, payload: TaskDraft): TaskDraft {
  const canAppend =
    typeof payload.delta === 'string' &&
    prev !== undefined &&
    prev.taskId === payload.taskId &&
    prev.itemId === payload.itemId &&
    prev.kind === payload.kind;
  const text = canAppend ? prev.text + payload.delta : payload.text;
  return {
    taskId: payload.taskId,
    turn: payload.turn,
    itemId: payload.itemId,
    kind: payload.kind,
    text,
    ...(payload.done ? { done: true } : {}),
  };
}

/** Create a per-task subscribable store for live `event: task.draft` updates. */
export function createTaskDraftStore(): TaskDraftStore {
  const byTask = new Map<string, TaskDraftSnapshot>();
  const globalListeners = new Set<() => void>();
  const taskListeners = new Map<string, Set<() => void>>();

  const notifyTask = (taskId: string) => {
    const scoped = taskListeners.get(taskId);
    if (scoped) {
      for (const listener of scoped) listener();
    }
    for (const listener of globalListeners) listener();
  };

  const notifyAll = (affectedTaskIds: Iterable<string>) => {
    const notified = new Set<() => void>();
    for (const taskId of affectedTaskIds) {
      const scoped = taskListeners.get(taskId);
      if (!scoped) continue;
      for (const listener of scoped) {
        if (!notified.has(listener)) {
          notified.add(listener);
          listener();
        }
      }
    }
    for (const listener of globalListeners) {
      if (!notified.has(listener)) {
        notified.add(listener);
        listener();
      }
    }
  };

  return {
    getTaskSnapshot: (taskId) => byTask.get(taskId) ?? EMPTY_TASK_DRAFTS,
    subscribe(listener) {
      globalListeners.add(listener);
      return () => {
        globalListeners.delete(listener);
      };
    },
    subscribeTask(taskId, listener) {
      let set = taskListeners.get(taskId);
      if (!set) {
        set = new Set();
        taskListeners.set(taskId, set);
      }
      set.add(listener);
      return () => {
        const current = taskListeners.get(taskId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) taskListeners.delete(taskId);
      };
    },
    apply(draft) {
      const current = byTask.get(draft.taskId);
      if (draft.done) {
        if (!current || !(draft.itemId in current)) return;
        const { [draft.itemId]: _, ...rest } = current;
        if (Object.keys(rest).length === 0) byTask.delete(draft.taskId);
        else byTask.set(draft.taskId, rest);
        notifyTask(draft.taskId);
        return;
      }
      const prev = current?.[draft.itemId];
      const next = applyTaskDraftUpdate(prev, draft);
      if (prev && prev.text === next.text && prev.kind === next.kind && prev.turn === next.turn) {
        return;
      }
      byTask.set(draft.taskId, { ...(current ?? {}), [draft.itemId]: next });
      notifyTask(draft.taskId);
    },
    clearTask(taskId) {
      if (!byTask.has(taskId)) return;
      byTask.delete(taskId);
      notifyTask(taskId);
    },
    reset() {
      if (byTask.size === 0) return;
      const affected = [...byTask.keys()];
      byTask.clear();
      notifyAll(affected);
    },
  };
}

/** The part of the browser's EventSource this needs. */
export interface EventSourceLike {
  readonly readyState: number;
  onopen: ((this: never, ev: unknown) => unknown) | null;
  onmessage: ((this: never, ev: { data: string }) => unknown) | null;
  onerror: ((this: never, ev: unknown) => unknown) | null;
  /** For named events: the assistant's drafts arrive as `draft`. */
  addEventListener?(type: string, listener: (ev: { data: string }) => void): void;
  close(): void;
}

export interface WatchOptions {
  /** Where the API is, such as /api, or https://desk.tail1234.ts.net/api for the app. */
  base?: string;
  /** The app's device token, sent as a bearer token; a browser uses its cookie instead. */
  token?: string;
  /** Cached state from a previous session so mobile renders immediately while reconnecting. */
  initialState?: Partial<NeedsYouState>;
  fetch?: (
    url: string,
    init: { credentials?: 'same-origin'; headers?: Record<string, string> },
  ) => Promise<{
    ok: boolean;
    status: number;
    headers: { get(name: string): string | null };
    json(): Promise<unknown>;
  }>;
  /** The app's EventSource takes headers, for the token; the browser's does not need them. */
  EventSource?: new (url: string, init?: { headers?: Record<string, string> }) => EventSourceLike;
  /** How long to wait before trying again after the daemon could not be reached. */
  retryMs?: number;
  /**
   * Close and resync a silent EventSource when neither events nor `ping` heartbeats arrive within
   * this window (ms). Defaults to 45_000 (safely above daemon's 25_000ms heartbeat); set 0 to disable.
   */
  heartbeatTimeoutMs?: number;
  /** Request incremental SSE draft deltas (`?draft=delta`) to avoid re-sending full text each tick. */
  draftDelta?: boolean;
  /** When true, deliver `event: draft` updates only via `onDraftChange` without re-rendering full app state. */
  separateDraft?: boolean;
  /** Optional high-frequency draft callback (receives decoded full text, status, and activity). */
  onDraftChange?(draft: DraftSnapshot): void;
  /** Optional high-frequency task streaming draft callback (`event: task.draft`). */
  onTaskDraftChange?(draft: TaskDraft): void;
  /** Called when live task drafts are cleared (for one task or all tasks on full resync). */
  onTaskDraftReset?(taskId?: string): void;
  onChange(state: NeedsYouState): void;
}

export interface WatcherHandle {
  /** Stop watching and close any open stream permanently. */
  stop(): void;
  /** Suspend the stream (e.g. when a mobile app enters background) while keeping last state. */
  pause(): void;
  /** Resume after pause, catching up incrementally from the last event seq when possible. */
  resume(): void;
  /** Force an immediate resync (e.g. after network switch, watchdog timeout or pull-to-refresh). */
  reconnect(): void;
}

const CLOSED = 2;

/**
 * The list after one event. A known id is replaced where it is. A new approval goes first; any
 * other new item goes first after the approvals, which always lead (the daemon ranks them so).
 */
export function applyEvent(items: NeedsYouItem[], event: Event): NeedsYouItem[] {
  const { data } = event;
  if (data.type === 'needs-you.removed') return items.filter((item) => item.id !== data.id);
  if (data.type !== 'needs-you.added') return items;
  const at = items.findIndex((item) => item.id === data.item.id);
  if (at >= 0) return items.map((item, i) => (i === at ? data.item : item));
  const after =
    data.item.kind === 'approval' ? 0 : items.filter((i) => i.kind === 'approval').length;
  return [...items.slice(0, after), data.item, ...items.slice(after)];
}

/** Apply one `task.step` event incrementally without triggering full step/diff refetches. */
export function applyLiveSteps(
  liveSteps: Record<string, TaskStep[]> | undefined,
  event: Event,
): Record<string, TaskStep[]> | undefined {
  if (event.data.type !== 'task.step') return liveSteps;
  const { step } = event.data;
  const current = liveSteps?.[step.taskId] ?? [];
  const at = current.findIndex((s) => s.id === step.id);
  const next = at < 0 ? [...current, step] : current.map((s, i) => (i === at ? step : s));
  return { ...(liveSteps ?? {}), [step.taskId]: next };
}

/** How many tasks that are not running keep their live steps. */
export const LIVE_STEPS_IDLE_KEEP = 5;

/**
 * Drop the live steps of tasks that stopped running, except the most recently updated few, so an app
 * left open for days does not keep every step it ever heard of. `current` is the task the latest
 * event was about; its steps always stay.
 */
export function pruneLiveSteps(
  liveSteps: Record<string, TaskStep[]> | undefined,
  tasks: readonly Task[],
  current?: string,
): Record<string, TaskStep[]> | undefined {
  if (!liveSteps || Object.keys(liveSteps).length <= LIVE_STEPS_IDLE_KEEP) return liveSteps;
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const idle = Object.keys(liveSteps).filter((id) => {
    const status = byId.get(id)?.status;
    return id !== current && status !== 'running' && status !== 'queued';
  });
  if (idle.length <= LIVE_STEPS_IDLE_KEEP) return liveSteps;
  const updated = (id: string) => Date.parse(byId.get(id)?.updatedAt ?? '') || 0;
  const dropped = new Set(idle.sort((a, b) => updated(b) - updated(a)).slice(LIVE_STEPS_IDLE_KEEP));
  return Object.fromEntries(Object.entries(liveSteps).filter(([id]) => !dropped.has(id)));
}

/** The tasks after one event: a known task is replaced where it is; a new one goes first. */
export function applyTask(tasks: Task[], event: Event): Task[] {
  if (event.data.type !== 'task.updated') return tasks;
  const { task } = event.data;
  const at = tasks.findIndex((t) => t.id === task.id);
  return at < 0 ? [task, ...tasks] : tasks.map((t, i) => (i === at ? task : t));
}

function compareRoutine(a: Routine, b: Routine): number {
  if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
  if (a.nextRunAt && b.nextRunAt) return Date.parse(a.nextRunAt) - Date.parse(b.nextRunAt);
  if (a.nextRunAt) return -1;
  if (b.nextRunAt) return 1;
  return 0;
}

/** The routines after one event: kept sorted by enabled + next run (stable on ties). */
export function applyRoutine(routines: Routine[] | undefined, event: Event): Routine[] | undefined {
  if (!routines) return routines;
  const { data } = event;
  if (data.type === 'routine.removed') return routines.filter((r) => r.id !== data.id);
  if (data.type !== 'routine.updated') return routines;
  const at = routines.findIndex((r) => r.id === data.routine.id);
  const next =
    at < 0 ? [...routines, data.routine] : routines.map((r, i) => (i === at ? data.routine : r));
  return next.sort(compareRoutine);
}

/** Deduplicate chat messages by stable message id, keeping the latest snapshot in id order. */
export function dedupeMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  const byId = new Map<number, ChatMessage>();
  for (const message of messages) {
    byId.set(message.id, message);
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

/** The conversation after one event: a message is added once, in id order. */
export function applyChat(
  conversation: ConversationState | undefined,
  event: Event,
): ConversationState | undefined {
  if (!conversation) return conversation;
  const { data } = event;
  if (data.type === 'assistant.replying') {
    const { draftStatus: _, draftActivity: __, ...rest } = conversation;
    return {
      ...rest,
      replying: data.replying,
      ...(data.replying ? {} : { draft: '' }),
    };
  }
  if (data.type === 'approval.updated' && data.approval.proposal) {
    const incoming = data.approval.proposal;
    let anyChanged = false;
    const messages = conversation.messages.map((msg) => {
      if (!msg.proposals || !msg.proposals.some((p) => p.approvalId === incoming.approvalId)) {
        return msg;
      }
      let msgChanged = false;
      const nextProposals = msg.proposals.map((p) => {
        if (p.approvalId !== incoming.approvalId) return p;
        if (
          p.state === 'started' &&
          p.taskId &&
          !(incoming.state === 'started' && incoming.taskId)
        ) {
          return p;
        }
        if (p.state !== 'waiting' && incoming.state === 'waiting') {
          return p;
        }
        msgChanged = true;
        return incoming;
      });
      if (!msgChanged) return msg;
      anyChanged = true;
      return { ...msg, proposals: nextProposals };
    });
    return anyChanged ? { ...conversation, messages } : conversation;
  }
  if (data.type !== 'assistant.message') return conversation;
  const { message } = data;
  if (conversation.messages.some((m) => m.id === message.id)) return conversation;
  const messages = dedupeMessages([...conversation.messages, message]);
  // The finished reply replaces its draft.
  if (message.role === 'assistant') {
    const { draftStatus: _, draftActivity: __, ...rest } = conversation;
    return { ...rest, messages, draft: '' };
  }
  return { ...conversation, messages };
}

type Result<T> = { ok: true; value: T } | { ok: false; status: number; message?: string };

/** Where the API is and how to reach it; a browser needs none of it. */
export type CallOptions = {
  /** /api by default; an absolute URL for the app. */
  base?: string;
  fetch?: typeof globalThis.fetch;
  /** The app's device token, sent as a bearer token. */
  token?: string;
  /** Optional abort signal to cancel slow/timed-out requests. */
  signal?: AbortSignal;
};

const authHeaders = (token: string | undefined): Record<string, string> =>
  token === undefined ? {} : { authorization: `Bearer ${token}` };

async function call<T>(
  path: string,
  init: { method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: unknown },
  options: CallOptions,
): Promise<Result<T>> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  try {
    const response = await fetchFn(`${options.base ?? '/api'}${path}`, {
      method: init.method,
      ...(options.token === undefined ? { credentials: 'same-origin' as const } : {}),
      headers: {
        ...authHeaders(options.token),
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const body = (await response.json().catch(() => undefined)) as unknown;
    if (response.ok) return { ok: true, value: body as T };
    const message = (body as { message?: string } | undefined)?.message;
    return { ok: false, status: response.status, ...(message ? { message } : {}) };
  } catch {
    return { ok: false, status: 0 };
  }
}

/** Take an item's own action, such as fixing a failed CI run. Resolves with the task it started. */
export const actOnItem = (id: string, options: CallOptions = {}) =>
  call<Task>(`/needs-you/${encodeURIComponent(id)}/act`, { method: 'POST' }, options);

/** Hide an item until its source reports something newer; it leaves through the event stream. */
export const dismissItem = (id: string, options: CallOptions = {}) =>
  call<undefined>(`/needs-you/${encodeURIComponent(id)}/dismiss`, { method: 'POST' }, options);

/** Mark a GitHub item done: read on GitHub, as the user. It leaves through the event stream. */
export const markItemDone = (id: string, options: CallOptions = {}) =>
  call<undefined>(`/needs-you/${encodeURIComponent(id)}/done`, { method: 'POST' }, options);

/** Batch dismiss, mark done, or restore (undo recent dismiss) one or more event-source items. */
export const batchNeedsYou = (
  action: NeedsYouBatchAction,
  ids: string[],
  options: CallOptions = {},
) =>
  call<NeedsYouBatchResult>('/needs-you/batch', { method: 'POST', body: { action, ids } }, options);

/** Undo a recent dismissal for one or more items. */
export const restoreNeedsYouItems = (ids: string[], options: CallOptions = {}) =>
  batchNeedsYou('restore', ids, options);

/** Create and start a new task session directly from the Tasks surface (`POST /tasks`). */
export const createTask = (input: NewTask, options: CallOptions = {}) =>
  call<Task>('/tasks', { method: 'POST', body: input }, options);

export const stopTask = (id: string, options: CallOptions = {}) =>
  call<Task>(`/tasks/${encodeURIComponent(id)}/stop`, { method: 'POST' }, options);

/** Resume a stopped task in its kept workspace with preserved session context. */
export const resumeTask = (id: string, options: CallOptions = {}) =>
  call<Task>(`/tasks/${encodeURIComponent(id)}/resume`, { method: 'POST' }, options);

/**
 * Tell a task something new: while active, queues by default (`mode: 'queue'`) or interrupts
 * immediately (`mode: 'interrupt'`); once ended, continues in its workspace with context.
 */
export const instructTask = (
  id: string,
  text?: string,
  options: CallOptions & {
    mode?: 'queue' | 'interrupt';
    freshSession?: boolean;
    attachmentIds?: string[];
    model?: string;
    thinking?: string;
    /** Start the next agent on a task that waits to be handed over; `text` goes to that agent. */
    handover?: boolean;
    /** On a task that is not running: the agent that carries on from here. */
    runtime?: string;
  } = {},
) => {
  const { mode, freshSession, attachmentIds, model, thinking, handover, runtime, ...callOpts } =
    options;
  const body: {
    text?: string;
    mode?: 'queue' | 'interrupt';
    freshSession?: boolean;
    attachmentIds?: string[];
    model?: string;
    thinking?: string;
    handover?: boolean;
    runtime?: string;
  } = {};
  if (handover) body.handover = true;
  if (runtime) body.runtime = runtime;
  if (text) body.text = text;
  if (mode) body.mode = mode;
  if (freshSession !== undefined) body.freshSession = freshSession;
  if (attachmentIds && attachmentIds.length > 0) body.attachmentIds = attachmentIds;
  if (model !== undefined) body.model = model;
  if (thinking !== undefined) body.thinking = thinking;
  return call<Task>(
    `/tasks/${encodeURIComponent(id)}/instruct`,
    { method: 'POST', body },
    callOpts,
  );
};

/** Promote a queued instruction to interrupt the current turn and run immediately. */
export const promoteQueuedInstruction = (id: string, queueId: string, options: CallOptions = {}) =>
  call<Task>(
    `/tasks/${encodeURIComponent(id)}/queue/${encodeURIComponent(queueId)}/promote`,
    { method: 'POST' },
    options,
  );

/** Cancel a queued instruction before it runs. */
export const cancelQueuedInstruction = (id: string, queueId: string, options: CallOptions = {}) =>
  call<Task>(
    `/tasks/${encodeURIComponent(id)}/queue/${encodeURIComponent(queueId)}`,
    { method: 'DELETE' },
    options,
  );

/**
 * A task's record, oldest first. `limit` reads only the newest that many; `prose: false` leaves out
 * what the agent wrote and thought.
 */
export const taskSteps = (
  id: string,
  { limit, prose, ...options }: CallOptions & { limit?: number; prose?: boolean } = {},
) => {
  const query = [
    ...(limit === undefined ? [] : [`limit=${limit}`]),
    ...(prose === false ? ['prose=false'] : []),
  ].join('&');
  return call<TaskStep[]>(
    `/tasks/${encodeURIComponent(id)}/steps${query && `?${query}`}`,
    { method: 'GET' },
    options,
  );
};

/** A task's multi-turn conversation turns, oldest first. */
export const taskTurns = (id: string, options: CallOptions = {}) =>
  call<TaskTurn[]>(`/tasks/${encodeURIComponent(id)}/turns`, { method: 'GET' }, options);

/** A task's git diff since its base commit. */
export const taskDiff = (id: string, options: CallOptions = {}) =>
  call<TaskDiff>(`/tasks/${encodeURIComponent(id)}/diff`, { method: 'GET' }, options);

/** Files saved in a task's workspace. */
export const taskFiles = (id: string, options: CallOptions = {}) =>
  call<TaskFile[]>(`/tasks/${encodeURIComponent(id)}/files`, { method: 'GET' }, options);

/** Text preview of one file in a task's workspace. */
export const taskFile = (id: string, path: string, options: CallOptions = {}) =>
  call<TaskFileContent>(
    `/tasks/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`,
    { method: 'GET' },
    options,
  );

/** Download URL for a file (text or binary) saved in a task's workspace. */
export const taskFileDownloadUrl = (id: string, path: string, base = '/api'): string =>
  `${base}/tasks/${encodeURIComponent(id)}/download?path=${encodeURIComponent(path)}`;

/** Download URL for everything a task without a repository left in its workspace, as one archive. */
export const taskArchiveUrl = (id: string, base = '/api'): string =>
  `${base}/tasks/${encodeURIComponent(id)}/archive`;

/** Inline image URL for a verified raster image (PNG/JPEG/WebP/GIF) saved in a task's workspace. */
export const taskImageUrl = (id: string, path: string, base = '/api'): string =>
  `${base}/tasks/${encodeURIComponent(id)}/image?path=${encodeURIComponent(path)}`;

/** Propose pushing unpushed commits on the task's branch through the approval gate. */
export const pushTask = (id: string, options: CallOptions = {}) =>
  call<Task>(`/tasks/${encodeURIComponent(id)}/push`, { method: 'POST' }, options);

/** Open a pull request for a pushed task branch directly after the user confirms title/body inline. */
export const createTaskPr = (id: string, request: TaskPrRequest = {}, options: CallOptions = {}) =>
  call<Task>(`/tasks/${encodeURIComponent(id)}/pr`, { method: 'POST', body: request }, options);

/** Manually remove an ended task's local workspace. */
export const cleanTaskWorkspace = (id: string, options: CallOptions = {}) =>
  call<Task>(`/tasks/${encodeURIComponent(id)}/clean`, { method: 'POST' }, options);

/** Advance, settle, discard, or attach a watch condition on a task via the universal closure router. */
export const advanceTaskNext = (id: string, request: TaskNextRequest, options: CallOptions = {}) =>
  call<Task>(`/tasks/${encodeURIComponent(id)}/next`, { method: 'POST', body: request }, options);

type Options = CallOptions;

export const updateRoutine = (id: string, change: RoutineChange, options: Options = {}) =>
  call<Routine>(`/routines/${encodeURIComponent(id)}`, { method: 'PATCH', body: change }, options);

export const deleteRoutine = (id: string, options: Options = {}) =>
  call<undefined>(`/routines/${encodeURIComponent(id)}`, { method: 'DELETE' }, options);

export const runRoutine = (id: string, options: Options = {}) =>
  call<Routine>(`/routines/${encodeURIComponent(id)}/run`, { method: 'POST' }, options);

export interface RoutineRunsQuery {
  before?: string;
  limit?: number;
}

/** Recorded runs for one routine, newest first. */
export const routineRuns = (id: string, query: RoutineRunsQuery = {}, options: Options = {}) => {
  const params = new URLSearchParams();
  if (query.before) params.set('before', query.before);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  const qs = params.toString();
  const basePath = `/routines/${encodeURIComponent(id)}/runs`;
  return call<RoutineRunPage>(qs ? `${basePath}?${qs}` : basePath, { method: 'GET' }, options);
};

/** Full details and Markdown content for one recorded routine run. */
export const routineRun = (id: string, runId: string, options: Options = {}) =>
  call<RoutineRun>(
    `/routines/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}`,
    { method: 'GET' },
    options,
  );

/** Mark a recorded routine run as read across all devices. */
export const markRoutineRunRead = (id: string, runId: string, options: Options = {}) =>
  call<RoutineRun>(
    `/routines/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/read`,
    { method: 'POST' },
    options,
  );

/** Set up the main assistant's model and save it; without `key`, the provider's kept key is used. */
export const setAssistant = (change: AssistantChange, options: Options = {}) =>
  call<Settings>('/settings/assistant', { method: 'PUT', body: change }, options);

/** Set or clear the optional saved model used for fast background jobs (approval judge, triage, closure, summaries). */
export const setFastModel = (change: FastModelChange, options: Options = {}) =>
  call<Settings>('/settings/assistant/fast-model', { method: 'PUT', body: change }, options);

/** Take a saved model off the list; the provider's key goes with the last model that used it. */
export const forgetModel = (
  provider: string,
  model: string,
  auth: 'key' | 'subscription' | 'gateway' = 'key',
  options: Options = {},
) =>
  call<Settings>(
    `/settings/assistant/saved?provider=${encodeURIComponent(provider)}&model=${encodeURIComponent(model)}${auth === 'subscription' || auth === 'gateway' ? `&auth=${auth}` : ''}`,
    { method: 'DELETE' },
    options,
  );

/** Start signing in to a subscription; what to open arrives with a later settings change. */
export const startSignIn = (provider: string, options: Options = {}) =>
  call<Settings>('/settings/assistant/signin', { method: 'POST', body: { provider } }, options);

/** Answer what the sign-in asked, such as the code the vendor's page showed. */
export const replySignIn = (answer: string, options: Options = {}) =>
  call<Settings>('/settings/assistant/signin', { method: 'PUT', body: { answer } }, options);

/** Stop a sign-in under way, or clear why the last one failed. */
export const cancelSignIn = (options: Options = {}) =>
  call<Settings>('/settings/assistant/signin', { method: 'DELETE' }, options);

/** The models a provider or gateway offers. */
export const modelChoices = (
  provider: string,
  auth: 'key' | 'subscription' | 'gateway' = 'key',
  options: Options & { baseUrl?: string; key?: string } = {},
) => {
  const { baseUrl, key, ...callOptions } = options;
  if (auth === 'gateway' && (baseUrl || key)) {
    return call<ModelChoice[]>(
      '/settings/models',
      {
        method: 'POST',
        body: {
          provider,
          auth,
          ...(baseUrl ? { baseUrl } : {}),
          ...(key ? { key } : {}),
        },
      },
      callOptions,
    );
  }
  return call<ModelChoice[]>(
    `/settings/models?provider=${encodeURIComponent(provider)}${auth === 'subscription' || auth === 'gateway' ? `&auth=${auth}` : ''}`,
    { method: 'GET' },
    callOptions,
  );
};

export const setApprovalMode = (mode: ApprovalMode, options: Options = {}) =>
  call<Settings>('/settings/approval-mode', { method: 'PUT', body: { mode } }, options);

/** Turn workspace cleanup on for a number of days, or off without one. */
export const setCleanup = (workspaceDays: number | undefined, options: Options = {}) =>
  call<Settings>(
    '/settings/cleanup',
    { method: 'PUT', body: workspaceDays === undefined ? {} : { workspaceDays } },
    options,
  );

/** Browse immediate non-sensitive subdirectories on the host for the Settings folder picker. */
export const browseDirectories = (path?: string, options: Options = {}) => {
  const qs = path === undefined ? '' : `?path=${encodeURIComponent(path)}`;
  return call<DirectoryBrowseResult>(`/settings/fs/browse${qs}`, { method: 'GET' }, options);
};

/** Add a named local workspace mount in Settings. */
export const addLocalMount = (mount: NewLocalMount, options: Options = {}) =>
  call<Settings>('/settings/mounts', { method: 'POST', body: mount }, options);

/** Update a named local workspace mount's alias and/or access mode in Settings. */
export const updateLocalMount = (alias: string, change: UpdateLocalMount, options: Options = {}) =>
  call<Settings>(
    `/settings/mounts/${encodeURIComponent(alias)}`,
    { method: 'PUT', body: change },
    options,
  );

/** Remove a named local workspace mount by alias. */
export const removeLocalMount = (alias: string, options: Options = {}) =>
  call<Settings>(`/settings/mounts/${encodeURIComponent(alias)}`, { method: 'DELETE' }, options);

/** Add a project: a named set of repositories, configured only in Settings. */
export const addProject = (project: ProjectChange, options: Options = {}) =>
  call<Settings>('/settings/projects', { method: 'POST', body: project }, options);

/** Replace a project's name and repositories. */
export const setProject = (id: string, project: ProjectChange, options: Options = {}) =>
  call<Settings>(
    `/settings/projects/${encodeURIComponent(id)}`,
    { method: 'PUT', body: project },
    options,
  );

/** Remove a project; tasks already started keep their repositories. */
export const removeProject = (id: string, options: Options = {}) =>
  call<Settings>(`/settings/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }, options);

/** The worker tasks use when they name none. */
export const setWorker = (runtime: string, options: Options = {}) =>
  call<Settings>('/settings/worker', { method: 'PUT', body: { runtime } }, options);

/** Probe available models and thinking levels for one worker runtime. */
export const workerModels = (runtime: string, refresh = false, options: Options = {}) =>
  call<WorkerModelCatalog>(
    `/settings/workers/${encodeURIComponent(runtime)}/models${refresh ? '?refresh=1' : ''}`,
    { method: 'GET' },
    options,
  );

/** Set or clear one worker runtime's default model and thinking level override. */
export const setWorkerConfig = (
  runtime: string,
  change: WorkerConfigChange,
  options: Options = {},
) =>
  call<Settings>(
    `/settings/workers/${encodeURIComponent(runtime)}`,
    { method: 'PUT', body: change },
    options,
  );

/** Update one external worker CLI using its official update command. */
export const updateWorker = (runtime: string, options: Options = {}) =>
  call<WorkerUpdateResult>(
    `/settings/workers/${encodeURIComponent(runtime)}/update`,
    { method: 'POST' },
    options,
  );

/** Turn a plugin on or off; off also clears its Needs you items and takes back its grants. */
export const setPlugin = (id: string, on: boolean, options: Options = {}) =>
  call<Settings>(
    `/settings/plugins/${encodeURIComponent(id)}`,
    { method: 'PUT', body: { on } },
    options,
  );

/** Fill in a plugin's fields. An empty secret keeps the kept one. */
export const setPluginConfig = (
  id: string,
  values: Record<string, string>,
  options: Options = {},
) =>
  call<Settings>(
    `/settings/plugins/${encodeURIComponent(id)}/config`,
    { method: 'PUT', body: { values } },
    options,
  );

/** Open a one-time code that binds whoever sends it, such as on Feishu. */
export const openPluginBinding = (id: string, options: Options = {}) =>
  call<Settings>(
    `/settings/plugins/${encodeURIComponent(id)}/binding`,
    { method: 'POST' },
    options,
  );

/** Unbind whoever is bound to a plugin. */
export const removePluginBinding = (id: string, options: Options = {}) =>
  call<Settings>(
    `/settings/plugins/${encodeURIComponent(id)}/binding`,
    { method: 'DELETE' },
    options,
  );

/** Start a plugin's one-step setup; the link to scan arrives with a later settings change. */
export const startPluginSetup = (id: string, options: Options = {}) =>
  call<Settings>(`/settings/plugins/${encodeURIComponent(id)}/setup`, { method: 'POST' }, options);

/** Stop a setup under way, or clear why the last one failed. */
export const cancelPluginSetup = (id: string, options: Options = {}) =>
  call<Settings>(
    `/settings/plugins/${encodeURIComponent(id)}/setup`,
    { method: 'DELETE' },
    options,
  );

/** Add a user-supplied remote HTTP or local stdio MCP server. Always treated as non-official. */
export const addCustomMcpPlugin = (input: NewCustomMcpPlugin, options: Options = {}) =>
  call<Settings>('/settings/plugins/custom', { method: 'POST', body: input }, options);

/** Remove a custom plugin added by the user, along with its credentials and grants. */
export const removePlugin = (id: string, options: Options = {}) =>
  call<Settings>(`/settings/plugins/${encodeURIComponent(id)}`, { method: 'DELETE' }, options);

/** Take back a grant; what it covered asks again. */
export const revokeGrant = (id: number, options: Options = {}) =>
  call<Settings>(`/settings/grants/${id}`, { method: 'DELETE' }, options);

/** Remove an "ask me next time" rule created from the audit record. */
export const revokeAskRule = (id: number, options: Options = {}) =>
  call<Settings>(`/settings/ask-rules/${id}`, { method: 'DELETE' }, options);

export interface AuditQuery {
  before?: number;
  limit?: number;
  filter?: AuditFilter;
  q?: string;
  range?: 'all' | 'today';
  since?: string;
  taskId?: string;
  groupBy?: 'none' | 'task';
}

/** The audit trail, newest first; pass `nextBefore` from the last page for older entries. */
export const auditPage = (query?: number | AuditQuery, options: Options = {}) => {
  const q: AuditQuery = typeof query === 'number' ? { before: query } : (query ?? {});
  const params = new URLSearchParams();
  if (q.groupBy && q.groupBy !== 'none') params.set('groupBy', q.groupBy);
  if (q.before !== undefined) params.set('before', String(q.before));
  if (q.limit !== undefined) params.set('limit', String(q.limit));
  if (q.filter && q.filter !== 'all') params.set('filter', q.filter);
  if (q.q?.trim()) params.set('q', q.q.trim());
  if (q.range === 'today') params.set('range', 'today');
  if (q.since) params.set('since', q.since);
  if (q.taskId) params.set('taskId', q.taskId);
  const qs = params.toString();
  return call<AuditPage>(qs ? `/audit?${qs}` : '/audit', { method: 'GET' }, options);
};

/** Undo an auto-allowed reversible audit entry through the approval gate. */
export const undoAuditEntry = (id: number, options: Options = {}) =>
  call<AuditUndoResult>(`/audit/${id}/undo`, { method: 'POST' }, options);

/** Change the rule that auto-allowed an audit entry so similar actions ask next time. */
export const askNextTimeAuditEntry = (id: number, options: Options = {}) =>
  call<AuditAskNextTimeResult>(`/audit/${id}/ask-next-time`, { method: 'POST' }, options);

export interface UsageQuery {
  range?: UsageRange;
  /** Client `new Date().getTimezoneOffset()`; defaults to the current environment offset. */
  tzOffsetMinutes?: number;
}

/** Aggregated local token usage summary for Settings -> Usage (`GET /usage`). */
export const usageSummary = (query: UsageQuery = {}, options: Options = {}) => {
  const params = new URLSearchParams();
  if (query.range) params.set('range', query.range);
  const tz = query.tzOffsetMinutes ?? new Date().getTimezoneOffset();
  if (Number.isFinite(tz)) params.set('tzOffsetMinutes', String(Math.round(tz)));
  const qs = params.toString();
  return call<UsageSummary>(qs ? `/usage?${qs}` : '/usage', { method: 'GET' }, options);
};

/** Upload an image or safe file (CSV/JSON/MD/code/logs/PDF) to attach to a conversation message. */
export async function uploadAttachment(
  content: Blob | ArrayBuffer | Uint8Array,
  mimeType: string,
  options: CallOptions & { filename?: string } = {},
): Promise<Result<ChatAttachment>> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  try {
    const body =
      content instanceof Uint8Array
        ? new Uint8Array(
            content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength),
          )
        : content;
    const response = await fetchFn(`${options.base ?? '/api'}/assistant/attachments`, {
      method: 'POST',
      ...(options.token === undefined ? { credentials: 'same-origin' as const } : {}),
      headers: {
        ...authHeaders(options.token),
        'content-type': mimeType || 'application/octet-stream',
        ...(options.filename ? { 'x-filename': encodeURIComponent(options.filename) } : {}),
      },
      body: body as NonNullable<NonNullable<Parameters<typeof globalThis.fetch>[1]>['body']>,
    });
    const parsed = (await response.json().catch(() => undefined)) as unknown;
    if (response.ok) return { ok: true, value: parsed as ChatAttachment };
    const message = (parsed as { message?: string } | undefined)?.message;
    return { ok: false, status: response.status, ...(message ? { message } : {}) };
  } catch {
    return { ok: false, status: 0 };
  }
}

/** URL to load an uploaded conversation attachment. */
export const attachmentUrl = (id: string, base = '/api'): string =>
  `${base}/assistant/attachments/${encodeURIComponent(id)}`;

/** Say something to the assistant. Resolves with the message as kept. */
/** `about`: the card or Needs you item the message asks about. */
export const sendMessage = (
  text: string,
  options: CallOptions & {
    about?: NewChatMessage['about'];
    attachmentIds?: string[];
    refs?: NewChatMessage['refs'];
  } = {},
) => {
  const body: NewChatMessage = {
    text,
    ...(options.about ? { about: options.about } : {}),
    ...(options.attachmentIds && options.attachmentIds.length > 0
      ? { attachmentIds: options.attachmentIds }
      : {}),
    ...(options.refs ? { refs: options.refs } : {}),
  };
  return call<ChatMessage>('/assistant/messages', { method: 'POST', body }, options);
};

/** Stop the reply in progress. */
export const stopReply = (options: CallOptions = {}) =>
  call<AssistantState>('/assistant/stop', { method: 'POST' }, options);

/** Paired devices, the pairing in progress and the remote connection. */
export const devicesSetup = (options: Options = {}) =>
  call<DevicesSetup>('/devices', { method: 'GET' }, options);

/** Long-term memory nodes, recent Dreaming runs, and automatic consolidation toggle. */
export const memoryView = (options: Options = {}) =>
  call<MemoryView>('/memory', { method: 'GET' }, options);

/** Manually create or replace an active explicit memory node. */
export const createMemory = (input: MemoryCreate, options: Options = {}) =>
  call<MemoryNode>('/memory', { method: 'POST', body: input }, options);

/** Edit a memory node inline, promote a candidate to active, or archive it. */
export const updateMemory = (id: string, change: MemoryChange, options: Options = {}) =>
  call<MemoryNode>(`/memory/${encodeURIComponent(id)}`, { method: 'PATCH', body: change }, options);

/** Permanently delete a memory node. */
export const deleteMemory = (id: string, options: Options = {}) =>
  call<void>(`/memory/${encodeURIComponent(id)}`, { method: 'DELETE' }, options);

/** Trigger one Dreaming consolidation round immediately. */
export const runMemoryDream = (options: Options = {}) =>
  call<DreamRun>('/memory/dream', { method: 'POST' }, options);

/** Turn automatic background Dreaming on or off. */
export const setMemoryDreamConfig = (enabled: boolean, options: Options = {}) =>
  call<MemoryView>('/memory/dream/config', { method: 'PUT', body: { enabled } }, options);

/** Active, candidate, waiting, dormant, and recent settled prospective open loops. */
export const proactivityLoops = (options: Options = {}) =>
  call<OpenLoopView[]>('/proactivity/loops', { method: 'GET' }, options);

/** Confirm an inferred prospective open loop into an explicit active loop. */
export const confirmProactivityLoop = (id: string, options: Options = {}) =>
  call<OpenLoopView>(
    `/proactivity/loops/${encodeURIComponent(id)}/confirm`,
    { method: 'POST' },
    options,
  );

/** Update an open loop's autonomy ceiling, stop condition, or expiration. */
export const updateProactivityLoop = (id: string, patch: OpenLoopPatch, options: Options = {}) =>
  call<OpenLoopView>(
    `/proactivity/loops/${encodeURIComponent(id)}`,
    { method: 'PATCH', body: patch },
    options,
  );

/** Archive and stop tracking an open loop. */
export const archiveProactivityLoop = (id: string, options: Options = {}) =>
  call<void>(`/proactivity/loops/${encodeURIComponent(id)}`, { method: 'DELETE' }, options);

/** Unexpired read-only warm context capsules staged while idle. */
export const proactivityWarmContext = (options: Options = {}) =>
  call<WarmContextItem[]>('/proactivity/warm-context', { method: 'GET' }, options);

/** Clear one warm context capsule immediately. */
export const removeProactivityWarmContext = (id: string, options: Options = {}) =>
  call<void>(`/proactivity/warm-context/${encodeURIComponent(id)}`, { method: 'DELETE' }, options);

/** Active Typed Proactive Spec and version history. */
export const proactivitySpec = (options: Options = {}) =>
  call<ProactiveSpecOverview>('/proactivity/spec', { method: 'GET' }, options);

/** Roll back active Typed Proactive Spec to a specific version or the previous version. */
export const rollbackProactivitySpec = (version?: number, options: Options = {}) =>
  call<ProactiveSpecVersionView>(
    '/proactivity/spec/rollback',
    { method: 'POST', body: version !== undefined ? { version } : {} },
    options,
  );

/** Recent offline counterfactual evolution runs. */
export const proactivityEvolutionRuns = (options: Options = {}) =>
  call<ProactiveEvolutionRunView[]>('/proactivity/evolution', { method: 'GET' }, options);

/** Trigger one offline counterfactual replay and spec evaluation pass immediately. */
export const runProactivityEvolution = (options: Options = {}) =>
  call<ProactiveEvolutionRunView>('/proactivity/evolution/run', { method: 'POST' }, options);

/** 7-day proactivity telemetry summary. */
export const proactivityStats = (options: Options = {}) =>
  call<ProactivityStats>('/proactivity/stats', { method: 'GET' }, options);

/** All Quokka-managed and discovered read-only external skills. */
export const skillsList = (options: Options = {}) =>
  call<SkillSummary[]>('/skills', { method: 'GET' }, options);

/** One skill's metadata and SKILL.md body. */
export const skillDetail = (id: string, options: Options = {}) =>
  call<SkillDetail>(`/skills/${encodeURIComponent(id)}`, { method: 'GET' }, options);

/** Install or replace a managed skill directly as the user. */
export const installSkill = (input: NewSkill, options: Options = {}) =>
  call<SkillDetail>('/skills', { method: 'POST', body: input }, options);

/** Turn any managed or discovered external skill on or off. */
export const setSkillEnabled = (id: string, enabled: boolean, options: Options = {}) =>
  call<SkillSummary>(
    `/skills/${encodeURIComponent(id)}`,
    { method: 'PATCH', body: { enabled } },
    options,
  );

/** Remove a managed skill. */
export const removeSkill = (id: string, options: Options = {}) =>
  call<void>(`/skills/${encodeURIComponent(id)}`, { method: 'DELETE' }, options);

/** Open a pairing for five minutes; the link it returns is the only copy of its secret. */
export const openPairing = (via?: ConnectorName, options: Options = {}) =>
  call<OpenedPairing>(
    '/devices/pairing',
    { method: 'POST', ...(via ? { body: { via } } : {}) },
    options,
  );

export const closePairing = (options: Options = {}) =>
  call<DevicesSetup>('/devices/pairing', { method: 'DELETE' }, options);

/** Let the waiting device in, or turn it away. */
export const decidePairing = (allow: boolean, options: Options = {}) =>
  call<DevicesSetup>(`/devices/pairing/${allow ? 'allow' : 'deny'}`, { method: 'POST' }, options);

/** Remove a device: its credential stops working and its connections end. */
export const removeDevice = (id: string, options: Options = {}) =>
  call<DevicesSetup>(`/devices/${encodeURIComponent(id)}`, { method: 'DELETE' }, options);

/** Turn a connection on or off; Cloudflare also takes its hostname and, optionally, a token. */
export const setConnection = (
  name: string,
  on: boolean,
  input: { hostname?: string; token?: string } = {},
  options: Options = {},
) =>
  call<DevicesSetup>(
    `/devices/connections/${encodeURIComponent(name)}`,
    { method: 'PUT', body: { on, ...input } },
    options,
  );

/** From the new device: open a pairing link. Resolves with the claim to ask with. */
export const redeemPairing = (
  secret: string,
  name: string,
  kind: DeviceKind,
  options: Options = {},
) => call<{ claim: string }>('/pair', { method: 'POST', body: { secret, name, kind } }, options);

/** From the new device: whether it was allowed; once it was, its credential (a cookie for a browser). */
export const claimPairing = (claim: string, options: Options = {}) =>
  call<PairResult>('/pair/claim', { method: 'POST', body: { claim } }, options);

/** The waiting cards after one event: answered, expired and void ones leave. */
export function applyApproval(
  approvals: Record<string, Approval>,
  event: Event,
): Record<string, Approval> {
  if (event.data.type !== 'approval.updated') return approvals;
  const { approval } = event.data;
  const { [approval.id]: _, ...rest } = approvals;
  return approval.state === 'waiting' ? { ...rest, [approval.id]: approval } : rest;
}

const SETTLED_MAX = 20;

/** The settled cards after one event: a card seen waiting joins once it is no longer waiting. */
export function applySettled(
  settled: Record<string, Approval>,
  approvals: Record<string, Approval>,
  event: Event,
): Record<string, Approval> {
  if (event.data.type !== 'approval.updated') return settled;
  const { approval } = event.data;
  if (approval.state === 'waiting') return settled;
  if (!approvals[approval.id] && !settled[approval.id]) return settled;
  const { [approval.id]: _, ...rest } = settled;
  return Object.fromEntries(
    [...Object.entries(rest), [approval.id, approval] as const].slice(-SETTLED_MAX),
  );
}

export type DecideResult =
  { ok: true; approval: Approval } | { ok: false; status: number; message?: string };

/** Answer a card. The change also arrives as an event, so callers need not apply it themselves. */
/** `content`: on an editable card answered once, the text as the person changed it. */
/** `feedback`: on a task proposal card answered with `revise`, the user's requested changes. */
/** `repositories`: on a task proposal card of several repositories, the ones the person kept. */
export async function decideApproval(
  id: string,
  answer: ApprovalAnswer,
  options: CallOptions & {
    content?: string;
    feedback?: string;
    repositories?: TaskRepositoryChoice[];
  } = {},
): Promise<DecideResult> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  try {
    const decision: ApprovalDecision = {
      answer,
      ...(options.content === undefined ? {} : { content: options.content }),
      ...(options.feedback === undefined ? {} : { feedback: options.feedback }),
      ...(options.repositories === undefined ? {} : { repositories: options.repositories }),
    };
    const response = await fetchFn(
      `${options.base ?? '/api'}/approvals/${encodeURIComponent(id)}/decision`,
      {
        method: 'POST',
        ...(options.token === undefined ? { credentials: 'same-origin' as const } : {}),
        headers: { ...authHeaders(options.token), 'content-type': 'application/json' },
        body: JSON.stringify(decision),
      },
    );
    const body = (await response.json().catch(() => undefined)) as
      Approval | { message?: string } | undefined;
    if (response.ok) return { ok: true, approval: body as Approval };
    const message = (body as { message?: string } | undefined)?.message;
    return { ok: false, status: response.status, ...(message ? { message } : {}) };
  } catch {
    return { ok: false, status: 0 };
  }
}

/** Start following Needs you with lifecycle controls (pause/resume/reconnect for mobile). */
export function createWatcher(options: WatchOptions): WatcherHandle {
  const base = options.base ?? '/api';
  const fetchList =
    options.fetch ?? (globalThis.fetch as unknown as NonNullable<WatchOptions['fetch']>);
  const Source =
    options.EventSource ??
    ((globalThis as { EventSource?: unknown }).EventSource as NonNullable<
      WatchOptions['EventSource']
    >);
  const retryMs = options.retryMs ?? 3000;
  const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 45_000;
  const init =
    options.token === undefined
      ? { credentials: 'same-origin' as const }
      : { headers: authHeaders(options.token) };
  const initial = options.initialState;
  let state: NeedsYouState = {
    items: initial?.items,
    approvals: initial?.approvals ?? {},
    settled: initial?.settled ?? {},
    tasks: initial?.tasks ?? [],
    assistant: initial?.assistant,
    routines: initial?.routines,
    settings: initial?.settings,
    connection: initial?.items ? 'reconnecting' : 'connecting',
  };
  let source: EventSourceLike | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let silenceTimer: ReturnType<typeof setTimeout> | undefined;
  let lastSeq: number | undefined;
  let generation = 0;
  let stopped = false;
  let paused = false;
  let currentDraft: DraftSnapshot = EMPTY_DRAFT;
  const currentTaskDrafts = new Map<string, Map<string, TaskDraft>>();

  const clearSilenceTimer = () => {
    if (silenceTimer !== undefined) {
      clearTimeout(silenceTimer);
      silenceTimer = undefined;
    }
  };
  const armSilenceTimer = (stream: EventSourceLike) => {
    clearSilenceTimer();
    if (heartbeatTimeoutMs <= 0 || stopped || paused) return;
    silenceTimer = setTimeout(() => {
      if (source !== stream || stopped || paused) return;
      stream.close();
      source = undefined;
      down();
      void sync();
    }, heartbeatTimeoutMs);
  };
  const set = (next: Partial<NeedsYouState>) => {
    state = { ...state, ...next };
    if (!stopped) options.onChange(state);
  };
  const emitDraft = (next: DraftSnapshot) => {
    if (
      next.text === currentDraft.text &&
      next.status === currentDraft.status &&
      next.activity === currentDraft.activity
    ) {
      return;
    }
    currentDraft = next;
    if (!stopped) options.onDraftChange?.(currentDraft);
  };
  const clearLiveDraft = () => {
    emitDraft(EMPTY_DRAFT);
  };
  const clearTaskDrafts = (taskId?: string) => {
    if (taskId) {
      if (!currentTaskDrafts.has(taskId)) return;
      currentTaskDrafts.delete(taskId);
      if (!stopped) options.onTaskDraftReset?.(taskId);
      return;
    }
    if (currentTaskDrafts.size === 0) return;
    currentTaskDrafts.clear();
    if (!stopped) options.onTaskDraftReset?.();
  };
  const down = () => set({ connection: 'reconnecting' });
  const later = () => {
    down();
    if (!stopped && !paused) retry = setTimeout(() => void sync(), retryMs);
  };

  function openStream(seq: number): void {
    if (stopped || paused) return;
    generation++;
    clearTimeout(retry);
    retry = undefined;
    clearSilenceTimer();
    source?.close();
    source = undefined;
    const streamUrl = options.draftDelta
      ? `${base}/events?after=${seq}&draft=delta`
      : `${base}/events?after=${seq}`;
    const stream =
      options.token === undefined
        ? new Source(streamUrl)
        : new Source(streamUrl, { headers: authHeaders(options.token) });
    source = stream;
    armSilenceTimer(stream);
    stream.onopen = () => {
      if (source === stream && !stopped && !paused) {
        armSilenceTimer(stream);
        set({ connection: 'live' });
      }
    };
    stream.onmessage = (message) => {
      if (source !== stream || stopped || paused) return;
      armSilenceTimer(stream);
      const event = JSON.parse(message.data) as Event;
      if (typeof event.seq === 'number' && (lastSeq === undefined || event.seq > lastSeq)) {
        lastSeq = event.seq;
      }
      if (
        (event.data.type === 'assistant.message' && event.data.message.role === 'assistant') ||
        (event.data.type === 'assistant.replying' && !event.data.replying)
      ) {
        clearLiveDraft();
      }
      if (event.data.type === 'task.updated') {
        const st = event.data.task.status;
        if (st === 'done' || st === 'failed' || st === 'stopped') {
          clearTaskDrafts(event.data.task.id);
        }
      }
      const tasks = applyTask(state.tasks, event);
      let { liveSteps } = state;
      if (event.data.type === 'task.step') {
        liveSteps = applyLiveSteps(liveSteps, event);
        liveSteps = pruneLiveSteps(liveSteps, tasks, event.data.step.taskId);
      } else if (event.data.type === 'task.updated') {
        liveSteps = pruneLiveSteps(liveSteps, tasks, event.data.task.id);
      }
      set({
        items: applyEvent(state.items ?? [], event),
        approvals: applyApproval(state.approvals, event),
        settled: applySettled(state.settled, state.approvals, event),
        tasks,
        ...(liveSteps === state.liveSteps ? {} : { liveSteps }),
        assistant: applyChat(state.assistant, event),
        routines: applyRoutine(state.routines, event),
        connection: 'live',
      });
      if (event.data.type === 'settings.changed') void refreshSettings();
    };
    stream.addEventListener?.('draft', (message) => {
      if (source !== stream || stopped || paused) return;
      armSilenceTimer(stream);
      const payload = JSON.parse(message.data) as ChatDraft;
      const nextDraft = applyDraftUpdate(currentDraft.text, payload);
      emitDraft(nextDraft);
      if (!options.separateDraft && state.assistant) {
        const { draftStatus: _, draftActivity: __, ...rest } = state.assistant;
        set({
          assistant: {
            ...rest,
            draft: nextDraft.text,
            ...(nextDraft.status ? { draftStatus: nextDraft.status } : {}),
            ...(nextDraft.activity && nextDraft.activity.length > 0
              ? { draftActivity: nextDraft.activity }
              : {}),
          },
        });
      }
    });
    stream.addEventListener?.('task.draft', (message) => {
      if (source !== stream || stopped || paused) return;
      armSilenceTimer(stream);
      const payload = JSON.parse(message.data) as TaskDraft;
      if (payload.done) {
        const perTask = currentTaskDrafts.get(payload.taskId);
        perTask?.delete(payload.itemId);
        if (perTask && perTask.size === 0) currentTaskDrafts.delete(payload.taskId);
        options.onTaskDraftChange?.({
          taskId: payload.taskId,
          turn: payload.turn,
          itemId: payload.itemId,
          kind: payload.kind,
          text: '',
          done: true,
        });
        return;
      }
      let perTask = currentTaskDrafts.get(payload.taskId);
      if (!perTask) {
        perTask = new Map();
        currentTaskDrafts.set(payload.taskId, perTask);
      }
      const decoded = applyTaskDraftUpdate(perTask.get(payload.itemId), payload);
      perTask.set(payload.itemId, decoded);
      options.onTaskDraftChange?.(decoded);
    });
    stream.addEventListener?.('ping', () => {
      if (source !== stream || stopped || paused) return;
      armSilenceTimer(stream);
      if (state.connection !== 'live') set({ connection: 'live' });
    });
    stream.addEventListener?.('reset', () => {
      if (source === stream && !stopped && !paused) void sync();
    });
    stream.onerror = () => {
      if (source !== stream || stopped || paused) return;
      // The browser reconnects by itself, resuming from the last event id, unless the daemon
      // refused the stream; then the list is read again, which also notices a sign-out.
      if (stream.readyState === CLOSED) {
        clearSilenceTimer();
        stream.close();
        if (source === stream) later();
      } else down();
    };
  }

  async function sync(): Promise<void> {
    if (stopped || paused) return;
    const gen = ++generation;
    clearTimeout(retry);
    retry = undefined;
    clearSilenceTimer();
    source?.close();
    source = undefined;
    let response: Awaited<ReturnType<NonNullable<WatchOptions['fetch']>>>;
    let items: NeedsYouItem[];
    let approvals: Approval[];
    let tasks: Task[];
    let conversation: AssistantState;
    let routines: Routine[];
    let settings: Settings;
    try {
      // The list first: the rest are read in parallel right after it, so they are at least as new
      // as its seq, and events replayed after that seq bring everything up to date.
      response = await fetchList(`${base}/needs-you`, init);
      if (stopped || paused || gen !== generation) return;
      if (response.status === 401) return set({ connection: 'signedOut' });
      if (!response.ok) return later();
      items = (await response.json()) as NeedsYouItem[];
      if (stopped || paused || gen !== generation) return;
      const [cards, listed, chat, listedRoutines, read] = await Promise.all([
        fetchList(`${base}/approvals`, init),
        fetchList(`${base}/tasks`, init),
        fetchList(`${base}/assistant`, init),
        fetchList(`${base}/routines`, init),
        fetchList(`${base}/settings`, init),
      ]);
      if (stopped || paused || gen !== generation) return;
      const rest = [cards, listed, chat, listedRoutines, read];
      if (rest.some((r) => r.status === 401)) return set({ connection: 'signedOut' });
      if (rest.some((r) => !r.ok)) return later();
      [approvals, tasks, conversation, routines, settings] = (await Promise.all(
        rest.map((r) => r.json()),
      )) as [Approval[], Task[], AssistantState, Routine[], Settings];
    } catch {
      if (stopped || paused || gen !== generation) return;
      return later();
    }
    if (stopped || paused || gen !== generation) return;
    const parsedSeq = Number(response.headers.get('Event-Seq') ?? '0');
    const seq = Number.isFinite(parsedSeq) ? parsedSeq : 0;
    lastSeq = seq;
    clearLiveDraft();
    clearTaskDrafts();
    set({
      items,
      tasks,
      // Steps missed while away are not replayed, so what was heard before may be out of date.
      ...(state.liveSteps ? { liveSteps: undefined } : {}),
      approvals: Object.fromEntries(approvals.map((a) => [a.id, a])),
      assistant: {
        ...conversation,
        messages: dedupeMessages(conversation.messages),
        draft: '',
      },
      routines,
      settings,
    });
    openStream(seq);
  }

  /** Settings changed: read them again, and the assistant's runtime, which follows them. */
  async function refreshSettings(): Promise<void> {
    try {
      const [read, chat] = await Promise.all([
        fetchList(`${base}/settings`, init),
        fetchList(`${base}/assistant`, init),
      ]);
      if (!read.ok || !chat.ok || stopped || paused) return;
      const settings = (await read.json()) as Settings;
      const { runtime, vision } = (await chat.json()) as AssistantState;
      const {
        runtime: _,
        vision: __,
        ...rest
      } = state.assistant ?? {
        messages: [],
        replying: false,
        draft: '',
      };
      set({
        settings,
        assistant: {
          ...rest,
          ...(runtime === undefined ? {} : { runtime }),
          ...(vision === undefined ? {} : { vision }),
        },
      });
    } catch {
      // The next reconnect reads them again.
    }
  }

  options.onChange(state);
  void sync();
  return {
    stop() {
      stopped = true;
      generation++;
      clearTimeout(retry);
      retry = undefined;
      clearSilenceTimer();
      source?.close();
      source = undefined;
    },
    pause() {
      if (stopped || paused) return;
      paused = true;
      generation++;
      clearTimeout(retry);
      retry = undefined;
      clearSilenceTimer();
      source?.close();
      source = undefined;
      if (state.connection !== 'signedOut') down();
    },
    resume() {
      if (stopped || !paused) return;
      paused = false;
      if (state.connection === 'signedOut') return;
      if (lastSeq !== undefined) openStream(lastSeq);
      else void sync();
    },
    reconnect() {
      if (stopped || paused || state.connection === 'signedOut') return;
      void sync();
    },
  };
}

/** Start following Needs you. Returns the function that stops. */
export function watchNeedsYou(options: WatchOptions): () => void {
  const handle = createWatcher(options);
  return () => handle.stop();
}

/** Bind base URL, device token and fetch once, so mobile screens never omit auth options. */
export function createQuokkaClient(defaults: CallOptions = {}) {
  const opts = <T extends CallOptions>(override?: T): T => ({ ...defaults, ...override }) as T;
  return {
    base: defaults.base ?? '/api',
    actOnItem: (id: string, o?: CallOptions) => actOnItem(id, opts(o)),
    dismissItem: (id: string, o?: CallOptions) => dismissItem(id, opts(o)),
    markItemDone: (id: string, o?: CallOptions) => markItemDone(id, opts(o)),
    batchNeedsYou: (action: NeedsYouBatchAction, ids: string[], o?: CallOptions) =>
      batchNeedsYou(action, ids, opts(o)),
    restoreNeedsYouItems: (ids: string[], o?: CallOptions) => restoreNeedsYouItems(ids, opts(o)),
    createTask: (input: NewTask, o?: CallOptions) => createTask(input, opts(o)),
    stopTask: (id: string, o?: CallOptions) => stopTask(id, opts(o)),
    resumeTask: (id: string, o?: CallOptions) => resumeTask(id, opts(o)),
    instructTask: (
      id: string,
      text?: string,
      o?: CallOptions & {
        mode?: 'queue' | 'interrupt';
        freshSession?: boolean;
        attachmentIds?: string[];
        model?: string;
        thinking?: string;
        handover?: boolean;
        runtime?: string;
      },
    ) => instructTask(id, text, opts(o)),
    promoteQueuedInstruction: (id: string, queueId: string, o?: CallOptions) =>
      promoteQueuedInstruction(id, queueId, opts(o)),
    cancelQueuedInstruction: (id: string, queueId: string, o?: CallOptions) =>
      cancelQueuedInstruction(id, queueId, opts(o)),
    taskSteps: (id: string, o?: CallOptions & { limit?: number; prose?: boolean }) =>
      taskSteps(id, opts(o)),
    taskTurns: (id: string, o?: CallOptions) => taskTurns(id, opts(o)),
    taskDiff: (id: string, o?: CallOptions) => taskDiff(id, opts(o)),
    taskFiles: (id: string, o?: CallOptions) => taskFiles(id, opts(o)),
    taskFile: (id: string, path: string, o?: CallOptions) => taskFile(id, path, opts(o)),
    pushTask: (id: string, o?: CallOptions) => pushTask(id, opts(o)),
    createTaskPr: (id: string, request?: TaskPrRequest, o?: CallOptions) =>
      createTaskPr(id, request, opts(o)),
    cleanTaskWorkspace: (id: string, o?: CallOptions) => cleanTaskWorkspace(id, opts(o)),
    advanceTaskNext: (id: string, request: TaskNextRequest, o?: CallOptions) =>
      advanceTaskNext(id, request, opts(o)),
    decideApproval: (
      id: string,
      answer: ApprovalAnswer,
      o?: CallOptions & {
        content?: string;
        feedback?: string;
        repositories?: TaskRepositoryChoice[];
      },
    ) => decideApproval(id, answer, opts(o)),
    uploadAttachment: (
      content: Blob | ArrayBuffer | Uint8Array,
      mimeType: string,
      o?: CallOptions & { filename?: string },
    ) => {
      const { filename, ...callOpts } = o ?? {};
      return uploadAttachment(content, mimeType, {
        ...opts(callOpts),
        ...(filename ? { filename } : {}),
      });
    },
    attachmentUrl: (id: string) => attachmentUrl(id, defaults.base),
    taskFileDownloadUrl: (id: string, path: string) => taskFileDownloadUrl(id, path, defaults.base),
    taskArchiveUrl: (id: string) => taskArchiveUrl(id, defaults.base),
    taskImageUrl: (id: string, path: string) => taskImageUrl(id, path, defaults.base),
    sendMessage: (
      text: string,
      o?: CallOptions & {
        about?: NewChatMessage['about'];
        attachmentIds?: string[];
        refs?: NewChatMessage['refs'];
      },
    ) => sendMessage(text, opts(o)),
    stopReply: (o?: CallOptions) => stopReply(opts(o)),
    updateRoutine: (id: string, change: RoutineChange, o?: CallOptions) =>
      updateRoutine(id, change, opts(o)),
    deleteRoutine: (id: string, o?: CallOptions) => deleteRoutine(id, opts(o)),
    runRoutine: (id: string, o?: CallOptions) => runRoutine(id, opts(o)),
    routineRuns: (id: string, query?: RoutineRunsQuery, o?: CallOptions) =>
      routineRuns(id, query, opts(o)),
    routineRun: (id: string, runId: string, o?: CallOptions) => routineRun(id, runId, opts(o)),
    markRoutineRunRead: (id: string, runId: string, o?: CallOptions) =>
      markRoutineRunRead(id, runId, opts(o)),
    setAssistant: (change: AssistantChange, o?: CallOptions) => setAssistant(change, opts(o)),
    setFastModel: (change: FastModelChange, o?: CallOptions) => setFastModel(change, opts(o)),
    forgetModel: (
      provider: string,
      model: string,
      auth: 'key' | 'subscription' | 'gateway' = 'key',
      o?: CallOptions,
    ) => forgetModel(provider, model, auth, opts(o)),
    startSignIn: (provider: string, o?: CallOptions) => startSignIn(provider, opts(o)),
    replySignIn: (answer: string, o?: CallOptions) => replySignIn(answer, opts(o)),
    cancelSignIn: (o?: CallOptions) => cancelSignIn(opts(o)),
    modelChoices: (
      provider: string,
      auth: 'key' | 'subscription' | 'gateway' = 'key',
      o?: CallOptions & { baseUrl?: string; key?: string },
    ) => {
      const { baseUrl, key, ...callOpts } = o ?? {};
      return modelChoices(provider, auth, {
        ...opts(callOpts),
        ...(baseUrl ? { baseUrl } : {}),
        ...(key ? { key } : {}),
      });
    },
    setApprovalMode: (mode: ApprovalMode, o?: CallOptions) => setApprovalMode(mode, opts(o)),
    setCleanup: (workspaceDays: number | undefined, o?: CallOptions) =>
      setCleanup(workspaceDays, opts(o)),
    browseDirectories: (path?: string, o?: CallOptions) => browseDirectories(path, opts(o)),
    addLocalMount: (mount: NewLocalMount, o?: CallOptions) => addLocalMount(mount, opts(o)),
    updateLocalMount: (alias: string, change: UpdateLocalMount, o?: CallOptions) =>
      updateLocalMount(alias, change, opts(o)),
    removeLocalMount: (alias: string, o?: CallOptions) => removeLocalMount(alias, opts(o)),
    addProject: (project: ProjectChange, o?: CallOptions) => addProject(project, opts(o)),
    setProject: (id: string, project: ProjectChange, o?: CallOptions) =>
      setProject(id, project, opts(o)),
    removeProject: (id: string, o?: CallOptions) => removeProject(id, opts(o)),
    setWorker: (runtime: string, o?: CallOptions) => setWorker(runtime, opts(o)),
    workerModels: (runtime: string, refresh = false, o?: CallOptions) =>
      workerModels(runtime, refresh, opts(o)),
    setWorkerConfig: (runtime: string, change: WorkerConfigChange, o?: CallOptions) =>
      setWorkerConfig(runtime, change, opts(o)),
    updateWorker: (runtime: string, o?: CallOptions) => updateWorker(runtime, opts(o)),
    setPlugin: (id: string, on: boolean, o?: CallOptions) => setPlugin(id, on, opts(o)),
    setPluginConfig: (id: string, values: Record<string, string>, o?: CallOptions) =>
      setPluginConfig(id, values, opts(o)),
    openPluginBinding: (id: string, o?: CallOptions) => openPluginBinding(id, opts(o)),
    removePluginBinding: (id: string, o?: CallOptions) => removePluginBinding(id, opts(o)),
    startPluginSetup: (id: string, o?: CallOptions) => startPluginSetup(id, opts(o)),
    cancelPluginSetup: (id: string, o?: CallOptions) => cancelPluginSetup(id, opts(o)),
    addCustomMcpPlugin: (input: NewCustomMcpPlugin, o?: CallOptions) =>
      addCustomMcpPlugin(input, opts(o)),
    removePlugin: (id: string, o?: CallOptions) => removePlugin(id, opts(o)),
    revokeGrant: (id: number, o?: CallOptions) => revokeGrant(id, opts(o)),
    revokeAskRule: (id: number, o?: CallOptions) => revokeAskRule(id, opts(o)),
    auditPage: (query?: number | AuditQuery, o?: CallOptions) => auditPage(query, opts(o)),
    undoAuditEntry: (id: number, o?: CallOptions) => undoAuditEntry(id, opts(o)),
    askNextTimeAuditEntry: (id: number, o?: CallOptions) => askNextTimeAuditEntry(id, opts(o)),
    usageSummary: (query?: UsageQuery, o?: CallOptions) => usageSummary(query, opts(o)),
    memoryView: (o?: CallOptions) => memoryView(opts(o)),
    createMemory: (input: MemoryCreate, o?: CallOptions) => createMemory(input, opts(o)),
    updateMemory: (id: string, change: MemoryChange, o?: CallOptions) =>
      updateMemory(id, change, opts(o)),
    deleteMemory: (id: string, o?: CallOptions) => deleteMemory(id, opts(o)),
    runMemoryDream: (o?: CallOptions) => runMemoryDream(opts(o)),
    setMemoryDreamConfig: (enabled: boolean, o?: CallOptions) =>
      setMemoryDreamConfig(enabled, opts(o)),
    proactivityLoops: (o?: CallOptions) => proactivityLoops(opts(o)),
    confirmProactivityLoop: (id: string, o?: CallOptions) => confirmProactivityLoop(id, opts(o)),
    updateProactivityLoop: (id: string, patch: OpenLoopPatch, o?: CallOptions) =>
      updateProactivityLoop(id, patch, opts(o)),
    archiveProactivityLoop: (id: string, o?: CallOptions) => archiveProactivityLoop(id, opts(o)),
    proactivityWarmContext: (o?: CallOptions) => proactivityWarmContext(opts(o)),
    removeProactivityWarmContext: (id: string, o?: CallOptions) =>
      removeProactivityWarmContext(id, opts(o)),
    proactivitySpec: (o?: CallOptions) => proactivitySpec(opts(o)),
    rollbackProactivitySpec: (version?: number, o?: CallOptions) =>
      rollbackProactivitySpec(version, opts(o)),
    proactivityEvolutionRuns: (o?: CallOptions) => proactivityEvolutionRuns(opts(o)),
    runProactivityEvolution: (o?: CallOptions) => runProactivityEvolution(opts(o)),
    proactivityStats: (o?: CallOptions) => proactivityStats(opts(o)),
    skillsList: (o?: CallOptions) => skillsList(opts(o)),
    skillDetail: (id: string, o?: CallOptions) => skillDetail(id, opts(o)),
    installSkill: (input: NewSkill, o?: CallOptions) => installSkill(input, opts(o)),
    setSkillEnabled: (id: string, enabled: boolean, o?: CallOptions) =>
      setSkillEnabled(id, enabled, opts(o)),
    removeSkill: (id: string, o?: CallOptions) => removeSkill(id, opts(o)),
    devicesSetup: (o?: CallOptions) => devicesSetup(opts(o)),
    openPairing: (via?: ConnectorName, o?: CallOptions) => openPairing(via, opts(o)),
    closePairing: (o?: CallOptions) => closePairing(opts(o)),
    decidePairing: (allow: boolean, o?: CallOptions) => decidePairing(allow, opts(o)),
    removeDevice: (id: string, o?: CallOptions) => removeDevice(id, opts(o)),
    setConnection: (
      name: string,
      on: boolean,
      input: { hostname?: string; token?: string } = {},
      o?: CallOptions,
    ) => setConnection(name, on, input, opts(o)),
    redeemPairing: (secret: string, name: string, kind: DeviceKind, o?: CallOptions) =>
      redeemPairing(secret, name, kind, opts(o)),
    claimPairing: (claim: string, o?: CallOptions) => claimPairing(claim, opts(o)),
    createWatcher: (options: Omit<WatchOptions, 'base' | 'token'> & Partial<WatchOptions>) =>
      createWatcher({
        ...(defaults.base === undefined ? {} : { base: defaults.base }),
        ...(defaults.token === undefined ? {} : { token: defaults.token }),
        ...options,
      }),
  };
}

export type QuokkaClient = ReturnType<typeof createQuokkaClient>;
