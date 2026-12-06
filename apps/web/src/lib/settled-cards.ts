// Settled approval cards stay where they were long enough to say what came of them (DESIGN 3,
// states). An answered card leaves by itself after a moment; an expired or voided one stays until
// the person removes it, since nothing ran and they may not have seen it happen. Removal is per
// device and lasts until the page reloads, like the settled list itself.
import { answered, type NeedsYouState } from '@quokka/client-core';
import type { Approval } from '@quokka/protocol';
import { useEffect, useSyncExternalStore } from 'react';

export { answered };

/** How long an answered card shows its answer before it leaves. */
const ANSWERED_MS = 8000;

const removed = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function removeSettledCard(id: string): void {
  if (removed.has(id)) return;
  removed.add(id);
  version++;
  for (const listener of listeners) listener();
}

/** The settled cards still showing, oldest first, that match `which`. */
export function useSettledCards(
  state: NeedsYouState,
  which: (approval: Approval) => boolean,
): Approval[] {
  useSyncExternalStore(
    subscribe,
    () => version,
    () => version,
  );
  const cards = Object.values(state.settled).filter((a) => which(a) && !removed.has(a.id));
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
