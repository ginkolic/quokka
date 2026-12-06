// Disk cache for the last known NeedsYouState so the mobile app renders immediately on launch
// while reconnecting (DESIGN 13, 17.2). Always cleared on sign-out or revocation.
import type { NeedsYouState } from '@quokka/client-core';
import { File, Paths } from 'expo-file-system';
import { parseSnapshot, serializeSnapshot } from '../lib/snapshot-codec.ts';

const SNAPSHOT_NAME = 'quokka-snapshot-v1.json';

function snapshotFile(): File {
  return new File(Paths.cache, SNAPSHOT_NAME);
}

export async function loadSnapshot(): Promise<Partial<NeedsYouState> | undefined> {
  try {
    const file = snapshotFile();
    if (!file.exists) return undefined;
    return parseSnapshot(await file.text());
  } catch {
    return undefined;
  }
}

export async function saveSnapshot(state: NeedsYouState): Promise<void> {
  const encoded = serializeSnapshot(state);
  if (!encoded) return;
  try {
    snapshotFile().write(encoded);
  } catch {
    // Non-fatal: cache write failure never blocks the UI.
  }
}

export async function clearSnapshot(): Promise<void> {
  try {
    const file = snapshotFile();
    if (file.exists) file.delete();
  } catch {
    // Ignore cleanup errors.
  }
}
