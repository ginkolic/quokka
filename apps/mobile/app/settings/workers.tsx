// Settings → Workers: choose the default worker runtime and per-runtime model/thinking overrides (PRODUCT 4).
import type {
  LocalMount,
  LocalMountMode,
  TriageSetup,
  WorkerChoice,
  WorkerModelCatalog,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { Stack } from 'expo-router';
import {
  ArrowsClockwise,
  CaretDown,
  Check,
  CircleIcon as Circle,
  Lock,
  Plus,
  RadioButton,
  Warning,
} from 'phosphor-react-native';
import { useEffect, useMemo, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Alert,
  BottomSheet,
  Button,
  Card,
  CollapsibleText,
  LiveElapsed,
  OfflineBanner,
  SegmentedControl,
  SkeletonRows,
  SpinningIcon,
  Switch,
} from '../../src/components/ui.tsx';
import { ProjectsCard } from '../../src/components/settings-projects.tsx';
import { useQuokka } from '../../src/state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../../src/theme/index.tsx';

const WORKER_BODY: Record<
  string,
  'settings.workers.agy' | 'settings.workers.pi' | 'settings.workers.codex'
> = {
  agy: 'settings.workers.agy',
  pi: 'settings.workers.pi',
  codex: 'settings.workers.codex',
};

const DETECTED_BODY: Record<
  string,
  | 'settings.workers.detected.claude'
  | 'settings.workers.detected.codex'
  | 'settings.workers.detected.opencode'
  | 'settings.workers.detected.gemini'
> = {
  claude: 'settings.workers.detected.claude',
  codex: 'settings.workers.detected.codex',
  opencode: 'settings.workers.detected.opencode',
  gemini: 'settings.workers.detected.gemini',
};

const THINKING_LABELS = {
  none: 'thinking.none',
  off: 'thinking.off',
  minimal: 'thinking.minimal',
  low: 'thinking.low',
  medium: 'thinking.medium',
  high: 'thinking.high',
  xhigh: 'thinking.xhigh',
  max: 'thinking.max',
  ultra: 'thinking.ultra',
} as const;

function thinkingLabel(level: string): string {
  const key = THINKING_LABELS[level as keyof typeof THINKING_LABELS];
  return key ? t(key) : level;
}

function workerConfigSummary(runtime: WorkerChoice): string {
  const parts: string[] = [];
  if (runtime.model && runtime.thinking) {
    parts.push(
      t('settings.workers.summary', {
        model: runtime.model,
        thinking: thinkingLabel(runtime.thinking),
      }),
    );
  } else if (runtime.model) {
    parts.push(runtime.model);
  } else if (runtime.thinking) {
    parts.push(
      t('settings.workers.summaryThinkingOnly', {
        thinking: thinkingLabel(runtime.thinking),
      }),
    );
  } else {
    parts.push(t('settings.workers.followDefault'));
  }
  if (runtime.approvalModes !== undefined) {
    if (runtime.approvalModes.length === 0) {
      parts.push(t('settings.workers.approvalNoneShort'));
    } else {
      const activeId = runtime.approvalMode ?? runtime.defaultApprovalMode;
      const matched = runtime.approvalModes.find((m) => m.id === activeId);
      if (matched) {
        parts.push(t('settings.workers.approvalSummary', { mode: matched.label }));
      }
    }
  }
  return parts.join(' · ');
}

function WorkerConfigSheet({
  runtime,
  onClose,
}: {
  runtime: WorkerChoice | undefined;
  onClose: () => void;
}) {
  const theme = useTheme();
  const { client } = useQuokka();
  const [catalog, setCatalog] = useState<WorkerModelCatalog | undefined>();
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | undefined>();
  const [query, setQuery] = useState('');
  const [model, setModel] = useState('');
  const [thinking, setThinking] = useState('');
  const [approvalMode, setApprovalMode] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | undefined>();

  useEffect(() => {
    if (!runtime || !client) return;
    setModel(runtime.model ?? '');
    setThinking(runtime.thinking ?? '');
    setApprovalMode(runtime.approvalMode ?? runtime.defaultApprovalMode ?? '');
    setQuery('');
    setSaveError(undefined);
    let active = true;
    setLoading(true);
    setLoadError(undefined);
    void client.workerModels(runtime.name, false).then((res) => {
      if (!active) return;
      setLoading(false);
      if (res.ok) {
        setCatalog(res.value);
        setLoadError(
          res.value.error
            ? t('settings.workers.modelLoadFailed', { detail: res.value.error })
            : undefined,
        );
      } else {
        setLoadError(
          res.status === 0 ? t('needsYou.actOffline') : (res.message ?? t('settings.failed')),
        );
      }
    });
    return () => {
      active = false;
    };
  }, [runtime?.name, client]);

  const choices = catalog?.models ?? [];
  const trimmedModel = model.trim();
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return choices.slice(0, 30);
    return choices
      .filter((c) => c.id.toLowerCase().includes(q) || c.name.toLowerCase().includes(q))
      .slice(0, 30);
  }, [choices, query]);

  const activeChoice = useMemo(() => {
    if (trimmedModel) return choices.find((c) => c.id === trimmedModel);
    return (
      (catalog?.currentModel ? choices.find((c) => c.id === catalog.currentModel) : undefined) ??
      choices.find((c) => c.isDefault) ??
      choices.find((c) => c.thinking.length > 0)
    );
  }, [choices, trimmedModel, catalog?.currentModel]);

  const supportedThinking = activeChoice?.thinking ?? (thinking ? [thinking] : []);
  const effectiveThinking =
    thinking && (supportedThinking.length === 0 || supportedThinking.includes(thinking))
      ? thinking
      : '';

  const refresh = () => {
    if (!runtime || !client || loading) return;
    setLoading(true);
    setLoadError(undefined);
    void client.workerModels(runtime.name, true).then((res) => {
      setLoading(false);
      if (res.ok) {
        setCatalog(res.value);
        setLoadError(
          res.value.error
            ? t('settings.workers.modelLoadFailed', { detail: res.value.error })
            : undefined,
        );
      } else {
        setLoadError(
          res.status === 0 ? t('needsYou.actOffline') : (res.message ?? t('settings.failed')),
        );
      }
    });
  };

  const save = async () => {
    if (!runtime || !client || saving) return;
    setSaving(true);
    setSaveError(undefined);
    const res = await client.setWorkerConfig(runtime.name, {
      model: trimmedModel || null,
      thinking: effectiveThinking || null,
      ...(runtime.approvalModes && runtime.approvalModes.length > 0
        ? { approvalMode: approvalMode || null }
        : {}),
    });
    setSaving(false);
    if (res.ok) {
      onClose();
    } else {
      setSaveError(
        res.status === 0 ? t('needsYou.actOffline') : (res.message ?? t('settings.failed')),
      );
    }
  };

  const { height: windowHeight } = useWindowDimensions();
  const sheetBodyMaxHeight = Math.max(240, Math.round(windowHeight * 0.52));

  const saveFooter =
    loading && !catalog ? undefined : (
      <View style={{ gap: theme.space['2'] }}>
        <Alert message={loadError} />
        <Alert message={saveError} />
        <Button disabled={saving} onPress={() => void save()}>
          {t('settings.workers.save')}
        </Button>
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'flex-start',
            gap: theme.space['2'],
            paddingHorizontal: theme.space['1'],
          }}
        >
          <Lock size={16} color={theme.color['text.muted']} style={{ marginTop: 2 }} />
          <Text
            style={[
              textStyle(theme, 'caption', 'regular'),
              styles.flex1,
              { color: theme.color['text.muted'] },
            ]}
          >
            {t('settings.workers.cliNote')}
          </Text>
        </View>
      </View>
    );

  return (
    <BottomSheet
      open={runtime !== undefined}
      onClose={onClose}
      scrollable={false}
      footer={saveFooter}
      title={runtime ? `${runtime.name} · ${t('settings.workers.configure')}` : ''}
    >
      <ScrollView
        nestedScrollEnabled
        style={{ maxHeight: sheetBodyMaxHeight }}
        contentContainerStyle={{ gap: theme.space['3'], paddingBottom: theme.space['2'] }}
        keyboardShouldPersistTaps="handled"
      >
        {runtime?.approvalModes !== undefined && (
          <View style={{ gap: theme.space['2'] }}>
            <Text
              style={[
                textStyle(theme, 'secondary', 'medium'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {t('settings.workers.approvalMode')}
            </Text>
            {runtime.approvalModes.length > 0 ? (
              <>
                <Card>
                  {runtime.approvalModes.map((item, idx) => {
                    const selected = approvalMode === item.id;
                    return (
                      <Pressable
                        key={item.id}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: selected }}
                        onPress={() => setApprovalMode(item.id)}
                        style={{
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: theme.space['3'],
                          minHeight: theme.size.touch,
                          paddingHorizontal: theme.space['3'],
                          paddingVertical: theme.space['2'],
                          ...(idx > 0
                            ? {
                                borderTopWidth: StyleSheet.hairlineWidth,
                                borderTopColor: theme.color.line,
                              }
                            : {}),
                        }}
                      >
                        {selected ? (
                          <RadioButton size={20} color={theme.color.accent} />
                        ) : (
                          <Circle size={20} color={theme.color['text.muted']} />
                        )}
                        <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                          <Text
                            style={[
                              textStyle(theme, 'secondary', 'medium'),
                              { color: theme.color['text.primary'] },
                            ]}
                          >
                            {item.label}
                          </Text>
                          <Text
                            style={[
                              textStyle(theme, 'caption', 'regular'),
                              { color: theme.color['text.muted'] },
                            ]}
                          >
                            {item.description}
                          </Text>
                        </View>
                      </Pressable>
                    );
                  })}
                </Card>
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    { color: theme.color['text.muted'], paddingHorizontal: theme.space['1'] },
                  ]}
                >
                  {t('settings.workers.approvalNativeNote', { runtime: runtime.name })}
                </Text>
              </>
            ) : (
              <Text
                style={[
                  textStyle(theme, 'caption', 'regular'),
                  { color: theme.color['text.secondary'], paddingHorizontal: theme.space['1'] },
                ]}
              >
                {t('settings.workers.approvalNone')}
              </Text>
            )}
          </View>
        )}
        {loading && !catalog ? (
          <View style={{ gap: theme.space['2'] }}>
            <Text
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {t('settings.workers.loadingModels')}
            </Text>
            <SkeletonRows count={2} />
          </View>
        ) : (
          <>
            <View style={{ gap: theme.space['2'] }}>
              <View style={[styles.rowBetween, { gap: theme.space['2'] }]}>
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'medium'),
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {t('settings.workers.model')}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('settings.workers.refresh')}
                  accessibilityState={{ disabled: loading, busy: loading }}
                  disabled={loading}
                  onPress={refresh}
                  style={{
                    minWidth: theme.size.touch,
                    minHeight: theme.size.touch,
                    alignItems: 'center',
                    justifyContent: 'center',
                    opacity: loading ? 0.65 : 1,
                  }}
                >
                  <SpinningIcon spinning={loading}>
                    <ArrowsClockwise size={16} color={theme.color['text.secondary']} />
                  </SpinningIcon>
                </Pressable>
              </View>
              <TextInput
                value={query}
                onChangeText={setQuery}
                placeholder={
                  catalog?.currentModel
                    ? t('settings.workers.followDefaultCurrent', { current: catalog.currentModel })
                    : t('settings.workers.followDefault')
                }
                placeholderTextColor={theme.color['text.muted']}
                autoCapitalize="none"
                autoCorrect={false}
                style={[
                  monoStyle(theme, 'secondary'),
                  {
                    minHeight: theme.size.touch,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: theme.color.line,
                    borderRadius: theme.radius.button,
                    backgroundColor: theme.color['surface.card'],
                    color: theme.color['text.primary'],
                    paddingHorizontal: theme.space['3'],
                  },
                ]}
              />
              <Card>
                <Pressable
                  accessibilityRole="radio"
                  accessibilityState={{ checked: trimmedModel === '' }}
                  onPress={() => setModel('')}
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: theme.space['3'],
                    minHeight: theme.size.touch,
                    paddingHorizontal: theme.space['3'],
                    paddingVertical: theme.space['2'],
                  }}
                >
                  {trimmedModel === '' ? (
                    <RadioButton size={20} color={theme.color.accent} />
                  ) : (
                    <Circle size={20} color={theme.color['text.muted']} />
                  )}
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'regular'),
                      styles.flex1,
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {catalog?.currentModel
                      ? t('settings.workers.followDefaultCurrent', {
                          current: catalog.currentModel,
                        })
                      : t('settings.workers.followDefault')}
                  </Text>
                </Pressable>
                {filtered.map((item) => {
                  const selected = trimmedModel === item.id;
                  return (
                    <Pressable
                      key={item.id}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: selected }}
                      onPress={() => {
                        setModel(item.id);
                        if (thinking && !item.thinking.includes(thinking)) setThinking('');
                      }}
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: theme.space['3'],
                        minHeight: theme.size.touch,
                        paddingHorizontal: theme.space['3'],
                        paddingVertical: theme.space['2'],
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: theme.color.line,
                      }}
                    >
                      {selected ? (
                        <RadioButton size={20} color={theme.color.accent} />
                      ) : (
                        <Circle size={20} color={theme.color['text.muted']} />
                      )}
                      <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                        <Text
                          style={[
                            monoStyle(theme, 'secondary'),
                            { color: theme.color['text.primary'] },
                          ]}
                        >
                          {item.id}
                        </Text>
                        {item.name !== item.id && (
                          <Text
                            style={[
                              textStyle(theme, 'caption', 'regular'),
                              { color: theme.color['text.muted'] },
                            ]}
                          >
                            {item.name}
                          </Text>
                        )}
                      </View>
                    </Pressable>
                  );
                })}
              </Card>
            </View>

            {supportedThinking.length > 0 && (
              <View style={{ gap: theme.space['2'] }}>
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'medium'),
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {t('settings.workers.thinking')}
                </Text>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.space['2'] }}>
                  {(['', ...supportedThinking] as const).map((lvl) => {
                    const selected = effectiveThinking === lvl;
                    const label =
                      lvl === '' ? t('settings.workers.followDefault') : thinkingLabel(lvl);
                    return (
                      <Pressable
                        key={lvl || 'default'}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: selected }}
                        onPress={() => setThinking(lvl)}
                        style={{
                          minHeight: theme.size.touch,
                          paddingHorizontal: theme.space['3'],
                          justifyContent: 'center',
                          borderRadius: theme.radius.button,
                          borderWidth: StyleSheet.hairlineWidth,
                          borderColor: selected ? theme.color.accent : theme.color.line,
                          backgroundColor: selected
                            ? theme.color['accent.soft']
                            : theme.color['surface.card'],
                        }}
                      >
                        <Text
                          style={[
                            textStyle(theme, 'secondary', selected ? 'medium' : 'regular'),
                            {
                              color: selected ? theme.color.accent : theme.color['text.primary'],
                            },
                          ]}
                        >
                          {label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            )}
          </>
        )}
      </ScrollView>
    </BottomSheet>
  );
}

const MOUNT_MODE_KEYS: Record<
  LocalMountMode,
  'mounts.mode.readOnly' | 'mounts.mode.readWrite' | 'mounts.mode.gitWorktree'
> = {
  'read-only': 'mounts.mode.readOnly',
  'read-write': 'mounts.mode.readWrite',
  'git-worktree': 'mounts.mode.gitWorktree',
};

function LocalMountsCard({ mounts }: { mounts: LocalMount[] }) {
  const theme = useTheme();
  const { client } = useQuokka();
  const [formOpen, setFormOpen] = useState(false);
  const [alias, setAlias] = useState('');
  const [mountPath, setMountPath] = useState('');
  const [mode, setMode] = useState<LocalMountMode>('read-only');
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();

  const modeOptions = useMemo(
    () =>
      (['read-only', 'read-write', 'git-worktree'] as const).map((value) => ({
        value,
        label: t(MOUNT_MODE_KEYS[value]),
      })),
    [],
  );

  const closeForm = () => {
    setFormOpen(false);
    setAlias('');
    setMountPath('');
    setMode('read-only');
    setError(undefined);
  };

  const onAdd = async () => {
    if (!client || saving || !alias.trim() || !mountPath.trim()) return;
    setSaving(true);
    setError(undefined);
    const res = await client.addLocalMount({
      alias: alias.trim(),
      path: mountPath.trim(),
      mode,
    });
    setSaving(false);
    if (res.ok) {
      closeForm();
    } else {
      setError(res.status === 0 ? t('needsYou.actOffline') : (res.message ?? t('settings.failed')));
    }
  };

  return (
    <View style={{ gap: theme.space['2'] }}>
      <View style={{ gap: theme.space['1'], paddingHorizontal: theme.space['1'] }}>
        <Text
          accessibilityRole="header"
          style={[
            textStyle(theme, 'secondary', 'semibold'),
            { color: theme.color['text.secondary'] },
          ]}
        >
          {t('settings.mounts.title')}
        </Text>
        <Text
          style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
        >
          {t('settings.mounts.subtitle')}
        </Text>
      </View>
      <Card style={styles.borderlessCard}>
        {mounts.length === 0 ? (
          <View style={{ paddingHorizontal: theme.space['4'], paddingVertical: theme.space['3'] }}>
            <Text
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {t('settings.mounts.empty')}
            </Text>
          </View>
        ) : (
          mounts.map((mount, idx) => {
            const isRemoving = removing === mount.alias;
            return (
              <View
                key={mount.alias}
                style={{
                  flexDirection: 'row',
                  alignItems: 'flex-start',
                  justifyContent: 'space-between',
                  gap: theme.space['3'],
                  paddingHorizontal: theme.space['4'],
                  paddingVertical: theme.space['3'],
                  borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                  borderTopColor: theme.color.line,
                }}
              >
                <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                  <View
                    style={{
                      flexDirection: 'row',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      gap: theme.space['2'],
                    }}
                  >
                    <Text
                      style={[monoStyle(theme, 'body'), { color: theme.color['text.primary'] }]}
                    >
                      {mount.alias}
                    </Text>
                    <View
                      style={{
                        backgroundColor: theme.color['surface.sunken'],
                        borderRadius: theme.radius.mark,
                        paddingHorizontal: theme.space['2'],
                        paddingVertical: theme.space['1'],
                      }}
                    >
                      <Text
                        style={[
                          textStyle(theme, 'caption', 'regular'),
                          { color: theme.color['text.secondary'] },
                        ]}
                      >
                        {t(MOUNT_MODE_KEYS[mount.mode])}
                      </Text>
                    </View>
                    {!mount.available && (
                      <View
                        style={{
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: theme.space['1'],
                        }}
                      >
                        <Warning size={16} color={theme.color['status.needsYou']} />
                        <Text
                          style={[
                            textStyle(theme, 'caption', 'regular'),
                            { color: theme.color['status.needsYou'] },
                          ]}
                        >
                          {t('settings.mounts.missing')}
                        </Text>
                      </View>
                    )}
                  </View>
                  <Text
                    numberOfLines={2}
                    ellipsizeMode="middle"
                    style={[monoStyle(theme, 'caption'), { color: theme.color['text.muted'] }]}
                  >
                    {mount.path}
                  </Text>
                </View>
                <Button
                  variant="ghost"
                  disabled={!client || isRemoving || saving}
                  onPress={() => {
                    if (!client || isRemoving) return;
                    setRemoving(mount.alias);
                    setError(undefined);
                    void client.removeLocalMount(mount.alias).then((res) => {
                      setRemoving(undefined);
                      if (!res.ok) {
                        setError(
                          res.status === 0
                            ? t('needsYou.actOffline')
                            : (res.message ?? t('settings.failed')),
                        );
                      }
                    });
                  }}
                >
                  {t('settings.mounts.remove')}
                </Button>
              </View>
            );
          })
        )}

        {formOpen && (
          <View
            style={{
              padding: theme.space['4'],
              gap: theme.space['3'],
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: theme.color.line,
            }}
          >
            <View style={{ gap: theme.space['1'] }}>
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {t('settings.mounts.aliasLabel')}
              </Text>
              <TextInput
                value={alias}
                onChangeText={setAlias}
                editable={!saving}
                placeholder={t('settings.mounts.aliasPlaceholder')}
                placeholderTextColor={theme.color['text.muted']}
                autoCapitalize="none"
                autoCorrect={false}
                style={[
                  monoStyle(theme, 'body'),
                  {
                    minHeight: 44,
                    borderRadius: theme.radius.button,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: theme.color.line,
                    backgroundColor: theme.color['surface.sunken'],
                    color: theme.color['text.primary'],
                    paddingHorizontal: theme.space['3'],
                    paddingVertical: theme.space['2'],
                  },
                ]}
              />
            </View>

            <View style={{ gap: theme.space['1'] }}>
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {t('settings.mounts.pathLabel')}
              </Text>
              <TextInput
                value={mountPath}
                onChangeText={setMountPath}
                editable={!saving}
                placeholder={t('settings.mounts.pathPlaceholder')}
                placeholderTextColor={theme.color['text.muted']}
                autoCapitalize="none"
                autoCorrect={false}
                style={[
                  monoStyle(theme, 'body'),
                  {
                    minHeight: 44,
                    borderRadius: theme.radius.button,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: theme.color.line,
                    backgroundColor: theme.color['surface.sunken'],
                    color: theme.color['text.primary'],
                    paddingHorizontal: theme.space['3'],
                    paddingVertical: theme.space['2'],
                  },
                ]}
              />
            </View>

            <View style={{ gap: theme.space['1'] }}>
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {t('settings.mounts.modeLabel')}
              </Text>
              <SegmentedControl
                surface="page"
                options={modeOptions}
                value={mode}
                disabled={saving}
                accessibilityLabel={t('settings.mounts.modeLabel')}
                onChange={(next) => setMode(next)}
              />
            </View>

            <Alert message={error} />

            <View style={{ flexDirection: 'row', gap: theme.space['2'] }}>
              <Button
                variant="primary"
                disabled={!client || saving || !alias.trim() || !mountPath.trim()}
                onPress={() => void onAdd()}
              >
                {t('settings.mounts.add')}
              </Button>
              <Button variant="ghost" disabled={saving} onPress={closeForm}>
                {t('common.cancel')}
              </Button>
            </View>
          </View>
        )}
      </Card>
      {!formOpen && (
        <>
          <Alert message={error} />
          <View style={{ alignSelf: 'flex-start' }}>
            <Button
              variant="secondary"
              onPress={() => {
                setError(undefined);
                setFormOpen(true);
              }}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space['2'] }}>
                <Plus size={16} color={theme.color['text.primary']} />
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'medium'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('settings.mounts.add')}
                </Text>
              </View>
            </Button>
          </View>
        </>
      )}
    </View>
  );
}

function TriageCard({ triage }: { triage: TriageSetup }) {
  const theme = useTheme();
  const { client } = useQuokka();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>();

  return (
    <View style={{ gap: theme.space['2'] }}>
      <Text
        accessibilityRole="header"
        style={[
          textStyle(theme, 'secondary', 'semibold'),
          { color: theme.color['text.secondary'], paddingHorizontal: theme.space['1'] },
        ]}
      >
        {t('settings.triage.section')}
      </Text>
      <Card style={styles.borderlessCard}>
        <View
          style={{
            padding: theme.space['4'],
            gap: theme.space['2'],
          }}
        >
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: theme.space['3'],
            }}
          >
            <View style={[styles.flex1, { gap: theme.space['1'] }]}>
              <Text
                style={[
                  textStyle(theme, 'body', 'semibold'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                {t('settings.triage.title')}
              </Text>
              <Text
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {t('settings.triage.body')}
              </Text>
            </View>
            <Switch
              checked={triage.enabled}
              disabled={!client || saving}
              accessibilityLabel={t('settings.triage.toggle')}
              onCheckedChange={(next) => {
                if (!client || saving) return;
                setSaving(true);
                setError(undefined);
                void client.setTriage(next).then((res) => {
                  setSaving(false);
                  if (!res.ok) {
                    setError(
                      res.status === 0
                        ? t('needsYou.actOffline')
                        : (res.message ?? t('settings.failed')),
                    );
                  }
                });
              }}
            />
          </View>
          <Alert message={error} />
        </View>
      </Card>
    </View>
  );
}

export default function WorkersSettingsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { client, state } = useQuokka();
  const workers = state.settings?.workers;
  const detectedInstalled = (workers?.detected ?? []).filter((agent) => agent.installed);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [configuringName, setConfiguringName] = useState<string | undefined>();
  const [updating, setUpdating] = useState<Record<string, boolean>>({});
  const [updateNote, setUpdateNote] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [sandboxDetailOpen, setSandboxDetailOpen] = useState(false);
  const builtin = workers?.builtin;
  const sandboxDetail =
    builtin && !builtin.sandboxAvailable ? state.settings?.approvals.fullAccessDetail : undefined;
  const builtinChoice: WorkerChoice | undefined = builtin
    ? {
        name: 'builtin',
        ...(builtin.model ? { model: builtin.model } : {}),
        ...(builtin.thinking ? { thinking: builtin.thinking } : {}),
        configurable: true,
      }
    : undefined;
  const configuring =
    configuringName === 'builtin'
      ? builtinChoice
      : workers?.runtimes.find((r) => r.name === configuringName);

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
          {t('settings.workers.title')}
        </Text>

        {state.connection === 'reconnecting' && <OfflineBanner message={t('needsYou.offline')} />}

        {!workers ? (
          <SkeletonRows count={2} />
        ) : (
          <>
            {builtin && builtinChoice && (
              <View style={{ gap: theme.space['2'] }}>
                <Text
                  accessibilityRole="header"
                  style={[
                    textStyle(theme, 'secondary', 'semibold'),
                    { color: theme.color['text.secondary'], paddingHorizontal: theme.space['1'] },
                  ]}
                >
                  {t('settings.workers.builtinSection')}
                </Text>
                <Card style={styles.borderlessCard}>
                  <View style={{ padding: theme.space['4'], gap: theme.space['3'] }}>
                    <View style={{ gap: theme.space['1'] }}>
                      <View
                        style={{
                          flexDirection: 'row',
                          alignItems: 'center',
                          flexWrap: 'wrap',
                          gap: theme.space['2'],
                        }}
                      >
                        <Text
                          style={[
                            textStyle(theme, 'body', 'semibold'),
                            { color: theme.color['text.primary'] },
                          ]}
                        >
                          {t('settings.workers.builtinTitle')}
                        </Text>
                        {builtin.sandboxAvailable && (
                          <View
                            style={{
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: theme.space['1'],
                            }}
                          >
                            <Check size={16} color={theme.color['status.done']} />
                            <Text
                              style={[
                                textStyle(theme, 'caption', 'regular'),
                                { color: theme.color['status.done'] },
                              ]}
                            >
                              {t('settings.workers.builtinSandboxReady')}
                            </Text>
                          </View>
                        )}
                      </View>
                      {!builtin.sandboxAvailable && (
                        <View style={{ gap: theme.space['1'] }}>
                          <View
                            style={{
                              flexDirection: 'row',
                              alignItems: 'flex-start',
                              gap: theme.space['1'],
                            }}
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
                                { color: theme.color['status.needsYou'] },
                              ]}
                            >
                              {t('settings.workers.builtinSandboxOff', {
                                reason: builtin.sandboxReason ?? '',
                              })}
                            </Text>
                          </View>
                          {sandboxDetail && (
                            <View style={{ gap: theme.space['2'] }}>
                              <Pressable
                                accessibilityRole="button"
                                accessibilityState={{ expanded: sandboxDetailOpen }}
                                onPress={() => setSandboxDetailOpen((open) => !open)}
                                style={{
                                  flexDirection: 'row',
                                  alignItems: 'center',
                                  alignSelf: 'flex-start',
                                  minHeight: 44,
                                  gap: theme.space['1'],
                                }}
                              >
                                <Text
                                  style={[
                                    textStyle(theme, 'caption', 'medium'),
                                    { color: theme.color['text.secondary'] },
                                  ]}
                                >
                                  {t('settings.mode.detail')}
                                </Text>
                                <CaretDown
                                  size={16}
                                  color={theme.color['text.secondary']}
                                  style={{
                                    transform: [{ rotate: sandboxDetailOpen ? '180deg' : '0deg' }],
                                  }}
                                />
                              </Pressable>
                              {sandboxDetailOpen && (
                                <ScrollView
                                  nestedScrollEnabled
                                  style={{
                                    maxHeight: 180,
                                    backgroundColor: theme.color['surface.sunken'],
                                    borderRadius: theme.radius.mark,
                                  }}
                                  contentContainerStyle={{ padding: theme.space['3'] }}
                                >
                                  <Text
                                    selectable
                                    style={[
                                      monoStyle(theme, 'caption'),
                                      { color: theme.color['text.secondary'] },
                                    ]}
                                  >
                                    {sandboxDetail}
                                  </Text>
                                </ScrollView>
                              )}
                            </View>
                          )}
                        </View>
                      )}
                      <Text
                        style={[
                          textStyle(theme, 'secondary', 'regular'),
                          { color: theme.color['text.secondary'] },
                        ]}
                      >
                        {t('settings.workers.builtinSubtitle')}
                      </Text>
                      <Text
                        style={[monoStyle(theme, 'caption'), { color: theme.color['text.muted'] }]}
                      >
                        {builtin.toolchains.length > 0
                          ? t('settings.workers.builtinToolchains', {
                              tools: builtin.toolchains.join(', '),
                            })
                          : t('settings.workers.builtinNoToolchains')}
                      </Text>
                      <Text
                        style={[monoStyle(theme, 'caption'), { color: theme.color['text.muted'] }]}
                      >
                        {builtin.model || builtin.thinking
                          ? workerConfigSummary(builtinChoice)
                          : t('settings.workers.builtinFollowAssistant')}
                      </Text>
                    </View>
                    <View style={{ flexDirection: 'row', justifyContent: 'flex-end' }}>
                      <Button variant="ghost" onPress={() => setConfiguringName('builtin')}>
                        {t('settings.workers.configure')}
                      </Button>
                    </View>
                  </View>
                </Card>
              </View>
            )}
            <View style={{ gap: theme.space['2'] }}>
              <Text
                accessibilityRole="header"
                style={[
                  textStyle(theme, 'secondary', 'semibold'),
                  { color: theme.color['text.secondary'], paddingHorizontal: theme.space['1'] },
                ]}
              >
                {t('settings.workers.externalSection')}
              </Text>
              <Card style={styles.borderlessCard}>
                {workers.runtimes.map((runtime, idx) => {
                  const checked = workers.runtime === runtime.name;
                  const disabled = saving || (runtime.unavailable !== undefined && !checked);
                  const canConfigure =
                    runtime.unavailable === undefined && runtime.configurable === true;
                  const canUpdate = runtime.unavailable === undefined && runtime.updatable === true;
                  const isUpdating = updating[runtime.name] === true || runtime.updating === true;
                  const note = updateNote[runtime.name];
                  const versionLabel = runtime.version
                    ? `v${runtime.version.replace(/^v/i, '')}`
                    : undefined;
                  const bodyKey = WORKER_BODY[runtime.name] ?? 'settings.workers.other';
                  return (
                    <View
                      key={runtime.name}
                      style={{
                        padding: theme.space['4'],
                        gap: theme.space['3'],
                        borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                        borderTopColor: theme.color.line,
                        opacity: disabled && !checked ? 0.5 : 1,
                      }}
                    >
                      <Pressable
                        accessibilityRole="radio"
                        accessibilityState={{ checked, disabled }}
                        disabled={disabled}
                        onPress={() => {
                          if (!client || checked) return;
                          setSaving(true);
                          setError(undefined);
                          void client.setWorker(runtime.name).then((res) => {
                            setSaving(false);
                            if (!res.ok)
                              setError(
                                res.status === 0
                                  ? t('needsYou.actOffline')
                                  : (res.message ?? t('settings.failed')),
                              );
                          });
                        }}
                        style={{ flexDirection: 'row', gap: theme.space['3'] }}
                      >
                        <View style={{ marginTop: 2 }}>
                          {checked ? (
                            <RadioButton size={20} color={theme.color.accent} />
                          ) : (
                            <Circle size={20} color={theme.color['text.muted']} />
                          )}
                        </View>
                        <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                          <View
                            style={{
                              flexDirection: 'row',
                              alignItems: 'center',
                              flexWrap: 'wrap',
                              gap: theme.space['2'],
                            }}
                          >
                            <Text
                              style={[
                                monoStyle(theme, 'body'),
                                { color: theme.color['text.primary'] },
                              ]}
                            >
                              {runtime.name}
                            </Text>
                            {runtime.unavailable === undefined && versionLabel && (
                              <View
                                style={{
                                  backgroundColor: theme.color['surface.sunken'],
                                  borderRadius: theme.radius.mark,
                                  paddingHorizontal: theme.space['2'],
                                  paddingVertical: theme.space['1'],
                                }}
                              >
                                <Text
                                  style={[
                                    monoStyle(theme, 'caption'),
                                    { color: theme.color['text.secondary'] },
                                  ]}
                                >
                                  {versionLabel}
                                </Text>
                              </View>
                            )}
                            {runtime.unavailable === undefined && (
                              <View
                                style={{
                                  flexDirection: 'row',
                                  alignItems: 'center',
                                  gap: theme.space['1'],
                                }}
                              >
                                <Check size={16} color={theme.color['status.done']} />
                                <Text
                                  style={[
                                    textStyle(theme, 'caption', 'regular'),
                                    { color: theme.color['status.done'] },
                                  ]}
                                >
                                  {t('settings.workers.ready')}
                                </Text>
                              </View>
                            )}
                          </View>
                          <Text
                            style={[
                              textStyle(theme, 'secondary', 'regular'),
                              { color: theme.color['text.secondary'] },
                            ]}
                          >
                            {t(bodyKey)}
                          </Text>
                          {canConfigure && (
                            <Text
                              style={[
                                monoStyle(theme, 'caption'),
                                { color: theme.color['text.muted'] },
                              ]}
                            >
                              {workerConfigSummary(runtime)}
                            </Text>
                          )}
                          {runtime.unavailable && (
                            <Text
                              style={[
                                textStyle(theme, 'caption', 'regular'),
                                { color: theme.color['text.muted'] },
                              ]}
                            >
                              {runtime.unavailable}
                            </Text>
                          )}
                          {note && (
                            <CollapsibleText
                              text={note.text}
                              maxLines={3}
                              maxChars={180}
                              style={[
                                textStyle(theme, 'caption', 'regular'),
                                {
                                  color: note.ok
                                    ? theme.color['text.secondary']
                                    : theme.color['status.failed'],
                                },
                              ]}
                            />
                          )}
                        </View>
                      </Pressable>
                      {(canUpdate || canConfigure) && (
                        <View
                          style={{
                            flexDirection: 'row',
                            flexWrap: 'wrap',
                            justifyContent: 'flex-end',
                            gap: theme.space['2'],
                          }}
                        >
                          {canUpdate && (
                            <Button
                              variant="ghost"
                              disabled={isUpdating}
                              onPress={() => {
                                if (!client || isUpdating) return;
                                setUpdating((prev) => ({ ...prev, [runtime.name]: true }));
                                setUpdateNote((prev) => {
                                  const next = { ...prev };
                                  delete next[runtime.name];
                                  return next;
                                });
                                void client.updateWorker(runtime.name).then((res) => {
                                  setUpdating((prev) => ({ ...prev, [runtime.name]: false }));
                                  setUpdateNote((prev) => ({
                                    ...prev,
                                    [runtime.name]: res.ok
                                      ? { ok: true, text: res.value.message }
                                      : {
                                          ok: false,
                                          text:
                                            res.status === 0
                                              ? t('needsYou.actOffline')
                                              : (res.message ?? t('settings.failed')),
                                        },
                                  }));
                                });
                              }}
                            >
                              {isUpdating ? (
                                <SpinningIcon spinning>
                                  <ArrowsClockwise
                                    size={16}
                                    color={theme.color['text.secondary']}
                                  />
                                </SpinningIcon>
                              ) : null}
                              <Text
                                style={[
                                  textStyle(theme, 'secondary', 'medium'),
                                  { color: theme.color['text.secondary'] },
                                ]}
                              >
                                {t(
                                  isUpdating
                                    ? 'settings.workers.updating'
                                    : 'settings.workers.update',
                                )}
                              </Text>
                              {isUpdating ? (
                                <LiveElapsed
                                  since={runtime.updatingSince}
                                  thresholdSec={2}
                                  prefix="· "
                                />
                              ) : null}
                            </Button>
                          )}
                          {canConfigure && (
                            <Button
                              variant="ghost"
                              onPress={() => setConfiguringName(runtime.name)}
                            >
                              {t('settings.workers.configure')}
                            </Button>
                          )}
                        </View>
                      )}
                    </View>
                  );
                })}
              </Card>

              {detectedInstalled.length > 0 && (
                <Card style={styles.borderlessCard}>
                  <View
                    style={{
                      paddingHorizontal: theme.space['4'],
                      paddingVertical: theme.space['3'],
                    }}
                  >
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'medium'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {t('settings.workers.detectedTitle')}
                    </Text>
                  </View>
                  {detectedInstalled.map((agent) => {
                    const descKey = DETECTED_BODY[agent.name];
                    return (
                      <View
                        key={agent.name}
                        style={{
                          flexDirection: 'row',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: theme.space['3'],
                          paddingHorizontal: theme.space['4'],
                          paddingVertical: theme.space['3'],
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: theme.color.line,
                        }}
                      >
                        <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                          <Text
                            style={[
                              monoStyle(theme, 'body'),
                              { color: theme.color['text.primary'] },
                            ]}
                          >
                            {agent.name}
                          </Text>
                          {descKey && (
                            <Text
                              style={[
                                textStyle(theme, 'secondary', 'regular'),
                                { color: theme.color['text.secondary'] },
                              ]}
                            >
                              {t(descKey)}
                            </Text>
                          )}
                        </View>
                        <View
                          style={{
                            backgroundColor: theme.color['surface.sunken'],
                            borderRadius: theme.radius.mark,
                            paddingHorizontal: theme.space['2'],
                            paddingVertical: theme.space['1'],
                          }}
                        >
                          <Text
                            style={[
                              textStyle(theme, 'caption', 'regular'),
                              { color: theme.color['text.secondary'] },
                            ]}
                          >
                            {t('settings.workers.comingSoon')}
                          </Text>
                        </View>
                      </View>
                    );
                  })}
                </Card>
              )}
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'flex-start',
                  gap: theme.space['2'],
                  paddingHorizontal: theme.space['1'],
                }}
              >
                <Lock size={16} color={theme.color['text.muted']} style={{ marginTop: 2 }} />
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    styles.flex1,
                    { color: theme.color['text.muted'] },
                  ]}
                >
                  {t('settings.workers.cliNote')}
                </Text>
              </View>
            </View>
            <ProjectsCard
              projects={state.settings?.projects ?? []}
              mounts={state.settings?.mounts ?? []}
            />
            <LocalMountsCard mounts={state.settings?.mounts ?? []} />
            <TriageCard triage={state.settings?.triage ?? { enabled: false }} />
          </>
        )}

        <Alert message={error} />
      </ScrollView>
      <WorkerConfigSheet runtime={configuring} onClose={() => setConfiguringName(undefined)} />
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
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
});
