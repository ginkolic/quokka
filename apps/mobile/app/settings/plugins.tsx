// Settings → Plugins: toggle plugins on/off, dynamic config fields (secrets write-only), one-step
// setup via browser, binding codes, and adding/removing custom remote MCP servers (PRODUCT 7).
import type { PluginState } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { Stack } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { CaretDown } from 'phosphor-react-native';
import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Alert,
  BottomSheet,
  Button,
  Card,
  OfflineBanner,
  SkeletonRows,
  Switch,
} from '../../src/components/ui.tsx';
import { useQuokka } from '../../src/state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../../src/theme/index.tsx';

function PluginCard({ plugin, divider }: { plugin: PluginState; divider: boolean }) {
  const theme = useTheme();
  const { client } = useQuokka();
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [confirmOff, setConfirmOff] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [fieldValues, setFieldValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      (plugin.fields ?? []).map((f) => [f.key, f.kind === 'secret' ? '' : (f.value ?? '')]),
    ),
  );

  const toggle = async (on: boolean) => {
    if (!client) return;
    setBusy(true);
    setError(undefined);
    const res = await client.setPlugin(plugin.id, on);
    setBusy(false);
    setConfirmOff(false);
    if (!res.ok)
      setError(
        res.status === 0 ? t('needsYou.actOffline') : (res.message ?? t('settings.plugins.failed')),
      );
  };

  return (
    <View
      style={{
        padding: theme.space['4'],
        gap: theme.space['3'],
        borderTopWidth: divider ? StyleSheet.hairlineWidth : 0,
        borderTopColor: theme.color.line,
      }}
    >
      <View style={[styles.row, { gap: theme.space['3'] }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((v) => !v)}
          style={[
            styles.flex1,
            { gap: theme.space['1'], minHeight: theme.size.touch, justifyContent: 'center' },
          ]}
        >
          <View style={[styles.row, { gap: theme.space['2'] }]}>
            <Text
              numberOfLines={expanded ? undefined : 1}
              style={[
                textStyle(theme, 'body', 'medium'),
                { flexShrink: 1, color: theme.color['text.primary'] },
              ]}
            >
              {plugin.name}
            </Text>
            <View style={expanded ? styles.rotated : undefined}>
              <CaretDown size={16} color={theme.color['text.muted']} />
            </View>
          </View>
          <Text
            numberOfLines={expanded ? undefined : 2}
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {plugin.summary}
          </Text>
          {plugin.health?.detail && (
            <Text
              numberOfLines={expanded ? undefined : 2}
              style={[
                textStyle(theme, 'caption', 'regular'),
                {
                  color:
                    plugin.health.status === 'error'
                      ? theme.color['status.failed']
                      : theme.color['text.muted'],
                },
              ]}
            >
              {plugin.health.detail}
            </Text>
          )}
        </Pressable>
        {/* A plugin's on/off is a switch (DESIGN 10); turning one off still asks first. */}
        <Switch
          checked={plugin.on}
          disabled={busy}
          accessibilityLabel={plugin.name}
          onCheckedChange={(next) => {
            if (next) void toggle(true);
            else setConfirmOff(true);
          }}
        />
      </View>

      {expanded && (
        <View style={{ gap: theme.space['3'], paddingTop: theme.space['1'] }}>
          {plugin.services.length > 0 && (
            <Text
              style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
            >
              {`${t('settings.plugins.reaches')} · ${plugin.services.join(', ')}`}
            </Text>
          )}

          {plugin.setup && (
            <View style={{ gap: theme.space['2'] }}>
              {plugin.setup.url ? (
                <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
                  <Button
                    variant="primary"
                    onPress={() => void WebBrowser.openBrowserAsync(plugin.setup!.url!)}
                  >
                    {t(
                      plugin.setup.mode === 'browser'
                        ? 'settings.plugins.setupOpenBrowser'
                        : 'settings.plugins.setupOpen',
                    )}
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={busy}
                    onPress={() => {
                      if (!client) return;
                      setBusy(true);
                      void client.cancelPluginSetup(plugin.id).then(() => setBusy(false));
                    }}
                  >
                    {t('settings.plugins.setupCancel')}
                  </Button>
                </View>
              ) : (
                <View style={styles.selfStart}>
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onPress={() => {
                      if (!client) return;
                      setBusy(true);
                      void client.startPluginSetup(plugin.id).then((res) => {
                        setBusy(false);
                        if (!res.ok) setError(res.message ?? t('settings.plugins.failed'));
                      });
                    }}
                  >
                    {plugin.setup.label}
                  </Button>
                </View>
              )}
              {plugin.setup.failed && <Alert message={plugin.setup.failed} />}
            </View>
          )}

          {plugin.fields && plugin.fields.length > 0 && (
            <View style={{ gap: theme.space['3'] }}>
              {plugin.fields.map((field) => (
                <View key={field.key} style={{ gap: theme.space['1'] }}>
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'medium'),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {field.label}
                  </Text>
                  {field.kind === 'choice' && field.options ? (
                    <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
                      {field.options.map((opt) => {
                        const selected =
                          (fieldValues[field.key] || field.options![0]?.value) === opt.value;
                        return (
                          <Button
                            key={opt.value}
                            variant={selected ? 'primary' : 'secondary'}
                            onPress={() =>
                              setFieldValues((prev) => ({ ...prev, [field.key]: opt.value }))
                            }
                          >
                            {opt.label}
                          </Button>
                        );
                      })}
                    </View>
                  ) : (
                    <TextInput
                      value={fieldValues[field.key] ?? ''}
                      onChangeText={(val) =>
                        setFieldValues((prev) => ({ ...prev, [field.key]: val }))
                      }
                      secureTextEntry={field.kind === 'secret'}
                      autoCapitalize="none"
                      autoCorrect={false}
                      placeholder={
                        field.kind === 'secret' && field.set
                          ? t('settings.plugins.secretKept')
                          : (field.hint ?? '')
                      }
                      placeholderTextColor={theme.color['text.muted']}
                      style={[
                        monoStyle(theme, 'secondary'),
                        {
                          minHeight: theme.size.touch,
                          color: theme.color['text.primary'],
                          backgroundColor: theme.color['surface.page'],
                          borderColor: theme.color.line,
                          borderWidth: StyleSheet.hairlineWidth,
                          borderRadius: theme.radius.button,
                          paddingHorizontal: theme.space['3'],
                        },
                      ]}
                    />
                  )}
                </View>
              ))}
              <View style={styles.selfStart}>
                <Button
                  variant="secondary"
                  disabled={busy}
                  onPress={() => {
                    if (!client) return;
                    setBusy(true);
                    setError(undefined);
                    void client.setPluginConfig(plugin.id, fieldValues).then((res) => {
                      setBusy(false);
                      if (!res.ok)
                        setError(
                          res.status === 0
                            ? t('needsYou.actOffline')
                            : (res.message ?? t('settings.failed')),
                        );
                    });
                  }}
                >
                  {t('settings.plugins.save')}
                </Button>
              </View>
            </View>
          )}

          {plugin.binding && (
            <View style={{ gap: theme.space['2'] }}>
              <Text
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {plugin.binding.bound
                  ? t('settings.plugins.boundTo', { who: plugin.binding.bound })
                  : t('settings.plugins.notBound')}
              </Text>
              {plugin.binding.code && (
                <Text
                  selectable
                  style={[monoStyle(theme, 'title'), { color: theme.color['text.primary'] }]}
                >
                  {plugin.binding.code}
                </Text>
              )}
              <View style={[styles.row, { gap: theme.space['2'] }]}>
                {plugin.on && (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onPress={() => {
                      if (!client) return;
                      setBusy(true);
                      void client.openPluginBinding(plugin.id).then(() => setBusy(false));
                    }}
                  >
                    {plugin.binding.code
                      ? t('settings.plugins.newCode')
                      : t('settings.plugins.openCode')}
                  </Button>
                )}
                {plugin.binding.bound && (
                  <Button
                    variant="ghost"
                    disabled={busy}
                    onPress={() => {
                      if (!client) return;
                      setBusy(true);
                      void client.removePluginBinding(plugin.id).then(() => setBusy(false));
                    }}
                  >
                    {t('settings.plugins.unbind')}
                  </Button>
                )}
              </View>
            </View>
          )}

          {plugin.removable && (
            <View style={styles.selfStart}>
              <Button variant="danger" disabled={busy} onPress={() => setConfirmRemove(true)}>
                {t('settings.plugins.remove')}
              </Button>
            </View>
          )}
        </View>
      )}

      <Alert message={error} />

      <BottomSheet
        open={confirmOff}
        onClose={() => setConfirmOff(false)}
        title={t('settings.op.pluginOff', { name: plugin.name })}
      >
        <View style={{ gap: theme.space['3'] }}>
          <Text
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {t('settings.plugins.offNote')}
          </Text>
          <View style={[styles.row, { gap: theme.space['2'] }]}>
            <Button
              variant="danger"
              disabled={busy}
              style={styles.flex1}
              onPress={() => void toggle(false)}
            >
              {t('settings.plugins.turnOff')}
            </Button>
            <Button variant="ghost" onPress={() => setConfirmOff(false)}>
              {t('common.cancel')}
            </Button>
          </View>
        </View>
      </BottomSheet>

      <BottomSheet
        open={confirmRemove}
        onClose={() => setConfirmRemove(false)}
        title={t('settings.plugins.removeConfirmTitle', { name: plugin.name })}
      >
        <View style={{ gap: theme.space['3'] }}>
          <Text
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {t('settings.plugins.removeConfirmBody')}
          </Text>
          <View style={[styles.row, { gap: theme.space['2'] }]}>
            <Button
              variant="danger"
              disabled={busy}
              style={styles.flex1}
              onPress={() => {
                if (!client) return;
                setBusy(true);
                void client.removePlugin(plugin.id).then((res) => {
                  setBusy(false);
                  setConfirmRemove(false);
                  if (!res.ok) setError(res.message ?? t('settings.plugins.failed'));
                });
              }}
            >
              {t('settings.plugins.remove')}
            </Button>
            <Button variant="ghost" onPress={() => setConfirmRemove(false)}>
              {t('common.cancel')}
            </Button>
          </View>
        </View>
      </BottomSheet>
    </View>
  );
}

export default function PluginsSettingsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { client, state } = useQuokka();
  const plugins = state.settings?.plugins;

  const [addOpen, setAddOpen] = useState(false);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [auth, setAuth] = useState<'oauth' | 'bearer' | 'none'>('oauth');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>();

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
        keyboardShouldPersistTaps="handled"
      >
        <Text
          accessibilityRole="header"
          style={[textStyle(theme, 'display', 'semibold'), { color: theme.color['text.primary'] }]}
        >
          {t('settings.plugins.title')}
        </Text>

        {state.connection === 'reconnecting' && <OfflineBanner message={t('needsYou.offline')} />}

        {!plugins ? (
          <SkeletonRows count={4} />
        ) : (
          <>
            <Card style={styles.borderlessCard}>
              {/* One flat list, so a row keeps its open fold when it changes group. */}
              {[true, false].flatMap((on) => {
                const group = plugins.filter((plugin) => plugin.on === on);
                if (group.length === 0) return [];
                return [
                  <Text
                    key={on ? ':on' : ':off'}
                    style={[
                      textStyle(theme, 'caption', 'medium'),
                      {
                        color: theme.color['text.muted'],
                        backgroundColor: theme.color['surface.sunken'],
                        paddingHorizontal: theme.space['4'],
                        paddingVertical: theme.space['2'],
                      },
                    ]}
                  >
                    {t(on ? 'settings.plugins.on' : 'settings.plugins.off')}
                  </Text>,
                  ...group.map((plugin) => <PluginCard key={plugin.id} plugin={plugin} divider />),
                ];
              })}
            </Card>

            {!addOpen ? (
              <View style={styles.selfStart}>
                <Button variant="secondary" onPress={() => setAddOpen(true)}>
                  {t('settings.plugins.addCustom')}
                </Button>
              </View>
            ) : (
              <Card
                style={[
                  styles.borderlessCard,
                  { padding: theme.space['4'], gap: theme.space['3'] },
                ]}
              >
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    { color: theme.color['text.muted'] },
                  ]}
                >
                  {t('settings.plugins.customNote')}
                </Text>
                <TextInput
                  value={name}
                  onChangeText={setName}
                  maxLength={60}
                  placeholder={t('settings.plugins.customNamePlaceholder')}
                  placeholderTextColor={theme.color['text.muted']}
                  style={[
                    textStyle(theme, 'body', 'regular'),
                    {
                      minHeight: theme.size.touch,
                      color: theme.color['text.primary'],
                      backgroundColor: theme.color['surface.page'],
                      borderColor: theme.color.line,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderRadius: theme.radius.button,
                      paddingHorizontal: theme.space['3'],
                    },
                  ]}
                />
                <TextInput
                  value={url}
                  onChangeText={setUrl}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  placeholder={t('settings.plugins.customUrlPlaceholder')}
                  placeholderTextColor={theme.color['text.muted']}
                  style={[
                    monoStyle(theme, 'secondary'),
                    {
                      minHeight: theme.size.touch,
                      color: theme.color['text.primary'],
                      backgroundColor: theme.color['surface.page'],
                      borderColor: theme.color.line,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderRadius: theme.radius.button,
                      paddingHorizontal: theme.space['3'],
                    },
                  ]}
                />
                <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
                  {(['oauth', 'bearer', 'none'] as const).map((mode) => (
                    <Button
                      key={mode}
                      variant={auth === mode ? 'primary' : 'secondary'}
                      onPress={() => setAuth(mode)}
                    >
                      {t(
                        mode === 'oauth'
                          ? 'settings.plugins.customAuthOAuth'
                          : mode === 'bearer'
                            ? 'settings.plugins.customAuthBearer'
                            : 'settings.plugins.customAuthNone',
                      )}
                    </Button>
                  ))}
                </View>
                <Alert message={error} />
                <View style={[styles.row, { gap: theme.space['2'] }]}>
                  <Button
                    variant="primary"
                    disabled={saving || !name.trim() || !url.trim()}
                    onPress={() => {
                      if (!client) return;
                      setSaving(true);
                      setError(undefined);
                      void client.addCustomMcpPlugin({ name, url, auth }).then((res) => {
                        setSaving(false);
                        if (res.ok) {
                          setName('');
                          setUrl('');
                          setAuth('oauth');
                          setAddOpen(false);
                        } else {
                          setError(res.message ?? t('settings.failed'));
                        }
                      });
                    }}
                  >
                    {t('settings.plugins.customSubmit')}
                  </Button>
                  <Button variant="ghost" onPress={() => setAddOpen(false)}>
                    {t('common.cancel')}
                  </Button>
                </View>
              </Card>
            )}
          </>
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
  selfStart: {
    alignSelf: 'flex-start',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  wrapRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  rotated: {
    transform: [{ rotate: '180deg' }],
  },
});
