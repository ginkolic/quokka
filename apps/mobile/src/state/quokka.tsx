// App-wide Quokka session, live SSE watcher, AppState pause/resume, settled cards and assistant
// prefill state (PRODUCT 6, DESIGN 3, 4, 15).
import {
  answered,
  createDraftStore,
  createQuokkaClient,
  createTaskDraftStore,
  EMPTY_DRAFT,
  EMPTY_TASK_DRAFTS,
  hasChatRefs,
  type Connection,
  type DraftSnapshot,
  type DraftStore,
  type LoadOlderMessagesResult,
  type NeedsYouState,
  type QuokkaClient,
  type TaskDraftSnapshot,
  type TaskDraftStore,
  type WatcherHandle,
} from '@quokka/client-core';
import type { Approval, ChatAbout, ChatRefs } from '@quokka/protocol';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { AppState } from 'react-native';
import { createBackgroundLifecycle, createOfflineBannerGate } from '../lib/lifecycle.ts';
import { MobileEventSource } from '../lib/sse.ts';
import {
  checkAndFetchUpdate,
  configureUpdates,
  reloadToUpdate,
  type UpdateCheckStatus,
} from '../lib/updates.ts';
import { clearSession, loadSession, saveSession, type MobileSession } from './session.ts';
import { clearQueue } from './queue-store.ts';
import { clearSnapshot, loadSnapshot, saveSnapshot } from './snapshot.ts';
import type { DraftImageAttachment } from '../lib/images.ts';

export interface AssistantPrefill {
  text: string;
  about?: ChatAbout;
  images?: DraftImageAttachment[];
  refs?: ChatRefs;
}

const EMPTY_STATE: NeedsYouState = {
  items: undefined,
  approvals: {},
  settled: {},
  tasks: [],
  assistant: undefined,
  routines: undefined,
  settings: undefined,
  connection: 'connecting',
};

interface QuokkaContextValue {
  ready: boolean;
  session: MobileSession | undefined;
  signedOutReason: boolean;
  client: QuokkaClient | undefined;
  state: NeedsYouState;
  draftStore: DraftStore;
  taskDraftStore: TaskDraftStore;
  showOfflineBanner: boolean;
  /** When what is on screen last matched the computer; undefined when never known. */
  lastSyncedAt: () => number | undefined;
  reconnect: () => void;
  /** Fetch and prepend one earlier page of conversation messages before the oldest loaded id. */
  loadOlderMessages: (limit?: number) => Promise<LoadOlderMessagesResult>;
  setSession: (next: MobileSession) => Promise<void>;
  signOut: (fromRevoke?: boolean) => Promise<void>;
  prefill: AssistantPrefill | undefined;
  setAssistantPrefill: (
    text: string,
    about?: ChatAbout,
    images?: DraftImageAttachment[],
    refs?: ChatRefs,
  ) => void;
  consumeAssistantPrefill: () => AssistantPrefill | undefined;
  updateStatus: UpdateCheckStatus | 'checking' | 'downloading' | 'reloading' | 'idle';
  checkForUpdate: () => Promise<UpdateCheckStatus>;
  applyUpdate: () => Promise<void>;
}

const QuokkaContext = createContext<QuokkaContextValue | undefined>(undefined);

export function QuokkaProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [session, setSessionState] = useState<MobileSession | undefined>();
  const [initialSnapshot, setInitialSnapshot] = useState<Partial<NeedsYouState> | undefined>();
  const [signedOutReason, setSignedOutReason] = useState(false);
  const [state, setState] = useState<NeedsYouState>(EMPTY_STATE);
  const [draftStore] = useState(createDraftStore);
  const [taskDraftStore] = useState(createTaskDraftStore);
  const [showOfflineBanner, setShowOfflineBanner] = useState(false);
  const [prefill, setPrefill] = useState<AssistantPrefill | undefined>();
  const [updateStatus, setUpdateStatus] = useState<
    UpdateCheckStatus | 'checking' | 'downloading' | 'reloading' | 'idle'
  >('idle');
  const watcherRef = useRef<WatcherHandle | undefined>(undefined);
  const connectionRef = useRef<Connection>(EMPTY_STATE.connection);
  const lastSyncedRef = useRef<number | undefined>(undefined);
  const foregroundRef = useRef(AppState.currentState !== 'background');
  const prefillRef = useRef<AssistantPrefill | undefined>(undefined);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    let active = true;
    void Promise.all([loadSession(), loadSnapshot()]).then(([loaded, snap]) => {
      if (!active) return;
      setSessionState(loaded);
      lastSyncedRef.current = loaded ? snap?.savedAt : undefined;
      setInitialSnapshot(loaded ? snap?.state : undefined);
      setReady(true);
    });
    return () => {
      active = false;
    };
  }, []);

  const client = useMemo(
    () =>
      session
        ? createQuokkaClient({ base: `${session.origin}/api`, token: session.token })
        : undefined,
    [session],
  );

  const signOut = useCallback(
    async (fromRevoke = false) => {
      clearTimeout(saveTimerRef.current);
      watcherRef.current?.stop();
      watcherRef.current = undefined;
      configureUpdates(undefined);
      await Promise.all([clearSession(), clearSnapshot(), clearQueue()]);
      setSessionState(undefined);
      setInitialSnapshot(undefined);
      lastSyncedRef.current = undefined;
      draftStore.reset();
      taskDraftStore.reset();
      setState(EMPTY_STATE);
      setUpdateStatus('idle');
      setSignedOutReason(fromRevoke);
    },
    [draftStore, taskDraftStore],
  );

  const checkForUpdate = useCallback(async (): Promise<UpdateCheckStatus> => {
    setUpdateStatus('checking');
    const res = await checkAndFetchUpdate(session, () => setUpdateStatus('downloading'));
    setUpdateStatus(res);
    return res;
  }, [session]);

  const applyUpdate = useCallback(async () => {
    setUpdateStatus('reloading');
    try {
      await reloadToUpdate();
    } catch {
      setUpdateStatus('updated');
    }
  }, []);

  // Silently check for OTA updates from the paired daemon once per session.
  useEffect(() => {
    if (!session) return;
    let active = true;
    void checkAndFetchUpdate(session).then((res) => {
      if (active && res === 'updated') setUpdateStatus('updated');
    });
    return () => {
      active = false;
    };
  }, [session]);

  const setSession = useCallback(async (next: MobileSession) => {
    await saveSession(next);
    setSignedOutReason(false);
    setSessionState(next);
  }, []);

  useEffect(() => {
    if (!client) {
      connectionRef.current = EMPTY_STATE.connection;
      draftStore.reset();
      taskDraftStore.reset();
      setState(EMPTY_STATE);
      setShowOfflineBanner(false);
      return;
    }
    foregroundRef.current = AppState.currentState !== 'background';
    const bannerGate = createOfflineBannerGate({ onChange: setShowOfflineBanner });
    const handle = client.createWatcher({
      ...(initialSnapshot ? { initialState: initialSnapshot } : {}),
      EventSource: MobileEventSource,
      draftDelta: true,
      separateDraft: true,
      onDraftChange: (draft) => draftStore.set(draft),
      onTaskDraftChange: (draft) => taskDraftStore.apply(draft),
      onTaskDraftReset: (taskId) => {
        if (taskId) taskDraftStore.clearTask(taskId);
        else taskDraftStore.reset();
      },
      onChange: (next) => {
        // The moment a live connection drops is the last one this screen was known to be right.
        if (connectionRef.current === 'live' || next.connection === 'live') {
          lastSyncedRef.current = Date.now();
        }
        connectionRef.current = next.connection;
        bannerGate.update(next.connection, foregroundRef.current);
        setState(next);
        if (next.connection === 'signedOut') {
          void signOut(true);
          return;
        }
        if (next.connection === 'live' && next.items !== undefined) {
          clearTimeout(saveTimerRef.current);
          saveTimerRef.current = setTimeout(() => {
            void saveSnapshot(next);
          }, 1000);
        }
      },
    });
    watcherRef.current = handle;

    const lifecycle = createBackgroundLifecycle({
      isLive: () => connectionRef.current === 'live',
      onPause: () => handle.pause(),
      onResume: () => handle.resume(),
    });
    if (AppState.currentState === 'background') lifecycle.handleAppState('background');

    const sub = AppState.addEventListener('change', (nextAppState) => {
      foregroundRef.current = nextAppState !== 'background';
      lifecycle.handleAppState(nextAppState);
      bannerGate.update(connectionRef.current, foregroundRef.current);
    });

    return () => {
      clearTimeout(saveTimerRef.current);
      sub.remove();
      lifecycle.dispose();
      bannerGate.dispose();
      setShowOfflineBanner(false);
      handle.stop();
      if (watcherRef.current === handle) watcherRef.current = undefined;
    };
  }, [client, draftStore, taskDraftStore, initialSnapshot, signOut]);

  const reconnect = useCallback(() => {
    watcherRef.current?.reconnect();
  }, []);

  const loadOlderMessages = useCallback(
    (limit?: number): Promise<LoadOlderMessagesResult> =>
      watcherRef.current?.loadOlderMessages(limit) ??
      Promise.resolve({ ok: false, loaded: 0, hasMore: false }),
    [],
  );

  const lastSyncedAt = useCallback(() => lastSyncedRef.current, []);

  const setAssistantPrefill = useCallback(
    (text: string, about?: ChatAbout, images?: DraftImageAttachment[], refs?: ChatRefs) => {
      const next: AssistantPrefill = {
        text,
        ...(about ? { about } : {}),
        ...(images && images.length > 0 ? { images } : {}),
        ...(refs && hasChatRefs(refs) ? { refs } : {}),
      };
      prefillRef.current = next;
      setPrefill(next);
    },
    [],
  );

  const consumeAssistantPrefill = useCallback(() => {
    const current = prefillRef.current;
    prefillRef.current = undefined;
    setPrefill(undefined);
    return current;
  }, []);

  const value = useMemo<QuokkaContextValue>(
    () => ({
      ready,
      session,
      signedOutReason,
      client,
      state,
      draftStore,
      taskDraftStore,
      showOfflineBanner,
      lastSyncedAt,
      reconnect,
      loadOlderMessages,
      setSession,
      signOut,
      prefill,
      setAssistantPrefill,
      consumeAssistantPrefill,
      updateStatus,
      checkForUpdate,
      applyUpdate,
    }),
    [
      ready,
      session,
      signedOutReason,
      client,
      state,
      draftStore,
      taskDraftStore,
      showOfflineBanner,
      lastSyncedAt,
      reconnect,
      loadOlderMessages,
      setSession,
      signOut,
      prefill,
      setAssistantPrefill,
      consumeAssistantPrefill,
      updateStatus,
      checkForUpdate,
      applyUpdate,
    ],
  );

  return <QuokkaContext.Provider value={value}>{children}</QuokkaContext.Provider>;
}

export function useQuokka(): QuokkaContextValue {
  const ctx = useContext(QuokkaContext);
  if (!ctx) throw new Error('useQuokka must be used inside QuokkaProvider');
  return ctx;
}

const NOOP_DRAFT_SUB = () => () => {};
const GET_EMPTY_MOBILE_DRAFT = (): DraftSnapshot => EMPTY_DRAFT;

/** Subscribe to high-frequency live streaming drafts without re-rendering the rest of the app. */
export function useAssistantDraft(): DraftSnapshot {
  const ctx = useContext(QuokkaContext);
  const store = ctx?.draftStore;
  const snapshot = useSyncExternalStore(
    store ? store.subscribe : NOOP_DRAFT_SUB,
    store ? store.getSnapshot : GET_EMPTY_MOBILE_DRAFT,
    GET_EMPTY_MOBILE_DRAFT,
  );
  if (snapshot.text || snapshot.status || snapshot.activity?.length) return snapshot;
  const fallback = ctx?.state.assistant;
  if (!fallback || (!fallback.draft && !fallback.draftStatus && !fallback.draftActivity?.length)) {
    return EMPTY_DRAFT;
  }
  return {
    text: fallback.draft,
    ...(fallback.draftStatus ? { status: fallback.draftStatus } : {}),
    ...(fallback.draftActivity && fallback.draftActivity.length > 0
      ? { activity: fallback.draftActivity }
      : {}),
  };
}

const GET_EMPTY_TASK_DRAFTS = (): TaskDraftSnapshot => EMPTY_TASK_DRAFTS;

/** Subscribe to high-frequency live task streaming drafts (`event: task.draft`) scoped to one task. */
export function useTaskDrafts(taskId: string): TaskDraftSnapshot {
  const ctx = useContext(QuokkaContext);
  const store = ctx?.taskDraftStore;
  const subscribe = useCallback(
    (listener: () => void) =>
      store && taskId ? store.subscribeTask(taskId, listener) : NOOP_DRAFT_SUB(),
    [store, taskId],
  );
  const getSnapshot = useCallback(
    () => (store && taskId ? store.getTaskSnapshot(taskId) : EMPTY_TASK_DRAFTS),
    [store, taskId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, GET_EMPTY_TASK_DRAFTS);
}

/** Whether OfflineBanner should show after the foreground quiet-resume grace window. */
export function useShowOfflineBanner(): boolean {
  const ctx = useContext(QuokkaContext);
  return ctx ? ctx.showOfflineBanner : true;
}

/** Tick every `intervalMs` for relative timestamps and live task elapsed durations. */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

const ANSWERED_MS = 8000;
const removedSettled = new Set<string>();
const settledListeners = new Set<() => void>();

export function removeSettledCard(id: string): void {
  if (removedSettled.has(id)) return;
  removedSettled.add(id);
  for (const listener of settledListeners) listener();
}

/** Settled approval cards still showing (answered cards auto-leave after 8s, DESIGN 3). */
export function useSettledCards(
  state: NeedsYouState,
  which: (approval: Approval) => boolean,
): Approval[] {
  const [, setTick] = useState(0);
  useEffect(() => {
    const listener = () => setTick((n) => n + 1);
    settledListeners.add(listener);
    return () => {
      settledListeners.delete(listener);
    };
  }, []);

  const cards = Object.values(state.settled).filter((a) => which(a) && !removedSettled.has(a.id));
  const leaving = cards
    .filter(answered)
    .map((a) => a.id)
    .join(',');

  useEffect(() => {
    if (!leaving) return;
    const ids = leaving.split(',');
    const timer = setTimeout(() => ids.forEach(removeSettledCard), ANSWERED_MS);
    return () => clearTimeout(timer);
  }, [leaving]);

  return cards;
}
