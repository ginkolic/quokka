// Legacy entry point kept for Phase 1's shell (`app.tsx`) until #119 switches the import directly
// to `TodayPage`. Renders the full Today screen so `/today` and `/` show Phase 2 immediately
// without touching non-exclusive shell files.
import type { NeedsYouState } from '@quokka/client-core';
import { TodayPage } from './today.tsx';

export function NeedsYouPage({ state }: { state: NeedsYouState }) {
  return <TodayPage state={state} />;
}
