// Settings → Appearance (DESIGN 2, 5, 6, 7, 10, 14, #117): three Phase 0 SegmentedControls for
// per-device theme mode, 3-step text scale and desktop/wide-web reading width, plus live preview.
import { t } from '@quokka/strings';
import { useId, useMemo } from 'react';
import { cardClass, SegmentedControl, type SegmentedOption } from '../components/ui.tsx';
import {
  updateAppearance,
  useAppearance,
  type FontSizePreference,
  type ReadingWidthPreference,
  type ThemePreference,
} from '../lib/appearance.ts';

function AppearanceRow<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly SegmentedOption<T>[];
  onChange: (next: T) => void;
}) {
  const labelId = useId();
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
      <span id={labelId} className="min-w-28 flex-1 font-medium text-text-primary">
        {label}
      </span>
      <SegmentedControl
        aria-labelledby={labelId}
        options={options}
        value={value}
        onChange={onChange}
      />
    </div>
  );
}

export function AppearanceSection() {
  const appearance = useAppearance();
  const previewHeadingId = useId();

  const themeOptions = useMemo<readonly SegmentedOption<ThemePreference>[]>(
    () => [
      { value: 'system', label: t('settings.appearance.theme.system') },
      { value: 'light', label: t('settings.appearance.theme.light') },
      { value: 'dark', label: t('settings.appearance.theme.dark') },
    ],
    [],
  );

  const fontSizeOptions = useMemo<readonly SegmentedOption<FontSizePreference>[]>(
    () => [
      { value: 'small', label: t('settings.appearance.fontSize.small') },
      { value: 'standard', label: t('settings.appearance.fontSize.standard') },
      { value: 'large', label: t('settings.appearance.fontSize.large') },
    ],
    [],
  );

  const readingWidthOptions = useMemo<readonly SegmentedOption<ReadingWidthPreference>[]>(
    () => [
      { value: 'standard', label: t('settings.appearance.readingWidth.standard') },
      { value: 'wide', label: t('settings.appearance.readingWidth.wide') },
    ],
    [],
  );

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-3">
        <div className={`${cardClass} divide-y divide-line overflow-hidden px-4 py-1 tablet:px-6`}>
          <AppearanceRow
            label={t('settings.appearance.theme')}
            value={appearance.theme}
            options={themeOptions}
            onChange={(theme) => updateAppearance({ theme })}
          />
          <AppearanceRow
            label={t('settings.appearance.fontSize')}
            value={appearance.fontSize}
            options={fontSizeOptions}
            onChange={(fontSize) => updateAppearance({ fontSize })}
          />
          <div className="hidden tablet:block">
            <AppearanceRow
              label={t('settings.appearance.readingWidth')}
              value={appearance.readingWidth}
              options={readingWidthOptions}
              onChange={(readingWidth) => updateAppearance({ readingWidth })}
            />
          </div>
        </div>
        <p className="text-secondary text-text-secondary">{t('settings.appearance.localNote')}</p>
      </div>

      <div className="flex flex-col gap-3" aria-labelledby={previewHeadingId}>
        <h3 id={previewHeadingId} className="text-secondary font-semibold text-text-secondary">
          {t('settings.appearance.preview')}
        </h3>
        <div className={`${cardClass} flex flex-col gap-4 p-4 tablet:px-6`}>
          <div className="flex justify-end">
            <p className="max-w-[85%] rounded-sheet bg-accent-soft px-4 py-2 text-reading text-text-primary">
              {t('settings.appearance.previewUser')}
            </p>
          </div>
          <div className="flex flex-col gap-1">
            <p className="text-reading text-text-primary">
              {t('settings.appearance.previewAssistantPrefix')}
              <code className="rounded-mark bg-surface-sunken px-2 py-0.5 font-mono text-body whitespace-nowrap text-text-primary">
                {t('settings.appearance.previewAssistantCode')}
              </code>
              {t('settings.appearance.previewAssistantSuffix')}
            </p>
            <p className="text-caption text-text-muted">{t('settings.appearance.previewMeta')}</p>
          </div>
        </div>
      </div>
    </div>
  );
}
