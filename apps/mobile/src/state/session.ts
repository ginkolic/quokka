// Paired device session stored in platform secure storage (Android Keystore / iOS Keychain).
import * as SecureStore from 'expo-secure-store';

const SESSION_KEY = 'quokka.session.v1';

export interface MobileSession {
  /** HTTPS origin, e.g. https://desk.tail1234.ts.net */
  origin: string;
  /** Per-device 256-bit bearer token (prefix qkd_). */
  token: string;
  deviceId: string;
  deviceName: string;
}

export async function loadSession(): Promise<MobileSession | undefined> {
  const raw = await SecureStore.getItemAsync(SESSION_KEY);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<MobileSession>;
    if (
      typeof parsed.origin === 'string' &&
      typeof parsed.token === 'string' &&
      typeof parsed.deviceId === 'string' &&
      typeof parsed.deviceName === 'string'
    ) {
      return parsed as MobileSession;
    }
  } catch {
    // Corrupted record: treat as signed out.
  }
  return undefined;
}

export async function saveSession(session: MobileSession): Promise<void> {
  await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(session));
}

export async function clearSession(): Promise<void> {
  await SecureStore.deleteItemAsync(SESSION_KEY);
}
