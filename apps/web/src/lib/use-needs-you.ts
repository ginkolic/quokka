import {
  createDraftStore,
  createTaskDraftStore,
  createWatcher,
  EMPTY_DRAFT,
  watchNeedsYou,
  type ConversationState,
  type DraftSnapshot,
  type DraftStore,
  type LoadOlderMessagesResult,
  type NeedsYouState,
  type TaskDraftStore,
  type WatcherHandle,
} from '@quokka/client-core';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

const INITIAL_STATE: NeedsYouState = {
  items: undefined,
  approvals: {},
  settled: {},
  tasks: [],
  assistant: undefined,
  routines: undefined,
  settings: undefined,
  connection: 'connecting',
};

/** Context providing the isolated live assistant DraftStore without prop-drilling. */
export const DraftStoreContext = createContext<DraftStore | undefined>(undefined);

const NOOP_DRAFT_SUB = () => () => {};
const GET_EMPTY_DRAFT = (): DraftSnapshot => EMPTY_DRAFT;

/**
 * Subscribe to high-frequency live assistant streaming drafts without re-rendering parent shells.
 * Falls back cleanly to `conversation.draft` / `conversation.draftStatus` in tests or non-split setups.
 */
export function useAssistantDraft(conversation?: ConversationState): DraftSnapshot {
  const store = useContext(DraftStoreContext);
  const snapshot = useSyncExternalStore(
    store ? store.subscribe : NOOP_DRAFT_SUB,
    store ? store.getSnapshot : GET_EMPTY_DRAFT,
    GET_EMPTY_DRAFT,
  );
  if (store && (snapshot.text || snapshot.status || snapshot.activity?.length)) {
    return snapshot;
  }
  if (
    !conversation ||
    (!conversation.draft && !conversation.draftStatus && !conversation.draftActivity?.length)
  ) {
    return EMPTY_DRAFT;
  }
  return {
    text: conversation.draft,
    ...(conversation.draftStatus ? { status: conversation.draftStatus } : {}),
    ...(conversation.draftActivity && conversation.draftActivity.length > 0
      ? { activity: conversation.draftActivity }
      : {}),
  };
}

/**
 * Needs you kept current from the daemon, with high-frequency streaming drafts routed to isolated
 * external stores over `?draft=delta` so the app shell never re-renders on every token.
 */
export function useNeedsYouWithDraft(): {
  state: NeedsYouState;
  draftStore: DraftStore;
  taskDraftStore: TaskDraftStore;
  reconcile: () => void;
  loadOlderMessages: (limit?: number) => Promise<LoadOlderMessagesResult>;
} {
  const [state, setState] = useState<NeedsYouState>(INITIAL_STATE);
  const [draftStore] = useState(createDraftStore);
  const [taskDraftStore] = useState(createTaskDraftStore);
  const watcherRef = useRef<WatcherHandle | undefined>(undefined);
  useEffect(() => {
    const handle = createWatcher({
      draftDelta: true,
      separateDraft: true,
      onDraftChange: (draft) => draftStore.set(draft),
      onTaskDraftChange: (draft) => taskDraftStore.apply(draft),
      onTaskDraftReset: (taskId) => {
        if (taskId) taskDraftStore.clearTask(taskId);
        else taskDraftStore.reset();
      },
      onChange: setState,
    });
    watcherRef.current = handle;
    return () => {
      watcherRef.current = undefined;
      handle.stop();
    };
  }, [draftStore, taskDraftStore]);
  const reconcile = useCallback(() => {
    watcherRef.current?.reconnect();
  }, []);
  const loadOlderMessages = useCallback(
    (limit?: number): Promise<LoadOlderMessagesResult> =>
      watcherRef.current?.loadOlderMessages(limit) ??
      Promise.resolve({ ok: false, loaded: 0, hasMore: false }),
    [],
  );
  return { state, draftStore, taskDraftStore, reconcile, loadOlderMessages };
}

/** Needs you, kept current from the daemon for as long as the app is open. */
export function useNeedsYou(): NeedsYouState {
  const [state, setState] = useState<NeedsYouState>(INITIAL_STATE);
  useEffect(() => watchNeedsYou({ draftDelta: true, onChange: setState }), []);
  return state;
}
