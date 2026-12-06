// Pure polite live-region helpers (DESIGN 14, #119):
// - Streaming replies announce ONCE when a reply finishes, never token-by-token.
// - New Needs-you items announce ONCE per batch of genuinely new ids, never on initial load.
// - Back-to-back identical announcements alternate an invisible trailing zero-width space so
//   screen readers reliably re-announce without remounting the live-region DOM node.

/** Compute how many new Needs-you items arrived compared to the last seen snapshot. */
export function nextNeedsYouAnnouncement(
  prevIds: ReadonlySet<string> | undefined,
  items: readonly { id: string }[] | undefined,
): { nextIds: ReadonlySet<string> | undefined; addedCount: number } {
  if (!items) return { nextIds: prevIds, addedCount: 0 };
  const nextIds = new Set(items.map((item) => item.id));
  if (!prevIds) return { nextIds, addedCount: 0 };
  let addedCount = 0;
  for (const id of nextIds) {
    if (!prevIds.has(id)) addedCount++;
  }
  return { nextIds, addedCount };
}

/** True only on the transition from streaming (`true`) to finished (`false`) with a completed reply. */
export function shouldAnnounceReplyDone(
  prevReplying: boolean,
  nextReplying: boolean,
  hasAnswer: boolean,
  hadInterruptOrError = false,
): boolean {
  return prevReplying && !nextReplying && hasAnswer && !hadInterruptOrError;
}

/** Ensure consecutive identical polite announcements mutate textContent so AT speaks each one. */
export function formatPoliteAnnouncement(text: string, seq: number): string {
  if (!text) return '';
  return seq % 2 === 1 ? `${text}\u200B` : text;
}
