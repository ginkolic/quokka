// Self-hosted OTA updates via the user's paired Quokka daemon (/api/mobile-updates/manifest).
// In development builds (__DEV__) or when expo-updates is disabled, every call is a safe no-op.
import * as Updates from 'expo-updates';
import type { MobileSession } from '../state/session.ts';

export type UpdateCheckStatus = 'updated' | 'up-to-date' | 'unavailable' | 'error';

export function updatesSupported(): boolean {
  return !__DEV__ && Updates.isEnabled;
}

export function configureUpdates(session: MobileSession | undefined): void {
  if (!updatesSupported()) return;
  try {
    if (!session) {
      Updates.setUpdateURLAndRequestHeadersOverride(null);
      return;
    }
    Updates.setUpdateURLAndRequestHeadersOverride({
      updateUrl: `${session.origin}/api/mobile-updates/manifest`,
      requestHeaders: { Authorization: `Bearer ${session.token}` },
    });
  } catch {
    // Ignore native override errors on unsupported runtimes.
  }
}

export async function checkAndFetchUpdate(
  session: MobileSession | undefined,
  onDownloading?: () => void,
): Promise<UpdateCheckStatus> {
  if (!session || !updatesSupported()) return 'unavailable';
  try {
    configureUpdates(session);
    const check = await Updates.checkForUpdateAsync();
    if (!check.isAvailable) return 'up-to-date';
    onDownloading?.();
    const fetched = await Updates.fetchUpdateAsync();
    return fetched.isNew ? 'updated' : 'up-to-date';
  } catch {
    return 'error';
  }
}

export async function reloadToUpdate(): Promise<void> {
  if (!updatesSupported()) return;
  await Updates.reloadAsync();
}
