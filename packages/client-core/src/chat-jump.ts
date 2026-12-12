// Asking the conversation to show one message, from outside it (search results). The conversation
// may be on screen already, kept alive behind another page, or not mounted yet, so the wish waits
// here until it can be carried out.
let wanted: number | undefined;
const listeners = new Set<() => void>();

export function requestChatJump(messageId: number): void {
  wanted = messageId;
  for (const listener of listeners) listener();
}

/** The message to show, once; asking again returns nothing until the next request. */
export function takeChatJump(): number | undefined {
  const id = wanted;
  wanted = undefined;
  return id;
}

export function onChatJump(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
