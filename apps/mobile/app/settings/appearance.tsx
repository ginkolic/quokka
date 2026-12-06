// Settings → Appearance (DESIGN 2, 5, 6, 7, 10, 14, #117): Phase 0 SegmentedControls for
// per-device theme mode and 3-step text scale on surface.grouped with borderless cards.
import { t } from '@quokka/strings';
import { Stack } from 'expo-router';
import { useMemo } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Card, SegmentedControl, type SegmentedOption } from '../../src/components/ui.tsx';
import type { FontSizePreference, ThemePreference } from '../../src/lib/appearance-codec.ts';
import { useAppearance } from '../../src/state/appearance.tsx';
import { monoStyle, textStyle, useTheme } from '../../src/theme/index.tsx';

export default function AppearanceSettingsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { appearance, updateAppearance } = useAppearance();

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

  return (
    <>
      <Stack.Screen
        options={{
          headerShown: true,
          title: '',
          headerBackTitle: t('nav.settings'),
          headerStyle: { backgroundColor: theme.color['surface.grouped'] },
          headerTintColor: theme.color['text.primary'],
          headerShadowVisible: false,
        }}
      />
      <ScrollView
        style={[styles.flex1, { backgroundColor: theme.color['surface.grouped'] }]}
        contentContainerStyle={{
          padding: theme.space['4'],
          paddingBottom: theme.space['4'] + insets.bottom,
          gap: theme.space['4'],
        }}
      >
        <Text
          accessibilityRole="header"
          style={[
            textStyle(theme, 'display', 'semibold'),
            { color: theme.color['text.primary'], paddingHorizontal: theme.space['1'] },
          ]}
        >
          {t('settings.appearance.title')}
        </Text>

        <View style={{ gap: theme.space['3'] }}>
          <Card style={styles.borderlessCard}>
            <View style={{ padding: theme.space['4'], gap: theme.space['3'] }}>
              <Text
                style={[textStyle(theme, 'body', 'medium'), { color: theme.color['text.primary'] }]}
              >
                {t('settings.appearance.theme')}
              </Text>
              <SegmentedControl
                accessibilityLabel={t('settings.appearance.theme')}
                surface="page"
                options={themeOptions}
                value={appearance.theme}
                onChange={(next) => updateAppearance({ theme: next })}
              />
            </View>
            <View
              style={{
                padding: theme.space['4'],
                gap: theme.space['3'],
                borderTopWidth: StyleSheet.hairlineWidth,
                borderTopColor: theme.color.line,
              }}
            >
              <Text
                style={[textStyle(theme, 'body', 'medium'), { color: theme.color['text.primary'] }]}
              >
                {t('settings.appearance.fontSize')}
              </Text>
              <SegmentedControl
                accessibilityLabel={t('settings.appearance.fontSize')}
                surface="page"
                options={fontSizeOptions}
                value={appearance.fontSize}
                onChange={(next) => updateAppearance({ fontSize: next })}
              />
            </View>
          </Card>
          <Text
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'], paddingHorizontal: theme.space['1'] },
            ]}
          >
            {t('settings.appearance.localNote')}
          </Text>
        </View>

        <View style={{ gap: theme.space['2'] }}>
          <Text
            style={[
              textStyle(theme, 'secondary', 'semibold'),
              { color: theme.color['text.secondary'], paddingHorizontal: theme.space['1'] },
            ]}
          >
            {t('settings.appearance.preview')}
          </Text>
          <Card style={{ borderWidth: 0, padding: theme.space['4'], gap: theme.space['4'] }}>
            <View style={styles.userRow}>
              <View
                style={{
                  maxWidth: '85%',
                  borderRadius: theme.radius.sheet,
                  backgroundColor: theme.color['accent.soft'],
                  paddingHorizontal: theme.space['4'],
                  paddingVertical: theme.space['2'],
                }}
              >
                <Text
                  style={[
                    textStyle(theme, 'reading', 'regular'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('settings.appearance.previewUser')}
                </Text>
              </View>
            </View>
            <View style={{ gap: theme.space['1'] }}>
              <Text
                style={[
                  textStyle(theme, 'reading', 'regular'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                {t('settings.appearance.previewAssistantPrefix')}
                <Text
                  style={[
                    monoStyle(theme, 'secondary'),
                    {
                      backgroundColor: theme.color['surface.sunken'],
                      color: theme.color['text.primary'],
                    },
                  ]}
                >
                  {` ${t('settings.appearance.previewAssistantCode')} `}
                </Text>
                {t('settings.appearance.previewAssistantSuffix')}
              </Text>
              <Text
                style={[
                  textStyle(theme, 'caption', 'regular'),
                  { color: theme.color['text.muted'] },
                ]}
              >
                {t('settings.appearance.previewMeta')}
              </Text>
            </View>
          </Card>
        </View>
      </ScrollView>
    </>
  );
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
  },
  borderlessCard: {
    borderWidth: 0,
    overflow: 'hidden',
  },
  userRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
  },
});
