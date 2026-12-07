import {
  createDraftStore,
  watchNeedsYou,
  type DraftStore,
  type NeedsYouState,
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
 * Needs you kept current from the daemon, with high-frequency streaming drafts routed to an
 * isolated DraftStore over `?draft=delta` so the app shell never re-renders on every token.
 */
export function useNeedsYouWithDraft(): { state: NeedsYouState; draftStore: DraftStore } {
  const [state, setState] = useState<NeedsYouState>(INITIAL_STATE);
  const [draftStore] = useState(createDraftStore);
  useEffect(
    () =>
      watchNeedsYou({
        draftDelta: true,
        separateDraft: true,
        onDraftChange: (draft) => draftStore.set(draft),
        onChange: setState,
      }),
    [draftStore],
  );
  return { state, draftStore };
}

/** Needs you, kept current from the daemon for as long as the app is open. */
export function useNeedsYou(): NeedsYouState {
  const [state, setState] = useState<NeedsYouState>(INITIAL_STATE);
  useEffect(() => watchNeedsYou({ draftDelta: true, onChange: setState }), []);
  return state;
}
