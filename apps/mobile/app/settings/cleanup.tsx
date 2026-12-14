// Settings → Cleanup: automatic workspace cleanup toggle and retention days (PRODUCT 3.2, DESIGN 10).
import { t } from '@quokka/strings';
import { Stack } from 'expo-router';
import { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Alert,
  Button,
  Card,
  OfflineBanner,
  SkeletonRows,
  Switch,
} from '../../src/components/ui.tsx';
import { useQuokka } from '../../src/state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../../src/theme/index.tsx';

export default function CleanupSettingsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { client, state } = useQuokka();
  const cleanup = state.settings?.cleanup;
  const [days, setDays] = useState(String(cleanup?.workspaceDays ?? 7));
  const [editingDays, setEditingDays] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    if (cleanup?.workspaceDays !== undefined) setDays(String(cleanup.workspaceDays));
  }, [cleanup?.workspaceDays]);

  const enabled = cleanup?.workspaceDays !== undefined;

  const saveDays = async (next: number | undefined) => {
    if (!client) return;
    setSaving(true);
    setError(undefined);
    const res = await client.setCleanup(next);
    setSaving(false);
    if (res.ok) {
      setEditingDays(false);
    } else {
      setError(res.status === 0 ? t('needsYou.actOffline') : (res.message ?? t('settings.failed')));
    }
  };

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
          paddingBottom: theme.space['6'] + insets.bottom,
          gap: theme.space['4'],
        }}
      >
        <Text
          accessibilityRole="header"
          style={[textStyle(theme, 'display', 'semibold'), { color: theme.color['text.primary'] }]}
        >
          {t('settings.cleanup.title')}
        </Text>

        {state.connection === 'reconnecting' && (
          <OfflineBanner
            message={t(state.items === undefined ? 'needsYou.readOffline' : 'needsYou.offline')}
          />
        )}

        {!cleanup ? (
          <SkeletonRows count={1} />
        ) : (
          <Card style={styles.borderlessCard}>
            <View style={[styles.row, { padding: theme.space['4'], gap: theme.space['3'] }]}>
              <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                <Text
                  style={[
                    textStyle(theme, 'body', 'medium'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('settings.cleanup.workspaces')}
                </Text>
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {t('settings.cleanup.body')}
                </Text>
              </View>
              <Switch
                checked={enabled}
                disabled={saving}
                accessibilityLabel={t('settings.cleanup.workspaces')}
                onCheckedChange={(on) => {
                  const parsed = Math.max(1, Math.min(90, Number(days) || 7));
                  void saveDays(on ? parsed : undefined);
                }}
              />
            </View>

            {enabled && (
              <View
                style={{
                  padding: theme.space['4'],
                  gap: theme.space['3'],
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderTopColor: theme.color.line,
                }}
              >
                {!editingDays ? (
                  <View style={[styles.row, { gap: theme.space['3'] }]}>
                    <Text
                      style={[
                        textStyle(theme, 'body', 'regular'),
                        styles.flex1,
                        { color: theme.color['text.primary'] },
                      ]}
                    >
                      {t('settings.cleanup.summaryDays', { days: cleanup.workspaceDays ?? 7 })}
                    </Text>
                    <Button
                      variant="secondary"
                      disabled={saving}
                      onPress={() => setEditingDays(true)}
                    >
                      {t('settings.cleanup.change')}
                    </Button>
                  </View>
                ) : (
                  <View style={[styles.row, { gap: theme.space['2'], flexWrap: 'wrap' }]}>
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {t('settings.cleanup.after')}
                    </Text>
                    <TextInput
                      value={days}
                      onChangeText={setDays}
                      keyboardType="number-pad"
                      maxLength={2}
                      editable={!saving}
                      style={[
                        monoStyle(theme, 'body'),
                        {
                          minHeight: theme.size.touch,
                          width: 64,
                          color: theme.color['text.primary'],
                          backgroundColor: theme.color['surface.page'],
                          borderColor: theme.color.line,
                          borderWidth: StyleSheet.hairlineWidth,
                          borderRadius: theme.radius.button,
                          paddingHorizontal: theme.space['3'],
                          textAlign: 'center',
                        },
                      ]}
                    />
                    <Button
                      variant="primary"
                      disabled={saving}
                      onPress={() => {
                        const parsed = Number(days);
                        if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 90)
                          void saveDays(parsed);
                      }}
                    >
                      {t('routines.save')}
                    </Button>
                    <Button
                      variant="ghost"
                      disabled={saving}
                      onPress={() => {
                        setDays(String(cleanup.workspaceDays ?? 7));
                        setEditingDays(false);
                      }}
                    >
                      {t('common.cancel')}
                    </Button>
                  </View>
                )}
              </View>
            )}

            {error && (
              <View
                style={{ paddingHorizontal: theme.space['4'], paddingBottom: theme.space['4'] }}
              >
                <Alert message={error} />
              </View>
            )}
          </Card>
        )}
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
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
  },
});
