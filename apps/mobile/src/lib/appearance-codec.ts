// Pure parser/serializer for mobile per-device appearance preferences (DESIGN 2, 5, 6).
export type ThemePreference = 'system' | 'light' | 'dark';
export type FontSizePreference = 'small' | 'standard' | 'large';

export interface MobileAppearance {
  theme: ThemePreference;
  fontSize: FontSizePreference;
}

export const DEFAULT_MOBILE_APPEARANCE: MobileAppearance = {
  theme: 'system',
  fontSize: 'standard',
};

const isTheme = (value: unknown): value is ThemePreference =>
  value === 'system' || value === 'light' || value === 'dark';

const isFontSize = (value: unknown): value is FontSizePreference =>
  value === 'small' || value === 'standard' || value === 'large';

export function parseMobileAppearance(raw: string | null | undefined): MobileAppearance {
  if (!raw) return { ...DEFAULT_MOBILE_APPEARANCE };
  try {
    const parsed = JSON.parse(raw) as Partial<Record<keyof MobileAppearance, unknown>>;
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_MOBILE_APPEARANCE };
    return {
      theme: isTheme(parsed.theme) ? parsed.theme : DEFAULT_MOBILE_APPEARANCE.theme,
      fontSize: isFontSize(parsed.fontSize) ? parsed.fontSize : DEFAULT_MOBILE_APPEARANCE.fontSize,
    };
  } catch {
    return { ...DEFAULT_MOBILE_APPEARANCE };
  }
}

export function serializeMobileAppearance(prefs: MobileAppearance): string {
  return JSON.stringify(prefs);
}
