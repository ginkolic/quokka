// Settings tab (DESIGN 2, 9, PhoneSettings board): 4 grouped cards for the settings sections
// using Phase 0 RowLink + Phosphor icons on surface.grouped, plus mobile OTA updates and re-pairing.
import { t, type StringKey } from '@quokka/strings';
import { useRouter } from 'expo-router';
import {
  ArrowsClockwise,
  BookOpenText,
  Brain,
  ChartBar,
  ClockCounterClockwise,
  Devices,
  Folders,
  Plug,
  Repeat,
  ShieldCheck,
  SignOut,
  SlidersHorizontal,
  Sparkle,
  TerminalWindow,
  type Icon as PhosphorIcon,
} from 'phosphor-react-native';
import { useRef, useState, type ComponentRef } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  BottomSheet,
  Button,
  Card,
  OfflineBanner,
  RowLink,
  SkeletonRows,
  SpinningIcon,
  useTabScrollToTop,
} from '../../src/components/ui.tsx';
import { getMobileVersionLabel, updatesSupported } from '../../src/lib/updates.ts';
import { useAppearance } from '../../src/state/appearance.tsx';
import { useQuokka } from '../../src/state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../../src/theme/index.tsx';

type SettingsRoute =
  | '/settings/assistant'
  | '/settings/workers'
  | '/settings/projects'
  | '/settings/approvals'
  | '/routines'
  | '/settings/plugins'
  | '/settings/skills'
  | '/settings/memory'
  | '/settings/general'
  | '/settings/devices'
  | '/settings/audit'
  | '/settings/usage';

interface SettingsRowDef {
  route: SettingsRoute;
  title: string;
  subtitle?: string;
  icon: PhosphorIcon;
}

interface SettingsGroupDef {
  id: string;
  labelKey: Extract<StringKey, `settings.group.${string}`>;
  rows: SettingsRowDef[];
}

export default function SettingsScreen() {
  const theme = useTheme();
  const { appearance } = useAppearance();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { state, reconnect, signOut, updateStatus, checkForUpdate, applyUpdate } = useQuokka();
  const { settings, connection } = state;
  const [confirmRePair, setConfirmRePair] = useState(false);
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  useTabScrollToTop(scrollRef);

  const updateBusy =
    updateStatus === 'checking' || updateStatus === 'downloading' || updateStatus === 'reloading';
  const versionLabel = getMobileVersionLabel();
  const updateSubtitle = !updatesSupported()
    ? t('mobile.updates.devMode')
    : updateStatus === 'checking'
      ? t('mobile.updates.checking')
      : updateStatus === 'downloading'
        ? t('mobile.updates.downloading')
        : updateStatus === 'reloading'
          ? t('mobile.updates.reloading')
          : updateStatus === 'updated'
            ? t('mobile.updates.ready')
            : updateStatus === 'up-to-date'
              ? t('mobile.updates.upToDate')
              : updateStatus === 'error'
                ? t('mobile.updates.failed')
                : t('mobile.updates.check');

  const readyWorkers = (settings?.workers.runtimes ?? [])
    .filter((r) => r.unavailable === undefined)
    .map((r) => r.name);

  const assistantSubtitle = settings
    ? settings.assistant.model
      ? settings.assistant.provider
        ? `${settings.assistant.model} · ${settings.assistant.provider}`
        : settings.assistant.model
      : t('settings.assistant.notSet')
    : undefined;

  const projectsSubtitle = (() => {
    if (!settings) return undefined;
    const count = (settings.projects ?? []).length;
    if (count > 0) {
      return t('settings.projects.summaryCount', { count });
    }
    return t('settings.projects.summaryEmpty');
  })();

  const groups: SettingsGroupDef[] = [
    {
      id: 'core',
      labelKey: 'settings.group.core',
      rows: [
        {
          route: '/settings/assistant',
          title: t('settings.assistant.title'),
          icon: Sparkle,
          ...(assistantSubtitle ? { subtitle: assistantSubtitle } : {}),
        },
        {
          route: '/settings/workers',
          title: t('settings.workers.title'),
          icon: TerminalWindow,
          ...(readyWorkers.length > 0
            ? { subtitle: t('settings.workers.readySummary', { names: readyWorkers.join('、') }) }
            : settings?.workers.runtime
              ? { subtitle: settings.workers.runtime }
              : {}),
        },
        {
          route: '/settings/projects',
          title: t('settings.nav.projects'),
          icon: Folders,
          ...(projectsSubtitle ? { subtitle: projectsSubtitle } : {}),
        },
        {
          route: '/settings/approvals',
          title: t('settings.nav.approvals'),
          icon: ShieldCheck,
          ...(settings ? { subtitle: t(`settings.mode.${settings.approvals.mode}`) } : {}),
        },
      ],
    },
    {
      id: 'extensions',
      labelKey: 'settings.group.extensions',
      rows: [
        {
          route: '/routines',
          title: t('settings.nav.routines'),
          icon: Repeat,
          ...(state.routines
            ? {
                subtitle: t('settings.routines.summary', {
                  count: state.routines.filter((r) => r.enabled).length,
                }),
              }
            : {}),
        },
        {
          route: '/settings/plugins',
          title: t('settings.plugins.title'),
          icon: Plug,
          ...(settings
            ? {
                subtitle: t('settings.plugins.enabledCount', {
                  count: settings.plugins.filter((p) => p.on).length,
                }),
              }
            : {}),
        },
        {
          route: '/settings/skills',
          title: t('settings.skills.title'),
          icon: BookOpenText,
        },
        {
          route: '/settings/memory',
          title: t('settings.memory.title'),
          icon: Brain,
        },
      ],
    },
    {
      id: 'system',
      labelKey: 'settings.group.system',
      rows: [
        {
          route: '/settings/general',
          title: t('settings.nav.general'),
          icon: SlidersHorizontal,
          subtitle: t('settings.appearance.summary', {
            theme: t(`settings.appearance.theme.${appearance.theme}`),
            fontSize: t(`settings.appearance.fontSize.${appearance.fontSize}`),
          }),
        },
        {
          route: '/settings/devices',
          title: t('settings.devices.title'),
          icon: Devices,
          ...(settings
            ? {
                subtitle: t('settings.devices.summary', { count: settings.devices.devices.length }),
              }
            : {}),
        },
        {
          route: '/settings/audit',
          title: t('settings.audit.title'),
          icon: ClockCounterClockwise,
        },
        {
          route: '/settings/usage',
          title: t('settings.usage.title'),
          icon: ChartBar,
        },
      ],
    },
  ];

  return (
    <>
      <ScrollView
        ref={scrollRef}
        style={[styles.flex1, { backgroundColor: theme.color['surface.grouped'] }]}
        contentContainerStyle={{
          padding: theme.space['4'],
          paddingBottom: Math.max(insets.bottom, theme.space['4']) + theme.space['4'],
          gap: theme.space['4'],
        }}
        refreshControl={
          <RefreshControl
            refreshing={connection === 'connecting' && settings !== undefined}
            onRefresh={reconnect}
            tintColor={theme.color.accent}
          />
        }
      >
        <Text
          accessibilityRole="header"
          style={[
            textStyle(theme, 'display', 'semibold'),
            { color: theme.color['text.primary'], paddingHorizontal: theme.space['1'] },
          ]}
        >
          {t('nav.settings')}
        </Text>

        {connection === 'reconnecting' && (
          <OfflineBanner
            message={t(settings === undefined ? 'needsYou.readOffline' : 'needsYou.offline')}
          />
        )}

        {!settings ? (
          <SkeletonRows count={5} />
        ) : (
          groups.map((group) => (
            <View key={group.id} style={{ gap: theme.space['2'] }}>
              <Text
                accessibilityRole="header"
                style={[
                  textStyle(theme, 'caption', 'medium'),
                  { color: theme.color['text.muted'], paddingHorizontal: theme.space['1'] },
                ]}
              >
                {t(group.labelKey)}
              </Text>
              <Card style={styles.borderlessCard}>
                {group.rows.map((row, idx) => {
                  const Icon = row.icon;
                  return (
                    <RowLink
                      key={row.route}
                      leading={<Icon size={20} color={theme.color['text.secondary']} />}
                      title={row.title}
                      description={row.subtitle}
                      onPress={() => router.push(row.route)}
                      style={{
                        minHeight: 60,
                        borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                        borderTopColor: theme.color.line,
                      }}
                    />
                  );
                })}
              </Card>
            </View>
          ))
        )}

        <View style={{ gap: theme.space['2'] }}>
          <Text
            accessibilityRole="header"
            style={[
              textStyle(theme, 'caption', 'medium'),
              { color: theme.color['text.muted'], paddingHorizontal: theme.space['1'] },
            ]}
          >
            {t('settings.group.app')}
          </Text>
          <Card style={styles.borderlessCard}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: !updatesSupported() || updateBusy, busy: updateBusy }}
              disabled={!updatesSupported() || updateBusy}
              onPress={() => {
                if (updateStatus === 'updated') void applyUpdate();
                else void checkForUpdate();
              }}
              style={({ pressed }) => [
                styles.row,
                {
                  minHeight: theme.size.touch,
                  padding: theme.space['4'],
                  gap: theme.space['3'],
                  opacity: updateBusy ? 0.65 : 1,
                  backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
                },
              ]}
            >
              <SpinningIcon spinning={updateBusy}>
                <ArrowsClockwise
                  size={20}
                  color={
                    updateStatus === 'updated' || updateBusy
                      ? theme.color.accent
                      : theme.color['text.secondary']
                  }
                />
              </SpinningIcon>
              <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                <View
                  style={[
                    styles.row,
                    {
                      flexWrap: 'wrap',
                      justifyContent: 'space-between',
                      columnGap: theme.space['2'],
                      rowGap: theme.space['1'],
                    },
                  ]}
                >
                  <Text
                    style={[
                      textStyle(theme, 'body', 'medium'),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {t('mobile.updates.title')}
                  </Text>
                  <Text
                    accessibilityLabel={t('mobile.updates.version', { version: versionLabel })}
                    numberOfLines={1}
                    style={[monoStyle(theme, 'caption'), { color: theme.color['text.muted'] }]}
                  >
                    {versionLabel}
                  </Text>
                </View>
                <Text
                  numberOfLines={1}
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    {
                      color:
                        updateStatus === 'updated'
                          ? theme.color.accent
                          : updateStatus === 'error'
                            ? theme.color['status.failed']
                            : theme.color['text.muted'],
                    },
                  ]}
                >
                  {updateSubtitle}
                </Text>
              </View>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              onPress={() => setConfirmRePair(true)}
              style={({ pressed }) => [
                styles.row,
                {
                  minHeight: theme.size.touch,
                  padding: theme.space['4'],
                  gap: theme.space['3'],
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderTopColor: theme.color.line,
                  backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
                },
              ]}
            >
              <SignOut size={20} color={theme.color['status.failed']} />
              <Text
                style={[
                  textStyle(theme, 'body', 'medium'),
                  { color: theme.color['status.failed'] },
                ]}
              >
                {t('mobile.menu.rePair')}
              </Text>
            </Pressable>
          </Card>
        </View>
      </ScrollView>

      <BottomSheet
        open={confirmRePair}
        onClose={() => setConfirmRePair(false)}
        title={t('mobile.menu.rePair')}
      >
        <Text
          style={[
            textStyle(theme, 'secondary', 'regular'),
            { color: theme.color['text.secondary'], paddingBottom: theme.space['2'] },
          ]}
        >
          {t('mobile.menu.rePairConfirmBody')}
        </Text>
        <View style={[styles.row, { gap: theme.space['2'] }]}>
          <Button
            variant="danger"
            style={styles.flex1}
            onPress={() => {
              setConfirmRePair(false);
              void signOut(false);
            }}
          >
            {t('mobile.menu.rePair')}
          </Button>
          <Button variant="ghost" onPress={() => setConfirmRePair(false)}>
            {t('common.cancel')}
          </Button>
        </View>
      </BottomSheet>
    </>
  );
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  borderlessCard: {
    borderWidth: 0,
    overflow: 'hidden',
  },
});
