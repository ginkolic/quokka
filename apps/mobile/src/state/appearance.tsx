// Per-device mobile appearance preferences persisted in the app's documents directory so they
// survive cache clears and apply immediately without waiting on the daemon (DESIGN 2, 5, 6).
import { File, Paths } from 'expo-file-system';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  DEFAULT_MOBILE_APPEARANCE,
  parseMobileAppearance,
  serializeMobileAppearance,
  type MobileAppearance,
} from '../lib/appearance-codec.ts';

const APPEARANCE_FILE = 'quokka-appearance-v1.json';

function appearanceFile(): File {
  return new File(Paths.document, APPEARANCE_FILE);
}

async function loadMobileAppearance(): Promise<MobileAppearance> {
  try {
    const file = appearanceFile();
    if (!file.exists) return { ...DEFAULT_MOBILE_APPEARANCE };
    return parseMobileAppearance(await file.text());
  } catch {
    return { ...DEFAULT_MOBILE_APPEARANCE };
  }
}

function saveMobileAppearance(prefs: MobileAppearance): void {
  try {
    appearanceFile().write(serializeMobileAppearance(prefs));
  } catch {
    // Non-fatal: preference still applies for the current session.
  }
}

interface AppearanceContextValue {
  appearance: MobileAppearance;
  updateAppearance: (patch: Partial<MobileAppearance>) => void;
}

const AppearanceContext = createContext<AppearanceContextValue>({
  appearance: DEFAULT_MOBILE_APPEARANCE,
  updateAppearance: () => {},
});

export function AppearanceProvider({ children }: { children: ReactNode }) {
  const [appearance, setAppearance] = useState<MobileAppearance>(DEFAULT_MOBILE_APPEARANCE);

  useEffect(() => {
    let active = true;
    void loadMobileAppearance().then((saved) => {
      if (active) setAppearance(saved);
    });
    return () => {
      active = false;
    };
  }, []);

  const updateAppearance = useCallback((patch: Partial<MobileAppearance>) => {
    setAppearance((prev) => {
      const next: MobileAppearance = {
        theme: patch.theme ?? prev.theme,
        fontSize: patch.fontSize ?? prev.fontSize,
      };
      if (next.theme === prev.theme && next.fontSize === prev.fontSize) return prev;
      saveMobileAppearance(next);
      return next;
    });
  }, []);

  const value = useMemo(() => ({ appearance, updateAppearance }), [appearance, updateAppearance]);

  return <AppearanceContext.Provider value={value}>{children}</AppearanceContext.Provider>;
}

export function useAppearance(): AppearanceContextValue {
  return useContext(AppearanceContext);
}
