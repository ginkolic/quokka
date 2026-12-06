// OTA-safe clipboard writer for native mobile: uses React Native's built-in Clipboard module when
// present in the runtime binary and falls back to the native share sheet so copying never crashes.
import * as Haptics from 'expo-haptics';
import { NativeModules, Share, TurboModuleRegistry } from 'react-native';

interface ClipboardNativeModule {
  setString?: (content: string) => void;
}

function resolveClipboard(): ClipboardNativeModule | undefined {
  try {
    const turbo = TurboModuleRegistry.get('Clipboard') as unknown as ClipboardNativeModule | null;
    if (turbo && typeof turbo.setString === 'function') return turbo;
  } catch {
    // Fall through to legacy NativeModules lookup.
  }
  const legacy = (NativeModules as { Clipboard?: ClipboardNativeModule }).Clipboard;
  if (legacy && typeof legacy.setString === 'function') return legacy;
  return undefined;
}

/** Copy plain text to the device clipboard; returns true when copied directly without a share sheet. */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  const native = resolveClipboard();
  if (native?.setString) {
    try {
      native.setString(text);
      void Haptics.selectionAsync().catch(() => {});
      return true;
    } catch {
      // Fall through to Share sheet.
    }
  }
  try {
    await Share.share({ message: text });
  } catch {
    // User dismissed or share unavailable.
  }
  return false;
}
