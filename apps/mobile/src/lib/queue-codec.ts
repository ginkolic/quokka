// Messages written while offline or during a reply, kept on disk so closing the app never loses
// them. They come back as not sent (没发送): the person decides whether an old message still goes.
import type { ChatAbout, ChatRefs } from '@quokka/protocol';

export type QueuedState = 'queued' | 'held' | 'offline';

export interface QueuedMessage {
  id: number;
  text: string;
  about?: ChatAbout;
  refs?: ChatRefs;
  attachments?: { id: string; uri: string }[];
  state: QueuedState;
}

const QUEUE_VERSION = 1;

export function serializeQueue(queue: readonly QueuedMessage[]): string | undefined {
  if (queue.length === 0) return undefined;
  return JSON.stringify({ v: QUEUE_VERSION, queue });
}

export function parseQueue(raw: string | undefined): QueuedMessage[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { v?: unknown; queue?: unknown };
    if (parsed.v !== QUEUE_VERSION || !Array.isArray(parsed.queue)) return [];
    return (parsed.queue as Partial<QueuedMessage>[])
      .filter((item) => typeof item?.id === 'number' && typeof item.text === 'string')
      .map((item) => ({ ...(item as QueuedMessage), state: 'held' }));
  } catch {
    return [];
  }
}
