import { watchNeedsYou, type NeedsYouState } from '@quokka/client-core';
import { useEffect, useState } from 'react';

/** Needs you, kept current from the daemon for as long as the app is open. */
export function useNeedsYou(): NeedsYouState {
  const [state, setState] = useState<NeedsYouState>({
    items: undefined,
    approvals: {},
    settled: {},
    tasks: [],
    assistant: undefined,
    routines: undefined,
    settings: undefined,
    connection: 'connecting',
  });
  useEffect(() => watchNeedsYou({ onChange: setState }), []);
  return state;
}
