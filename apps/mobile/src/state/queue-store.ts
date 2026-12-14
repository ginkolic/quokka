// Where unsent messages wait on this phone (see lib/queue-codec.ts). Kept with the app's own files,
// not the cache the system may empty; cleared on sign-out.
import { File, Paths } from 'expo-file-system';
import { parseQueue, serializeQueue, type QueuedMessage } from '../lib/queue-codec.ts';

const QUEUE_NAME = 'quokka-queue-v1.json';

const queueFile = () => new File(Paths.document, QUEUE_NAME);

export async function loadQueue(): Promise<QueuedMessage[]> {
  try {
    const file = queueFile();
    return file.exists ? parseQueue(await file.text()) : [];
  } catch {
    return [];
  }
}

export async function saveQueue(queue: readonly QueuedMessage[]): Promise<void> {
  const encoded = serializeQueue(queue);
  if (!encoded) return clearQueue();
  try {
    queueFile().write(encoded);
  } catch {
    // Non-fatal: the messages are still in memory.
  }
}

export async function clearQueue(): Promise<void> {
  try {
    const file = queueFile();
    if (file.exists) file.delete();
  } catch {
    // Ignore cleanup errors.
  }
}
