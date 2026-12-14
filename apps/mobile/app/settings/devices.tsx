// Settings → Devices: remote connections (Tailscale / Cloudflare), paired devices list with revoke,
// and allowing/denying a waiting device pairing (PRODUCT 6).
import { relativeTime } from '@quokka/client-core';
import type { Device } from '@quokka/protocol';
import { t, type StringKey } from '@quokka/strings';
import { File, Paths } from 'expo-file-system';
import { Stack } from 'expo-router';
import { DeviceMobile, Globe } from 'phosphor-react-native';
import { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Alert,
  BottomSheet,
  Button,
  Card,
  MetaLine,
  OfflineBanner,
  SkeletonRows,
  Switch,
  WorkingRing,
} from '../../src/components/ui.tsx';
import { useNow, useQuokka } from '../../src/state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../../src/theme/index.tsx';

const NIGHT_HOLD_FILE = 'quokka-night-hold-v1.json';

function nightHoldFile(): File {
  return new File(Paths.document, NIGHT_HOLD_FILE);
}

async function loadNightHold(): Promise<boolean> {
  try {
    const file = nightHoldFile();
    if (!file.exists) return true;
    const parsed = JSON.parse(await file.text()) as { holdAtNight?: unknown };
    return typeof parsed.holdAtNight === 'boolean' ? parsed.holdAtNight : true;
  } catch {
    return true;
  }
}

function saveNightHold(value: boolean): void {
  try {
    nightHoldFile().write(JSON.stringify({ holdAtNight: value }));
  } catch {
    // Non-fatal: preference still applies for the current session.
  }
}

const VIA_LABELS: Record<string, Extract<StringKey, `settings.devices.via.${string}`>> = {
  tailscale: 'settings.devices.via.tailscale',
  cloudflare: 'settings.devices.via.cloudflare',
  local: 'settings.devices.via.local',
  remote: 'settings.devices.via.remote',
};

export default function DevicesSettingsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const now = useNow(30_000);
  const { client, state } = useQuokka();
  const setup = state.settings?.devices;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [removing, setRemoving] = useState<Device | undefined>();
  const [holdAtNight, setHoldAtNight] = useState(true);

  useEffect(() => {
    let active = true;
    void loadNightHold().then((val) => {
      if (active) setHoldAtNight(val);
    });
    return () => {
      active = false;
    };
  }, []);

  const toggleHoldAtNight = (next: boolean) => {
    setHoldAtNight(next);
    saveNightHold(next);
  };

  const run = async (
    work: () => Promise<{ ok: true } | { ok: false; status: number; message?: string }>,
  ) => {
    setBusy(true);
    setError(undefined);
    const res = await work();
    setBusy(false);
    if (!res.ok)
      setError(res.status === 0 ? t('needsYou.actOffline') : (res.message ?? t('settings.failed')));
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
          {t('settings.devices.title')}
        </Text>

        {state.connection === 'reconnecting' && (
          <OfflineBanner
            message={t(state.items === undefined ? 'needsYou.readOffline' : 'needsYou.offline')}
          />
        )}

        {!setup ? (
          <SkeletonRows count={3} />
        ) : (
          <>
            {setup.pairing?.status === 'waiting' && client && (
              <Card accentBorder style={{ padding: theme.space['4'], gap: theme.space['3'] }}>
                <Text
                  style={[
                    textStyle(theme, 'body', 'medium'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('settings.devices.wantsToJoin', {
                    name: setup.pairing.deviceName ?? t('settings.devices.unnamed'),
                  })}
                </Text>
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {t('settings.devices.allowBody')}
                </Text>
                <View style={[styles.row, { gap: theme.space['2'] }]}>
                  <Button
                    variant="primary"
                    disabled={busy}
                    style={styles.flex1}
                    onPress={() => void run(() => client.decidePairing(true))}
                  >
                    {t('settings.devices.allow')}
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onPress={() => void run(() => client.decidePairing(false))}
                  >
                    {t('settings.devices.deny')}
                  </Button>
                </View>
              </Card>
            )}

            <View style={{ gap: theme.space['2'] }}>
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['text.secondary'], paddingHorizontal: theme.space['1'] },
                ]}
              >
                {t('settings.devices.remote')}
              </Text>
              <View style={{ gap: theme.space['3'] }}>
                {setup.connections.map((conn) => {
                  const canToggleTailscale =
                    conn.name === 'tailscale' &&
                    client !== undefined &&
                    (conn.status === 'on' || conn.status === 'off' || conn.status === 'failed');
                  return (
                    <Card
                      key={conn.name}
                      style={[
                        styles.borderlessCard,
                        { padding: theme.space['4'], gap: theme.space['2'] },
                      ]}
                    >
                      <View style={[styles.row, { gap: theme.space['3'] }]}>
                        <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                          <Text
                            style={[
                              textStyle(theme, 'body', 'medium'),
                              { color: theme.color['text.primary'] },
                            ]}
                          >
                            {t(
                              conn.name === 'cloudflare'
                                ? 'settings.devices.cloudflare'
                                : 'settings.devices.tailscale',
                            )}
                          </Text>
                          <View style={[styles.row, { gap: theme.space['2'] }]}>
                            {conn.status === 'busy' && (
                              <WorkingRing size={10} borderWidth={1.5} color={theme.color.accent} />
                            )}
                            <Text
                              style={[
                                textStyle(theme, 'secondary', 'regular'),
                                styles.flex1,
                                { color: theme.color['text.secondary'] },
                              ]}
                            >
                              {conn.name === 'cloudflare'
                                ? t(
                                    `settings.devices.cloudflare.status.${conn.status === 'noHttps' || conn.status === 'busy' ? 'failed' : conn.status}`,
                                  )
                                : t(`settings.devices.status.${conn.status}`)}
                            </Text>
                          </View>
                        </View>
                        {canToggleTailscale && (
                          <Button
                            variant="secondary"
                            loading={busy}
                            loadingLabel={t(
                              conn.status === 'on' ? 'common.disabling' : 'common.enabling',
                            )}
                            onPress={() =>
                              void run(() => client.setConnection(conn.name, conn.status !== 'on'))
                            }
                          >
                            {t(
                              conn.status === 'on'
                                ? 'settings.devices.turnOff'
                                : 'settings.devices.turnOn',
                            )}
                          </Button>
                        )}
                      </View>
                      {conn.url && (
                        <Text
                          selectable
                          style={[
                            monoStyle(theme, 'caption'),
                            { color: theme.color['text.primary'] },
                          ]}
                        >
                          {conn.url}
                        </Text>
                      )}
                      {conn.public && (
                        <View
                          style={[
                            styles.topRow,
                            {
                              gap: theme.space['2'],
                              backgroundColor: theme.color['status.needsYou.soft'],
                              borderRadius: theme.radius.mark,
                              padding: theme.space['2'],
                            },
                          ]}
                        >
                          <Globe size={16} color={theme.color['status.needsYou']} />
                          <Text
                            style={[
                              textStyle(theme, 'caption', 'regular'),
                              styles.flex1,
                              { color: theme.color['text.primary'] },
                            ]}
                          >
                            {t(
                              conn.name === 'cloudflare'
                                ? 'settings.devices.cloudflare.warning'
                                : 'settings.devices.public',
                            )}
                          </Text>
                        </View>
                      )}
                    </Card>
                  );
                })}
              </View>
            </View>

            <View style={{ gap: theme.space['2'] }}>
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['text.secondary'], paddingHorizontal: theme.space['1'] },
                ]}
              >
                {t('settings.devices.paired')}
              </Text>
              <Card style={styles.borderlessCard}>
                {setup.devices.length === 0 ? (
                  <View style={{ padding: theme.space['4'] }}>
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        { color: theme.color['text.muted'] },
                      ]}
                    >
                      {t('settings.devices.empty')}
                    </Text>
                  </View>
                ) : (
                  setup.devices.map((device, idx) => {
                    const self = device.id === setup.thisDevice;
                    const viaKey = device.lastVia ? VIA_LABELS[device.lastVia] : undefined;
                    const seen = device.lastSeenAt
                      ? t('settings.devices.seen', { when: relativeTime(device.lastSeenAt, now) })
                      : t('settings.devices.neverSeen');
                    return (
                      <View
                        key={device.id}
                        style={[
                          styles.topRow,
                          {
                            padding: theme.space['4'],
                            gap: theme.space['3'],
                            borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                            borderTopColor: theme.color.line,
                          },
                        ]}
                      >
                        <View style={{ marginTop: 2 }}>
                          <DeviceMobile size={20} color={theme.color['text.secondary']} />
                        </View>
                        <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                          <View style={[styles.row, { gap: theme.space['2'], flexWrap: 'wrap' }]}>
                            <Text
                              numberOfLines={2}
                              style={[
                                textStyle(theme, 'body', 'medium'),
                                { color: theme.color['text.primary'] },
                              ]}
                            >
                              {device.name}
                            </Text>
                            {self && (
                              <Text
                                style={[
                                  textStyle(theme, 'caption', 'regular'),
                                  {
                                    backgroundColor: theme.color['surface.sunken'],
                                    color: theme.color['text.secondary'],
                                    paddingHorizontal: theme.space['2'],
                                    borderRadius: theme.radius.mark,
                                  },
                                ]}
                              >
                                {t('settings.devices.thisDevice')}
                              </Text>
                            )}
                          </View>
                          <MetaLine
                            items={[
                              t(`settings.devices.kind.${device.kind}`),
                              viaKey && t(viaKey),
                              seen,
                            ]}
                          />
                        </View>
                        <Button
                          variant="danger"
                          disabled={busy}
                          onPress={() => setRemoving(device)}
                        >
                          {t('settings.devices.remove')}
                        </Button>
                      </View>
                    );
                  })
                )}

                <View
                  style={[
                    styles.row,
                    {
                      padding: theme.space['4'],
                      gap: theme.space['3'],
                      borderTopWidth: StyleSheet.hairlineWidth,
                      borderTopColor: theme.color.line,
                    },
                  ]}
                >
                  <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                    <Text
                      style={[
                        textStyle(theme, 'body', 'medium'),
                        { color: theme.color['text.primary'] },
                      ]}
                    >
                      {t('settings.devices.holdAtNight')}
                    </Text>
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {t('settings.devices.holdAtNightBody')}
                    </Text>
                  </View>
                  <Switch
                    checked={holdAtNight}
                    onCheckedChange={toggleHoldAtNight}
                    accessibilityLabel={t('settings.devices.holdAtNight')}
                  />
                </View>
              </Card>

              <Text
                style={[
                  textStyle(theme, 'caption', 'regular'),
                  { color: theme.color['text.muted'], paddingHorizontal: theme.space['1'] },
                ]}
              >
                {t('settings.devices.pushNote')}
              </Text>
            </View>
          </>
        )}

        <Alert message={error} />
      </ScrollView>

      <BottomSheet
        open={Boolean(removing)}
        onClose={() => setRemoving(undefined)}
        title={removing ? t('settings.devices.removeConfirmTitle', { name: removing.name }) : ''}
      >
        {removing && (
          <View style={{ gap: theme.space['3'] }}>
            <Text
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {removing.id === setup?.thisDevice
                ? t('settings.devices.removeSelfConfirmBody')
                : t('settings.devices.removeConfirmBody')}
            </Text>
            <View style={[styles.row, { gap: theme.space['2'] }]}>
              <Button
                variant="danger"
                disabled={busy}
                style={styles.flex1}
                onPress={() => {
                  if (!client) return;
                  void run(() => client.removeDevice(removing.id)).then(() =>
                    setRemoving(undefined),
                  );
                }}
              >
                {t('settings.devices.remove')}
              </Button>
              <Button variant="ghost" onPress={() => setRemoving(undefined)}>
                {t('common.cancel')}
              </Button>
            </View>
          </View>
        )}
      </BottomSheet>
    </>
  );
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
    minWidth: 0,
  },
  borderlessCard: {
    borderWidth: 0,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
});
