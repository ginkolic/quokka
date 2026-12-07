import {
  createDraftStore,
  createTaskDraftStore,
  watchNeedsYou,
  type DraftStore,
  type NeedsYouState,
  type TaskDraftStore,
} from '@quokka/client-core';
import { useEffect, useState } from 'react';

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

/**
 * Needs you kept current from the daemon, with high-frequency streaming drafts routed to isolated
 * external stores over `?draft=delta` so the app shell never re-renders on every token.
 */
export function useNeedsYouWithDraft(): {
  state: NeedsYouState;
  draftStore: DraftStore;
  taskDraftStore: TaskDraftStore;
} {
  const [state, setState] = useState<NeedsYouState>(INITIAL_STATE);
  const [draftStore] = useState(createDraftStore);
  const [taskDraftStore] = useState(createTaskDraftStore);
  useEffect(
    () =>
      watchNeedsYou({
        draftDelta: true,
        separateDraft: true,
        onDraftChange: (draft) => draftStore.set(draft),
        onTaskDraftChange: (draft) => taskDraftStore.apply(draft),
        onTaskDraftReset: (taskId) => {
          if (taskId) taskDraftStore.clearTask(taskId);
          else taskDraftStore.reset();
        },
        onChange: setState,
      }),
    [draftStore, taskDraftStore],
  );
  return { state, draftStore, taskDraftStore };
}

/** Needs you, kept current from the daemon for as long as the app is open. */
export function useNeedsYou(): NeedsYouState {
  const [state, setState] = useState<NeedsYouState>(INITIAL_STATE);
  useEffect(() => watchNeedsYou({ draftDelta: true, onChange: setState }), []);
  return state;
}
