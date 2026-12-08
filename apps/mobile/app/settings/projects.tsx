// Settings → Local directories on phone (PRODUCT 3.2; DESIGN 1.1, 1.5, 2, 7, 10, 12, 13, 15):
// One flat list of authorized local folders and Git repositories. Pressing Add directory opens the
// host directory browser sheet and registers the chosen folder in one step with automatic Git
// detection and a unique alias. Tapping Edit opens a sheet to rename the alias, toggle read-only
// on ordinary folders, or remove the directory.
import type { DirectoryBrowseResult, LocalMount, LocalMountMode } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { Stack } from 'expo-router';
import {
  ArrowUp,
  CaretRight,
  Folder,
  GitBranch,
  HardDrives,
  House,
  Plus,
  Warning,
} from 'phosphor-react-native';
import { useCallback, useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Alert,
  BottomSheet,
  Button,
  Card,
  OfflineBanner,
  SegmentedControl,
  SkeletonRows,
} from '../../src/components/ui.tsx';
import { useQuokka } from '../../src/state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../../src/theme/index.tsx';

type Result = { ok: true } | { ok: false; status: number; message?: string };
const problem = (res: Result) =>
  res.ok
    ? undefined
    : res.status === 0
      ? t('needsYou.actOffline')
      : (res.message ?? t('settings.failed'));

const isLocalRepo = (m: LocalMount) => m.mode === 'git-worktree';

function suggestAlias(rawPath: string): string {
  const base = rawPath
    .trim()
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop();
  if (!base) return '';
  return base
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+$/, '')
    .slice(0, 40);
}

function suggestUniqueAlias(
  rawPath: string,
  existingAliases: Iterable<string>,
  preferred?: string,
): string {
  const base = (preferred?.trim() || suggestAlias(rawPath) || 'folder').slice(0, 40);
  const taken = new Set<string>();
  for (const a of existingAliases) taken.add(a.toLowerCase());
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; n < 100; n++) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, 40 - suffix.length)}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return base;
}

function DirectoryPickerSheet({
  open,
  onClose,
  onSelect,
}: {
  open: boolean;
  onClose: () => void;
  onSelect: (res: DirectoryBrowseResult) => void;
}) {
  const theme = useTheme();
  const { client } = useQuokka();
  const [data, setData] = useState<DirectoryBrowseResult | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const load = useCallback(
    async (target?: string) => {
      if (!client) return;
      setLoading(true);
      setError(undefined);
      const res = await client.browseDirectories(target);
      setLoading(false);
      if (res.ok) {
        setData(res.value);
      } else {
        setError(problem(res));
      }
    },
    [client],
  );

  useEffect(() => {
    if (!open) return;
    void load(undefined);
  }, [open, load]);

  const showDrives = Boolean(
    data && (data.path === '' || data.parent === '' || /^[a-zA-Z]:[\\/]/.test(data.path)),
  );
  const canSelect = Boolean(data && data.path && !data.sensitive && !loading);

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={t('settings.dirPicker.title')}
      scrollable
      footer={
        <View style={{ gap: theme.space['2'] }}>
          {data?.sensitive ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space['2'] }}>
              <Warning size={16} color={theme.color['status.needsYou']} />
              <Text
                style={[
                  styles.flex1,
                  textStyle(theme, 'caption', 'regular'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {t('settings.dirPicker.cannotSelectRoot')}
              </Text>
            </View>
          ) : data?.path ? (
            <Text
              numberOfLines={2}
              ellipsizeMode="middle"
              style={[monoStyle(theme, 'caption'), { color: theme.color['text.secondary'] }]}
            >
              {data.path}
            </Text>
          ) : null}
          <Button
            variant="primary"
            disabled={!canSelect}
            onPress={() => {
              if (!data || !canSelect) return;
              onSelect(data);
              onClose();
            }}
          >
            {t('settings.dirPicker.selectCurrent')}
          </Button>
        </View>
      }
    >
      <View style={{ gap: theme.space['3'] }}>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.space['2'] }}>
          <Button
            variant="ghost"
            disabled={loading || data?.parent === undefined}
            onPress={() => {
              if (data?.parent !== undefined) void load(data.parent);
            }}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space['1'] }}>
              <ArrowUp size={16} color={theme.color['text.primary']} />
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                {t('settings.dirPicker.up')}
              </Text>
            </View>
          </Button>
          <Button
            variant="ghost"
            disabled={loading || !data?.home || data.path === data.home}
            onPress={() => {
              if (data?.home) void load(data.home);
            }}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space['1'] }}>
              <House size={16} color={theme.color['text.primary']} />
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                {t('settings.dirPicker.home')}
              </Text>
            </View>
          </Button>
          {showDrives && (
            <Button
              variant="ghost"
              disabled={loading || data?.path === ''}
              onPress={() => void load('')}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space['1'] }}>
                <HardDrives size={16} color={theme.color['text.primary']} />
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'medium'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('settings.dirPicker.drives')}
                </Text>
              </View>
            </Button>
          )}
        </View>

        <Alert message={error} />

        {loading && !data ? (
          <SkeletonRows count={4} />
        ) : (data?.entries.length ?? 0) === 0 ? (
          <Text
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'], paddingVertical: theme.space['3'] },
            ]}
          >
            {t('settings.dirPicker.empty')}
          </Text>
        ) : (
          <View>
            {(data?.entries ?? []).map((entry, idx) => (
              <Pressable
                key={entry.path}
                disabled={loading}
                onPress={() => void load(entry.path)}
                style={{
                  minHeight: theme.size.touch,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: theme.space['3'],
                  paddingVertical: theme.space['2'],
                  borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                  borderTopColor: theme.color.line,
                }}
              >
                {entry.isGitRepo ? (
                  <GitBranch size={20} color={theme.color.accent} />
                ) : (
                  <Folder size={20} color={theme.color['text.secondary']} />
                )}
                <Text
                  numberOfLines={1}
                  style={[
                    styles.flex1,
                    monoStyle(theme, 'body'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {entry.name}
                </Text>
                {entry.isGitRepo && (
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      {
                        color: theme.color['text.secondary'],
                        backgroundColor: theme.color['surface.sunken'],
                        borderRadius: theme.radius.mark,
                        paddingHorizontal: theme.space['2'],
                        paddingVertical: theme.space['1'],
                      },
                    ]}
                  >
                    {t('settings.dirPicker.gitTag')}
                  </Text>
                )}
                <CaretRight size={16} color={theme.color['text.muted']} />
              </Pressable>
            ))}
          </View>
        )}
      </View>
    </BottomSheet>
  );
}

function DirectoryEditSheet({
  mount,
  onClose,
}: {
  mount: LocalMount | undefined;
  onClose: () => void;
}) {
  const theme = useTheme();
  const { client } = useQuokka();
  const [alias, setAlias] = useState(mount?.alias ?? '');
  const [mode, setMode] = useState<'read-write' | 'read-only'>(
    mount?.mode === 'read-only' ? 'read-only' : 'read-write',
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    if (!mount) return;
    setAlias(mount.alias);
    setMode(mount.mode === 'read-only' ? 'read-only' : 'read-write');
    setError(undefined);
    setBusy(false);
  }, [mount]);

  const isGit = mount ? isLocalRepo(mount) : false;
  const trimmedAlias = alias.trim();
  const nextMode: LocalMountMode = isGit ? 'git-worktree' : mode;
  const unchanged = Boolean(mount && trimmedAlias === mount.alias && nextMode === mount.mode);

  const onSave = async () => {
    if (!client || !mount || busy || !trimmedAlias || unchanged) return;
    setBusy(true);
    setError(undefined);
    const res = await client.updateLocalMount(mount.alias, {
      alias: trimmedAlias,
      ...(isGit ? {} : { mode }),
    });
    setBusy(false);
    setError(problem(res));
    if (res.ok) onClose();
  };

  const onRemove = async () => {
    if (!client || !mount || busy) return;
    setBusy(true);
    setError(undefined);
    const res = await client.removeLocalMount(mount.alias);
    setBusy(false);
    setError(problem(res));
    if (res.ok) onClose();
  };

  return (
    <BottomSheet
      open={Boolean(mount)}
      onClose={onClose}
      title={mount?.alias ?? ''}
      footer={
        <View style={{ gap: theme.space['2'] }}>
          <Button
            variant="primary"
            disabled={!client || busy || !trimmedAlias || unchanged}
            onPress={() => void onSave()}
          >
            {t('settings.dirs.save')}
          </Button>
          <Button variant="danger" disabled={!client || busy} onPress={() => void onRemove()}>
            {t('settings.mounts.remove')}
          </Button>
        </View>
      }
    >
      {mount ? (
        <View style={{ gap: theme.space['4'] }}>
          <Text
            numberOfLines={3}
            ellipsizeMode="middle"
            style={[monoStyle(theme, 'caption'), { color: theme.color['text.muted'] }]}
          >
            {mount.path}
          </Text>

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
              editable={!busy}
              placeholder={t('settings.mounts.aliasPlaceholder')}
              placeholderTextColor={theme.color['text.muted']}
              autoCapitalize="none"
              autoCorrect={false}
              style={[
                monoStyle(theme, 'body'),
                {
                  minHeight: theme.size.touch,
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
            <Text
              style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
            >
              {t('settings.dirs.aliasEditHint')}
            </Text>
          </View>

          {!isGit && (
            <View style={{ gap: theme.space['2'] }}>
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
                value={mode}
                disabled={busy}
                accessibilityLabel={t('settings.mounts.modeLabel')}
                options={[
                  { value: 'read-write', label: t('mounts.mode.readWrite') },
                  { value: 'read-only', label: t('mounts.mode.readOnly') },
                ]}
                onChange={setMode}
              />
              <Text
                style={[
                  textStyle(theme, 'caption', 'regular'),
                  { color: theme.color['text.muted'] },
                ]}
              >
                {mode === 'read-only'
                  ? t('settings.dirs.readOnlyHint')
                  : t('settings.dirs.readWriteHint')}
              </Text>
            </View>
          )}

          <Alert message={error} />
        </View>
      ) : null}
    </BottomSheet>
  );
}

function LocalDirectoriesCard({ mounts }: { mounts: LocalMount[] }) {
  const theme = useTheme();
  const { client } = useQuokka();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [editing, setEditing] = useState<LocalMount | undefined>();
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const onPicked = async (res: DirectoryBrowseResult) => {
    if (!client || adding) return;
    const effectivePath = res.isGitRepo && res.gitRoot ? res.gitRoot : res.path;
    const alias = suggestUniqueAlias(
      effectivePath,
      mounts.map((m) => m.alias),
      res.suggestedAlias,
    );
    setAdding(true);
    setError(undefined);
    const added = await client.addLocalMount({ alias, path: effectivePath });
    setAdding(false);
    setError(problem(added));
  };

  const addButton = (
    <View style={{ alignSelf: 'flex-start' }}>
      <Button
        variant="secondary"
        disabled={!client || adding}
        onPress={() => {
          setError(undefined);
          setPickerOpen(true);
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
            {t('settings.dirs.add')}
          </Text>
        </View>
      </Button>
    </View>
  );

  return (
    <View style={{ gap: theme.space['3'] }}>
      <Text
        style={[textStyle(theme, 'secondary', 'regular'), { color: theme.color['text.secondary'] }]}
      >
        {t('settings.dirs.subtitle')}
      </Text>

      {mounts.length === 0 ? (
        <Card style={[styles.borderlessCard, { padding: theme.space['4'], gap: theme.space['4'] }]}>
          <Text
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {t('settings.dirs.empty')}
          </Text>
          {addButton}
        </Card>
      ) : (
        <>
          <Card style={styles.borderlessCard}>
            {mounts.map((mount, index) => {
              const isGit = isLocalRepo(mount);
              return (
                <View
                  key={mount.alias}
                  style={{
                    paddingHorizontal: theme.space['4'],
                    paddingVertical: theme.space['3'],
                    borderTopWidth: index > 0 ? StyleSheet.hairlineWidth : 0,
                    borderTopColor: theme.color.line,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: theme.space['3'],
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
                      <Text
                        style={[
                          textStyle(theme, 'caption', 'regular'),
                          {
                            color: theme.color['text.secondary'],
                            backgroundColor: theme.color['surface.sunken'],
                            borderRadius: theme.radius.mark,
                            paddingHorizontal: theme.space['2'],
                            paddingVertical: theme.space['1'],
                          },
                        ]}
                      >
                        {isGit
                          ? t('settings.dirs.typeGitTag')
                          : mount.mode === 'read-only'
                            ? t('settings.dirs.typeFolderReadOnlyTag')
                            : t('settings.dirs.typeFolderTag')}
                      </Text>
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
                    disabled={adding}
                    onPress={() => {
                      setError(undefined);
                      setEditing(mount);
                    }}
                  >
                    {t('settings.dirs.edit')}
                  </Button>
                </View>
              );
            })}
          </Card>
          {addButton}
        </>
      )}

      <Alert message={error} />

      <DirectoryPickerSheet
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onSelect={(res) => void onPicked(res)}
      />

      <DirectoryEditSheet mount={editing} onClose={() => setEditing(undefined)} />
    </View>
  );
}

export default function ProjectsSettingsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { state } = useQuokka();
  const settings = state.settings;
  const mounts = settings?.mounts ?? [];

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
          gap: theme.space['6'],
        }}
        keyboardShouldPersistTaps="handled"
      >
        <Text
          accessibilityRole="header"
          style={[textStyle(theme, 'display', 'semibold'), { color: theme.color['text.primary'] }]}
        >
          {t('settings.nav.projects')}
        </Text>

        {state.connection === 'reconnecting' && <OfflineBanner message={t('needsYou.offline')} />}

        {!settings ? <SkeletonRows count={3} /> : <LocalDirectoriesCard mounts={mounts} />}
      </ScrollView>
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
});
