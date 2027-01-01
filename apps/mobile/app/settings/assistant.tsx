// Settings → Assistant: current model, saved models switch/delete, API key (write-only),
// subscription sign-in via browser, or OpenAI-compatible gateway (PRODUCT 4).
import type { ModelChoice, SavedModel, Settings, ThinkingLevel } from '@quokka/protocol';
import { t, type StringKey } from '@quokka/strings';
import { Stack, useLocalSearchParams } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { ArrowsClockwise, CheckCircle, Warning } from 'phosphor-react-native';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Alert,
  BottomSheet,
  Button,
  Card,
  OfflineBanner,
  SkeletonRows,
  SpinningIcon,
  Switch,
} from '../../src/components/ui.tsx';
import { useQuokka } from '../../src/state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../../src/theme/index.tsx';

type Auth = 'key' | 'subscription' | 'gateway';
const authOf = (entry: { auth?: string | undefined }): Auth =>
  entry.auth === 'subscription' || entry.auth === 'gateway' ? entry.auth : 'key';
const sameModel = (a: SavedModel, b: SavedModel) =>
  a.provider === b.provider && a.model === b.model && authOf(a) === authOf(b);

const SUB_NAMES: Record<string, `settings.assistant.sub.${string}` & StringKey> = {
  anthropic: 'settings.assistant.sub.anthropic',
  openai: 'settings.assistant.sub.openai',
  'github-copilot': 'settings.assistant.sub.githubCopilot',
  'kimi-coding': 'settings.assistant.sub.kimiCoding',
  xai: 'settings.assistant.sub.xai',
};
const GATEWAY_NAMES: Record<string, `settings.assistant.gateway.${string}` & StringKey> = {
  magpie: 'settings.assistant.gateway.magpie',
  ollama: 'settings.assistant.gateway.ollama',
  lmstudio: 'settings.assistant.gateway.lmstudio',
  custom: 'settings.assistant.gateway.custom',
};
const subName = (provider: string) => (SUB_NAMES[provider] ? t(SUB_NAMES[provider]!) : provider);
const gatewayName = (provider: string) =>
  GATEWAY_NAMES[provider] ? t(GATEWAY_NAMES[provider]!) : provider;
const gatewayUrlFor = (setup: Settings['assistant'] | undefined, provider: string): string =>
  setup?.gatewayUrls[provider] ??
  setup?.gateways.find((g) => g.id === provider)?.defaultBaseUrl ??
  '';

const DEFAULT_GATEWAY_THINKING: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high'];

export default function AssistantSettingsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{ from?: string | string[] }>();
  const fromParam = Array.isArray(params.from) ? params.from[0] : params.from;
  const backTitle =
    fromParam === 'chat'
      ? t('nav.chat')
      : fromParam === 'today'
        ? t('nav.today')
        : fromParam === 'routines'
          ? t('nav.routines')
          : t('nav.settings');
  const { client, state } = useQuokka();
  const setup = state.settings?.assistant;

  const configured = Boolean(setup?.provider && setup?.model);
  const [editing, setEditing] = useState(!configured);
  const [auth, setAuth] = useState<Auth>(setup ? authOf(setup) : 'key');
  const [provider, setProvider] = useState(setup?.provider ?? setup?.providers[0] ?? '');
  const [baseUrl, setBaseUrl] = useState(
    setup && authOf(setup) === 'gateway'
      ? (setup.baseUrl ?? gatewayUrlFor(setup, setup.provider ?? 'magpie'))
      : '',
  );
  const [model, setModel] = useState(setup?.model ?? '');
  const [thinking, setThinking] = useState<ThinkingLevel | undefined>(setup?.thinking);
  const [visionOverride, setVisionOverride] = useState<boolean | undefined>(undefined);
  const [key, setKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [choices, setChoices] = useState<ModelChoice[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelsError, setModelsError] = useState<string | undefined>();
  const [probeSeq, setProbeSeq] = useState(0);
  const [signInAnswer, setSignInAnswer] = useState('');
  const [subProvider, setSubProvider] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [forgetting, setForgetting] = useState<SavedModel | undefined>();
  const [fastModelSheetOpen, setFastModelSheetOpen] = useState(false);

  useEffect(() => {
    if (!setup) return;
    if (!editing && !configured) setEditing(true);
    if (setup.provider && !provider) {
      const nextAuth = authOf(setup);
      setAuth(nextAuth);
      setProvider(setup.provider);
      if (nextAuth === 'gateway') {
        setBaseUrl(setup.baseUrl ?? gatewayUrlFor(setup, setup.provider));
      }
    }
    if (setup.model && !model) setModel(setup.model);
    if (setup.subscriptions.length > 0 && !subProvider) {
      setSubProvider(setup.subscriptions[0] ?? '');
    }
  }, [setup, configured, editing, provider, model, subProvider]);

  const probeUrlRef = useRef(baseUrl);
  probeUrlRef.current = baseUrl;
  const probeKeyRef = useRef(key);
  probeKeyRef.current = key;

  useEffect(() => {
    if (!client || !provider) return;
    let active = true;
    setChoices([]);
    setModelsError(undefined);
    if (auth === 'gateway') {
      const targetUrl = probeUrlRef.current.trim() || gatewayUrlFor(setup, provider);
      if (!targetUrl) {
        setLoadingModels(false);
        return;
      }
      setLoadingModels(true);
      void client
        .modelChoices(provider, 'gateway', {
          baseUrl: targetUrl,
          ...(probeKeyRef.current.trim() ? { key: probeKeyRef.current.trim() } : {}),
        })
        .then((res) => {
          if (!active) return;
          setLoadingModels(false);
          if (res.ok) {
            setChoices(res.value);
            setModelsError(undefined);
          } else {
            setModelsError(
              res.status === 0 ? t('needsYou.actOffline') : (res.message ?? t('settings.failed')),
            );
          }
        });
      return () => {
        active = false;
      };
    }
    setLoadingModels(false);
    void client.modelChoices(provider, auth).then((res) => {
      if (active && res.ok) setChoices(res.value);
    });
    return () => {
      active = false;
    };
  }, [client, provider, auth, probeSeq]);

  const providers = setup
    ? auth === 'subscription'
      ? setup.subscriptions
      : auth === 'gateway'
        ? setup.gateways.map((g) => g.id)
        : setup.providers
    : [];
  const hasStoredKey = setup
    ? auth === 'gateway'
      ? setup.gatewayKeys.includes(provider)
      : setup.keys.includes(provider)
    : false;
  const needsKey = auth === 'key' && !hasStoredKey;
  const signedIn = setup ? setup.signedIn.includes(provider) : false;
  const selectedChoice = choices.find((c) => c.id === model.trim());
  const listedLevels = selectedChoice?.thinking ?? [];
  const levels =
    listedLevels.length > 0 ? listedLevels : auth === 'gateway' ? DEFAULT_GATEWAY_THINKING : [];
  const level = thinking && levels.includes(thinking) ? thinking : levels[0];
  const savedMatch = setup?.saved.find(
    (entry) =>
      authOf(entry) === auth && entry.provider === provider && entry.model === model.trim(),
  );
  const effectiveVision =
    visionOverride ??
    savedMatch?.vision ??
    selectedChoice?.vision ??
    (provider === setup?.provider && model.trim() === setup?.model ? setup?.vision : undefined) ??
    false;
  const signIn = setup?.signIn?.provider === provider ? setup.signIn : undefined;

  const filteredGatewayChoices = useMemo(() => {
    if (auth !== 'gateway' || choices.length === 0) return [];
    const q = model.trim().toLowerCase();
    const list = q
      ? choices.filter((c) => c.id.toLowerCase().includes(q) || c.name.toLowerCase().includes(q))
      : choices;
    return list.slice(0, 12);
  }, [auth, choices, model]);

  const save = async () => {
    if (!client || busy) return;
    if (auth === 'subscription' && !signedIn) {
      setError(t('settings.signIn.needed'));
      return;
    }
    setBusy(true);
    setError(undefined);
    const res = await client.setAssistant({
      provider,
      model: model.trim(),
      auth,
      ...(auth === 'gateway' && baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
      ...((auth === 'key' || auth === 'gateway') && key && !clearKey ? { key } : {}),
      ...(auth === 'gateway' && clearKey ? { clearKey: true } : {}),
      ...(level ? { thinking: level } : {}),
      ...(visionOverride !== undefined ? { vision: visionOverride } : {}),
    });
    setBusy(false);
    if (res.ok) {
      setKey('');
      setClearKey(false);
      setEditing(false);
    } else {
      setError(res.status === 0 ? t('needsYou.actOffline') : (res.message ?? t('settings.failed')));
    }
  };

  const labelFor = (entryAuth: Auth, entryProvider: string) =>
    entryAuth === 'subscription'
      ? t('settings.assistant.subscriptionOf', { name: subName(entryProvider) })
      : entryAuth === 'gateway'
        ? gatewayName(entryProvider)
        : entryProvider;

  const activeSubProvider = subProvider || setup?.subscriptions[0] || '';
  const activeSubSignedIn = Boolean(
    activeSubProvider && setup?.signedIn.includes(activeSubProvider),
  );
  const activeSubSignIn =
    setup?.signIn && (!activeSubProvider || setup.signIn.provider === activeSubProvider)
      ? setup.signIn
      : undefined;

  return (
    <>
      <Stack.Screen
        options={{
          headerShown: true,
          title: '',
          headerBackTitle: backTitle,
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
          {t('settings.assistant.title')}
        </Text>

        {state.connection === 'reconnecting' && (
          <OfflineBanner
            message={t(state.items === undefined ? 'needsYou.readOffline' : 'needsYou.offline')}
          />
        )}

        {!setup ? (
          <SkeletonRows count={3} />
        ) : !editing && configured ? (
          <>
            <Card style={styles.borderlessCard}>
              <View
                style={[
                  styles.row,
                  {
                    padding: theme.space['4'],
                    gap: theme.space['3'],
                    justifyContent: 'space-between',
                  },
                ]}
              >
                <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                  <Text
                    numberOfLines={2}
                    style={[monoStyle(theme, 'body'), { color: theme.color['text.primary'] }]}
                  >
                    {setup.model}
                  </Text>
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {setup.thinking
                      ? t('settings.assistant.summary', {
                          provider: labelFor(authOf(setup), setup.provider ?? ''),
                          thinking: t(`thinking.${setup.thinking}`),
                        })
                      : labelFor(authOf(setup), setup.provider ?? '')}
                  </Text>
                </View>
                <Button variant="secondary" onPress={() => setEditing(true)}>
                  {t('settings.assistant.change')}
                </Button>
              </View>

              {setup.saved
                .filter(
                  (entry) =>
                    !sameModel(entry, {
                      provider: setup.provider ?? '',
                      model: setup.model ?? '',
                      ...(setup.auth ? { auth: setup.auth } : {}),
                    }),
                )
                .map((entry) => {
                  const entryAuth = authOf(entry);
                  return (
                    <View
                      key={`${entryAuth}:${entry.provider}/${entry.model}`}
                      style={[
                        styles.row,
                        {
                          padding: theme.space['4'],
                          gap: theme.space['2'],
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: theme.color.line,
                        },
                      ]}
                    >
                      <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                        <Text
                          numberOfLines={2}
                          style={[
                            monoStyle(theme, 'secondary'),
                            { color: theme.color['text.primary'] },
                          ]}
                        >
                          {entry.model}
                        </Text>
                        <Text
                          style={[
                            textStyle(theme, 'caption', 'regular'),
                            { color: theme.color['text.muted'] },
                          ]}
                        >
                          {labelFor(entryAuth, entry.provider)}
                        </Text>
                      </View>
                      <Button
                        variant="secondary"
                        disabled={busy}
                        onPress={() => {
                          if (!client) return;
                          setBusy(true);
                          void client
                            .setAssistant({
                              provider: entry.provider,
                              model: entry.model,
                              auth: entryAuth,
                            })
                            .then((res) => {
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
                        {t('settings.assistant.use')}
                      </Button>
                      <Button variant="danger" disabled={busy} onPress={() => setForgetting(entry)}>
                        {t('settings.assistant.forget')}
                      </Button>
                    </View>
                  );
                })}

              <View
                style={{
                  paddingHorizontal: theme.space['4'],
                  paddingVertical: theme.space['3'],
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderTopColor: theme.color.line,
                }}
              >
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    { color: theme.color['text.muted'] },
                  ]}
                >
                  {t('settings.assistant.autoApprovalNote')}
                </Text>
              </View>
            </Card>

            <Card
              style={[styles.borderlessCard, { padding: theme.space['4'], gap: theme.space['3'] }]}
            >
              <View style={{ gap: theme.space['1'] }}>
                <Text
                  style={[
                    textStyle(theme, 'body', 'semibold'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('settings.assistant.fastModelTitle')}
                </Text>
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {t('settings.assistant.fastModelBody')}
                </Text>
              </View>
              {setup.saved.length > 1 || Boolean(setup.fastModel) ? (
                <View
                  style={[styles.row, { gap: theme.space['3'], justifyContent: 'space-between' }]}
                >
                  <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                    <Text
                      numberOfLines={2}
                      style={[
                        setup.fastModel
                          ? monoStyle(theme, 'secondary')
                          : textStyle(theme, 'body', 'medium'),
                        { color: theme.color['text.primary'] },
                      ]}
                    >
                      {setup.fastModel
                        ? setup.fastModel.model
                        : t('settings.assistant.fastModelFollow')}
                    </Text>
                    {setup.fastModel && (
                      <Text
                        style={[
                          textStyle(theme, 'caption', 'regular'),
                          { color: theme.color['text.muted'] },
                        ]}
                      >
                        {labelFor(authOf(setup.fastModel), setup.fastModel.provider)}
                      </Text>
                    )}
                  </View>
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onPress={() => setFastModelSheetOpen(true)}
                  >
                    {t('settings.assistant.change')}
                  </Button>
                </View>
              ) : (
                <View style={{ gap: theme.space['1'] }}>
                  <Text
                    style={[
                      textStyle(theme, 'body', 'medium'),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {t('settings.assistant.fastModelFollow')}
                  </Text>
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {t('settings.assistant.fastModelHint')}
                  </Text>
                </View>
              )}
            </Card>

            {setup.subscriptions.length > 0 && (
              <Card
                style={[
                  styles.borderlessCard,
                  { padding: theme.space['4'], gap: theme.space['3'] },
                ]}
              >
                <View style={{ gap: theme.space['1'] }}>
                  <Text
                    style={[
                      textStyle(theme, 'body', 'semibold'),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {t('settings.assistant.subSectionTitle')}
                  </Text>
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'regular'),
                      { color: theme.color['text.secondary'] },
                    ]}
                  >
                    {t('settings.assistant.subSectionBody')}
                  </Text>
                </View>

                {setup.subscriptions.length > 1 && (
                  <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
                    {setup.subscriptions.map((sub) => {
                      const selected = sub === activeSubProvider;
                      const isConnected = setup.signedIn.includes(sub);
                      return (
                        <Pressable
                          key={sub}
                          accessibilityRole="button"
                          onPress={() => setSubProvider(sub)}
                          style={{
                            minHeight: theme.size.touch,
                            justifyContent: 'center',
                            paddingHorizontal: theme.space['3'],
                            borderRadius: theme.radius.button,
                            backgroundColor: selected
                              ? theme.color['accent.soft']
                              : theme.color['surface.sunken'],
                          }}
                        >
                          <Text
                            style={[
                              textStyle(theme, 'secondary', selected ? 'medium' : 'regular'),
                              { color: theme.color['text.primary'] },
                            ]}
                          >
                            {isConnected
                              ? `${subName(sub)} · ${t('settings.assistant.subConnected')}`
                              : subName(sub)}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                )}

                <View
                  style={[
                    styles.topRow,
                    {
                      gap: theme.space['2'],
                      backgroundColor: theme.color['status.needsYou.soft'],
                      borderRadius: theme.radius.row,
                      padding: theme.space['3'],
                    },
                  ]}
                >
                  <Warning
                    size={16}
                    color={theme.color['status.needsYou']}
                    style={{ marginTop: 2 }}
                  />
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      styles.flex1,
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {t('settings.assistant.subRiskWarning')}
                  </Text>
                </View>

                {activeSubSignedIn ? (
                  <View style={[styles.row, { gap: theme.space['2'] }]}>
                    <CheckCircle size={16} color={theme.color['status.done']} />
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'medium'),
                        { color: theme.color['status.done'] },
                      ]}
                    >
                      {t('settings.signIn.signedIn', { name: subName(activeSubProvider) })}
                    </Text>
                  </View>
                ) : activeSubSignIn && activeSubSignIn.step !== 'failed' ? (
                  <View style={{ gap: theme.space['3'] }}>
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {t('settings.assistant.subWaiting')}
                    </Text>
                    {activeSubSignIn.url && (
                      <Button
                        variant="primary"
                        onPress={() => void WebBrowser.openBrowserAsync(activeSubSignIn.url!)}
                      >
                        {t('settings.signIn.openLink')}
                      </Button>
                    )}
                    {activeSubSignIn.code && (
                      <Text
                        selectable
                        style={[monoStyle(theme, 'title'), { color: theme.color['text.primary'] }]}
                      >
                        {activeSubSignIn.code}
                      </Text>
                    )}
                    {activeSubSignIn.question && (
                      <View style={{ gap: theme.space['2'] }}>
                        <TextInput
                          value={signInAnswer}
                          onChangeText={setSignInAnswer}
                          placeholder={activeSubSignIn.question.placeholder ?? ''}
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
                        <Button
                          variant="secondary"
                          disabled={busy || !signInAnswer.trim()}
                          onPress={() => {
                            if (!client) return;
                            setBusy(true);
                            void client.replySignIn(signInAnswer.trim()).then(() => {
                              setBusy(false);
                              setSignInAnswer('');
                            });
                          }}
                        >
                          {t('settings.signIn.submit')}
                        </Button>
                      </View>
                    )}
                    <View style={styles.selfStart}>
                      <Button
                        variant="ghost"
                        disabled={busy}
                        onPress={() => {
                          if (!client) return;
                          setBusy(true);
                          void client.cancelSignIn().then(() => setBusy(false));
                        }}
                      >
                        {t('settings.signIn.cancel')}
                      </Button>
                    </View>
                  </View>
                ) : (
                  <View style={styles.selfStart}>
                    <Button
                      variant="secondary"
                      disabled={busy || !activeSubProvider}
                      onPress={() => {
                        if (!client || !activeSubProvider) return;
                        setBusy(true);
                        setError(undefined);
                        void client.startSignIn(activeSubProvider).then((res) => {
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
                      {t('settings.assistant.subStartButton')}
                    </Button>
                  </View>
                )}
              </Card>
            )}
          </>
        ) : (
          <Card
            style={[styles.borderlessCard, { padding: theme.space['4'], gap: theme.space['4'] }]}
          >
            <View style={{ gap: theme.space['2'] }}>
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                {t('settings.assistant.auth')}
              </Text>
              <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
                {(['key', 'subscription', 'gateway'] as const).map((kind) => (
                  <Button
                    key={kind}
                    variant={auth === kind ? 'primary' : 'secondary'}
                    onPress={() => {
                      setAuth(kind);
                      const nextList =
                        kind === 'subscription'
                          ? setup.subscriptions
                          : kind === 'gateway'
                            ? setup.gateways.map((g) => g.id)
                            : setup.providers;
                      const nextProvider = nextList.includes(provider)
                        ? provider
                        : (nextList[0] ?? '');
                      if (nextProvider !== provider) {
                        setProvider(nextProvider);
                        setModel('');
                      }
                      if (kind === 'gateway') {
                        const nextUrl = gatewayUrlFor(setup, nextProvider);
                        probeUrlRef.current = nextUrl;
                        setBaseUrl(nextUrl);
                      }
                      setKey('');
                      setClearKey(false);
                      setError(undefined);
                      setModelsError(undefined);
                    }}
                  >
                    {t(
                      kind === 'key'
                        ? 'settings.assistant.authKey'
                        : kind === 'subscription'
                          ? 'settings.assistant.authSubscription'
                          : 'settings.assistant.authGateway',
                    )}
                  </Button>
                ))}
              </View>
            </View>

            <View style={{ gap: theme.space['2'] }}>
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                {auth === 'subscription'
                  ? t('settings.assistant.subscription')
                  : auth === 'gateway'
                    ? t('settings.assistant.gateway')
                    : t('settings.assistant.provider')}
              </Text>
              <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
                {providers.map((p) => (
                  <Pressable
                    key={p}
                    onPress={() => {
                      setProvider(p);
                      setModel('');
                      if (auth === 'gateway') {
                        const nextUrl = gatewayUrlFor(setup, p);
                        probeUrlRef.current = nextUrl;
                        setBaseUrl(nextUrl);
                      }
                      setKey('');
                      setClearKey(false);
                      setError(undefined);
                      setModelsError(undefined);
                    }}
                    style={{
                      minHeight: theme.size.touch,
                      justifyContent: 'center',
                      paddingHorizontal: theme.space['3'],
                      borderRadius: theme.radius.button,
                      backgroundColor:
                        provider === p ? theme.color['accent.soft'] : theme.color['surface.sunken'],
                    }}
                  >
                    <Text
                      style={[
                        textStyle(theme, 'secondary', provider === p ? 'medium' : 'regular'),
                        { color: theme.color['text.primary'] },
                      ]}
                    >
                      {auth === 'subscription'
                        ? subName(p)
                        : auth === 'gateway'
                          ? gatewayName(p)
                          : p}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>

            {auth === 'gateway' && (
              <View style={{ gap: theme.space['2'] }}>
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'medium'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('settings.assistant.gatewayUrl')}
                </Text>
                <View style={[styles.row, { gap: theme.space['2'] }]}>
                  <TextInput
                    value={baseUrl}
                    onChangeText={setBaseUrl}
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType="url"
                    placeholder={
                      provider === 'custom'
                        ? t('settings.assistant.gatewayUrlCustomPlaceholder')
                        : t('settings.assistant.gatewayUrlPlaceholder')
                    }
                    placeholderTextColor={theme.color['text.muted']}
                    style={[
                      monoStyle(theme, 'secondary'),
                      styles.flex1,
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
                  <Button
                    variant="secondary"
                    disabled={loadingModels || !baseUrl.trim()}
                    accessibilityLabel={t('settings.assistant.refreshModels')}
                    onPress={() => {
                      probeUrlRef.current = baseUrl;
                      probeKeyRef.current = key;
                      setProbeSeq((n) => n + 1);
                    }}
                  >
                    <SpinningIcon spinning={loadingModels}>
                      <ArrowsClockwise size={16} color={theme.color['text.primary']} />
                    </SpinningIcon>
                  </Button>
                </View>
              </View>
            )}

            <View style={{ gap: theme.space['2'] }}>
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                {t('settings.assistant.model')}
              </Text>
              <TextInput
                value={model}
                onChangeText={(next) => {
                  setModel(next);
                  setVisionOverride(undefined);
                }}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder={t('settings.assistant.modelPlaceholder')}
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
              {auth === 'gateway' &&
                (loadingModels ? (
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {t('settings.assistant.refreshingModels')}
                  </Text>
                ) : modelsError ? (
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      { color: theme.color['status.needsYou'] },
                    ]}
                  >
                    {modelsError}
                  </Text>
                ) : filteredGatewayChoices.length > 0 ? (
                  <View style={{ gap: theme.space['2'] }}>
                    <Text
                      style={[
                        textStyle(theme, 'caption', 'regular'),
                        { color: theme.color['text.muted'] },
                      ]}
                    >
                      {t('settings.assistant.gatewayModelsHint', { count: choices.length })}
                    </Text>
                    <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
                      {filteredGatewayChoices.map((choice) => {
                        const selected = model.trim() === choice.id;
                        return (
                          <Pressable
                            key={choice.id}
                            onPress={() => {
                              setModel(choice.id);
                              setVisionOverride(undefined);
                            }}
                            style={{
                              maxWidth: '100%',
                              minHeight: theme.size.touch,
                              justifyContent: 'center',
                              paddingHorizontal: theme.space['3'],
                              borderRadius: theme.radius.button,
                              backgroundColor: selected
                                ? theme.color['accent.soft']
                                : theme.color['surface.sunken'],
                            }}
                          >
                            <Text
                              numberOfLines={1}
                              ellipsizeMode="middle"
                              style={[
                                monoStyle(theme, 'caption'),
                                { maxWidth: '100%', color: theme.color['text.primary'] },
                              ]}
                            >
                              {choice.id}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                ) : (
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {t('settings.assistant.gatewayModelsManual')}
                  </Text>
                ))}
            </View>

            {levels.length > 1 && level && (
              <View style={{ gap: theme.space['2'] }}>
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'medium'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('settings.assistant.thinking')}
                </Text>
                <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
                  {levels.map((lv) => (
                    <Button
                      key={lv}
                      variant={level === lv ? 'primary' : 'secondary'}
                      onPress={() => setThinking(lv)}
                    >
                      {t(`thinking.${lv}`)}
                    </Button>
                  ))}
                </View>
              </View>
            )}

            {(auth === 'gateway' || model.trim().length > 0) && (
              <View
                style={[
                  styles.row,
                  {
                    justifyContent: 'space-between',
                    gap: theme.space['3'],
                    padding: theme.space['3'],
                    borderRadius: theme.radius.card,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: theme.color.line,
                    backgroundColor: theme.color['surface.sunken'],
                  },
                ]}
              >
                <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'medium'),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {t('settings.assistant.visionOverride')}
                  </Text>
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {t('settings.assistant.visionOverrideHint')}
                  </Text>
                </View>
                <Switch
                  checked={effectiveVision}
                  onCheckedChange={(checked) => setVisionOverride(checked)}
                  accessibilityLabel={t('settings.assistant.visionOverride')}
                />
              </View>
            )}

            {auth === 'subscription' ? (
              signedIn ? (
                <View style={[styles.row, { gap: theme.space['2'] }]}>
                  <CheckCircle size={16} color={theme.color['status.done']} />
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'regular'),
                      { color: theme.color['text.secondary'] },
                    ]}
                  >
                    {t('settings.signIn.signedIn', { name: subName(provider) })}
                  </Text>
                </View>
              ) : (
                <Card accentBorder style={{ padding: theme.space['3'], gap: theme.space['3'] }}>
                  <View style={[styles.topRow, { gap: theme.space['2'] }]}>
                    <Warning size={16} color={theme.color['status.needsYou']} />
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        styles.flex1,
                        { color: theme.color['text.primary'] },
                      ]}
                    >
                      {t('settings.signIn.warning', { name: subName(provider) })}
                    </Text>
                  </View>
                  {signIn?.url && (
                    <Button
                      variant="primary"
                      onPress={() => void WebBrowser.openBrowserAsync(signIn.url!)}
                    >
                      {t('settings.signIn.openLink')}
                    </Button>
                  )}
                  {signIn?.code && (
                    <Text
                      selectable
                      style={[monoStyle(theme, 'title'), { color: theme.color['text.primary'] }]}
                    >
                      {signIn.code}
                    </Text>
                  )}
                  {signIn?.question && (
                    <View style={{ gap: theme.space['2'] }}>
                      <TextInput
                        value={signInAnswer}
                        onChangeText={setSignInAnswer}
                        placeholder={signIn.question.placeholder ?? ''}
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
                      <Button
                        variant="secondary"
                        disabled={busy || !signInAnswer.trim()}
                        onPress={() => {
                          if (!client) return;
                          setBusy(true);
                          void client.replySignIn(signInAnswer.trim()).then(() => {
                            setBusy(false);
                            setSignInAnswer('');
                          });
                        }}
                      >
                        {t('settings.signIn.submit')}
                      </Button>
                    </View>
                  )}
                  <View style={[styles.row, { gap: theme.space['2'] }]}>
                    {!signIn || signIn.step === 'failed' ? (
                      <Button
                        variant="secondary"
                        disabled={busy}
                        onPress={() => {
                          if (!client) return;
                          setBusy(true);
                          void client.startSignIn(provider).then(() => setBusy(false));
                        }}
                      >
                        {t('settings.signIn.start', { name: subName(provider) })}
                      </Button>
                    ) : (
                      <Button
                        variant="ghost"
                        disabled={busy}
                        onPress={() => {
                          if (!client) return;
                          setBusy(true);
                          void client.cancelSignIn().then(() => setBusy(false));
                        }}
                      >
                        {t('settings.signIn.cancel')}
                      </Button>
                    )}
                  </View>
                </Card>
              )
            ) : (
              <View style={{ gap: theme.space['1'] }}>
                <View
                  style={[styles.row, { justifyContent: 'space-between', gap: theme.space['2'] }]}
                >
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'medium'),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {auth === 'gateway'
                      ? t('settings.assistant.gatewayKey')
                      : t('settings.assistant.key')}
                  </Text>
                  {auth === 'gateway' && hasStoredKey && !key && (
                    <Pressable
                      onPress={() => setClearKey((prev) => !prev)}
                      style={{ minHeight: theme.size.touch, justifyContent: 'center' }}
                    >
                      <Text
                        style={[
                          textStyle(theme, 'caption', 'medium'),
                          { color: theme.color['text.secondary'] },
                        ]}
                      >
                        {clearKey
                          ? t('settings.assistant.clearKeyPending')
                          : t('settings.assistant.clearKey')}
                      </Text>
                    </Pressable>
                  )}
                </View>
                <TextInput
                  value={key}
                  onChangeText={(next) => {
                    setKey(next);
                    if (next) setClearKey(false);
                  }}
                  secureTextEntry
                  autoCapitalize="none"
                  autoCorrect={false}
                  placeholder={
                    auth === 'gateway'
                      ? hasStoredKey && !clearKey
                        ? t('settings.assistant.keyKept')
                        : t('settings.assistant.gatewayKeyOptional')
                      : needsKey
                        ? t('settings.assistant.keyNeeded')
                        : t('settings.assistant.keyKept')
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
              </View>
            )}

            <Alert message={error} />
            <View style={[styles.row, { gap: theme.space['2'] }]}>
              <Button
                variant="primary"
                loading={busy}
                loadingLabel={t('settings.assistant.saving')}
                disabled={
                  !model.trim() ||
                  (auth === 'gateway' && !baseUrl.trim()) ||
                  (auth === 'subscription' && !signedIn)
                }
                onPress={() => void save()}
                style={styles.flex1}
              >
                {t('settings.assistant.save')}
              </Button>
              {configured && (
                <Button variant="secondary" disabled={busy} onPress={() => setEditing(false)}>
                  {t('settings.assistant.cancel')}
                </Button>
              )}
            </View>
          </Card>
        )}

        <Alert message={!editing ? error : undefined} />
      </ScrollView>

      <BottomSheet
        open={fastModelSheetOpen}
        onClose={() => setFastModelSheetOpen(false)}
        title={t('settings.assistant.fastModelTitle')}
      >
        {setup && (
          <View style={{ gap: theme.space['2'] }}>
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => {
                if (!client || busy) return;
                setBusy(true);
                setError(undefined);
                void client.setFastModel({}).then((res) => {
                  setBusy(false);
                  setFastModelSheetOpen(false);
                  if (!res.ok)
                    setError(
                      res.status === 0
                        ? t('needsYou.actOffline')
                        : (res.message ?? t('settings.failed')),
                    );
                });
              }}
              style={{
                minHeight: theme.size.touch,
                justifyContent: 'center',
                paddingHorizontal: theme.space['3'],
                paddingVertical: theme.space['2'],
                borderRadius: theme.radius.row,
                backgroundColor: !setup.fastModel
                  ? theme.color['accent.soft']
                  : theme.color['surface.sunken'],
              }}
            >
              <Text
                style={[
                  textStyle(theme, 'secondary', !setup.fastModel ? 'medium' : 'regular'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                {t('settings.assistant.fastModelFollow')}
              </Text>
            </Pressable>
            {setup.saved.map((entry) => {
              const entryAuth = authOf(entry);
              const selected = Boolean(setup.fastModel && sameModel(setup.fastModel, entry));
              return (
                <Pressable
                  key={`${entryAuth}:${entry.provider}/${entry.model}`}
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => {
                    if (!client || busy) return;
                    setBusy(true);
                    setError(undefined);
                    void client
                      .setFastModel({
                        provider: entry.provider,
                        model: entry.model,
                        auth: entryAuth,
                      })
                      .then((res) => {
                        setBusy(false);
                        setFastModelSheetOpen(false);
                        if (!res.ok)
                          setError(
                            res.status === 0
                              ? t('needsYou.actOffline')
                              : (res.message ?? t('settings.failed')),
                          );
                      });
                  }}
                  style={{
                    minHeight: theme.size.touch,
                    justifyContent: 'center',
                    paddingHorizontal: theme.space['3'],
                    paddingVertical: theme.space['2'],
                    borderRadius: theme.radius.row,
                    backgroundColor: selected
                      ? theme.color['accent.soft']
                      : theme.color['surface.sunken'],
                    gap: theme.space['1'],
                  }}
                >
                  <Text
                    numberOfLines={2}
                    style={[monoStyle(theme, 'secondary'), { color: theme.color['text.primary'] }]}
                  >
                    {entry.model}
                  </Text>
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {labelFor(entryAuth, entry.provider)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        )}
      </BottomSheet>

      <BottomSheet
        open={Boolean(forgetting)}
        onClose={() => setForgetting(undefined)}
        title={t('settings.assistant.forgetConfirmTitle')}
      >
        {forgetting && (
          <View style={{ gap: theme.space['3'] }}>
            <Text
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {t('settings.assistant.forgetConfirmBody', { model: forgetting.model })}
            </Text>
            <View style={[styles.row, { gap: theme.space['2'] }]}>
              <Button
                variant="danger"
                disabled={busy}
                style={styles.flex1}
                onPress={() => {
                  if (!client) return;
                  setBusy(true);
                  void client
                    .forgetModel(forgetting.provider, forgetting.model, authOf(forgetting))
                    .then((res) => {
                      setBusy(false);
                      setForgetting(undefined);
                      if (!res.ok) setError(res.message ?? t('settings.failed'));
                    });
                }}
              >
                {t('settings.assistant.forget')}
              </Button>
              <Button variant="ghost" onPress={() => setForgetting(undefined)}>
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
  },
  selfStart: {
    alignSelf: 'flex-start',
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
  wrapRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
});
