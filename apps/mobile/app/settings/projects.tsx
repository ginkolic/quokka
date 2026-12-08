// Settings → Directories & Projects on phone (PRODUCT 3.2; DESIGN 2, 7, 10, 12, 13, 15):
// Unified local directory list with a host directory browser sheet (no manual path typing on a
// phone keyboard), automatic Git detection and alias suggestion, followed by multi-repo projects.
import type { DirectoryBrowseResult, LocalMount, LocalMountMode, Project } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { Stack } from 'expo-router';
import {
  ArrowUp,
  CaretRight,
  CheckCircle,
  Folder,
  FolderOpen,
  GitBranch,
  HardDrives,
  House,
  Plus,
  Warning,
} from 'phosphor-react-native';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ProjectsCard } from '../../src/components/settings-projects.tsx';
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

function DirectoryPickerSheet({
  open,
  initialPath,
  onClose,
  onSelect,
}: {
  open: boolean;
  initialPath?: string;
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
        setError(
          res.status === 0 ? t('needsYou.actOffline') : (res.message ?? t('settings.failed')),
        );
      }
    },
    [client],
  );

  useEffect(() => {
    if (!open) return;
    void load(initialPath?.trim() ? initialPath.trim() : undefined);
  }, [open, initialPath, load]);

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

function LocalDirectoriesCard({ mounts, projects }: { mounts: LocalMount[]; projects: Project[] }) {
  const theme = useTheme();
  const { client } = useQuokka();
  const projectNamesByAlias = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const p of projects) {
      for (const r of p.repositories) {
        if (r.source !== 'local') continue;
        const list = map.get(r.ref) ?? [];
        list.push(p.name);
        map.set(r.ref, list);
      }
    }
    return map;
  }, [projects]);

  const [formOpen, setFormOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [mountPath, setMountPath] = useState('');
  const [alias, setAlias] = useState('');
  const [aliasEdited, setAliasEdited] = useState(false);
  const [mode, setMode] = useState<LocalMountMode>('read-only');
  const [probe, setProbe] = useState<DirectoryBrowseResult | undefined>();
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();

  const modeOptions = useMemo(() => {
    const base: { value: LocalMountMode; label: string }[] = [
      { value: 'read-only', label: t('mounts.mode.readOnly') },
      { value: 'read-write', label: t('mounts.mode.readWrite') },
    ];
    if (probe?.isGitRepo || mode === 'git-worktree') {
      return [{ value: 'git-worktree' as const, label: t('settings.dirs.typeGitTag') }, ...base];
    }
    return base;
  }, [probe?.isGitRepo, mode]);

  const applyProbe = (res: DirectoryBrowseResult) => {
    const effective = res.isGitRepo && res.gitRoot ? res.gitRoot : res.path;
    setProbe(res);
    setMountPath(effective);
    setError(undefined);
    if (!aliasEdited) setAlias(res.suggestedAlias ?? suggestAlias(effective));
    if (!res.sensitive) setMode(res.isGitRepo ? 'git-worktree' : 'read-only');
  };

  const closeForm = () => {
    setFormOpen(false);
    setMountPath('');
    setAlias('');
    setAliasEdited(false);
    setMode('read-only');
    setProbe(undefined);
    setError(undefined);
  };

  const effectiveAlias = alias.trim() || suggestAlias(mountPath);

  const onAdd = async () => {
    if (!client || saving || !effectiveAlias || !mountPath.trim() || probe?.sensitive) return;
    setSaving(true);
    setError(undefined);
    const res = await client.addLocalMount({
      alias: effectiveAlias,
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
          {t('settings.dirs.title')}
        </Text>
        <Text
          style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
        >
          {t('settings.dirs.subtitle')}
        </Text>
      </View>

      <Card style={styles.borderlessCard}>
        {mounts.length === 0 && !formOpen ? (
          <View style={{ paddingHorizontal: theme.space['4'], paddingVertical: theme.space['3'] }}>
            <Text
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {t('settings.dirs.empty')}
            </Text>
          </View>
        ) : (
          mounts.map((mount, idx) => {
            const belongsTo = projectNamesByAlias.get(mount.alias) ?? [];
            const isGit = isLocalRepo(mount);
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
                        : t(
                            mount.mode === 'read-write'
                              ? 'mounts.mode.readWrite'
                              : 'mounts.mode.readOnly',
                          )}
                    </Text>
                    {belongsTo.map((projectName) => (
                      <Text
                        key={projectName}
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
                        {t('settings.dirs.inProjectTag', { name: projectName })}
                      </Text>
                    ))}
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
                  onPress={async () => {
                    if (!client) return;
                    setRemoving(mount.alias);
                    setError(undefined);
                    const res = await client.removeLocalMount(mount.alias);
                    setRemoving(undefined);
                    if (!res.ok) {
                      setError(
                        res.status === 0
                          ? t('needsYou.actOffline')
                          : (res.message ?? t('settings.failed')),
                      );
                    }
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
              borderTopWidth: mounts.length > 0 ? StyleSheet.hairlineWidth : 0,
              borderTopColor: theme.color.line,
            }}
          >
            <View style={{ alignSelf: 'flex-start' }}>
              <Button variant="secondary" disabled={saving} onPress={() => setPickerOpen(true)}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space['2'] }}>
                  <FolderOpen size={16} color={theme.color['text.primary']} />
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'medium'),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {mountPath.trim()
                      ? t('settings.dirs.changeFolder')
                      : t('settings.dirs.browseFolder')}
                  </Text>
                </View>
              </Button>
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
                onChangeText={(next) => {
                  setMountPath(next);
                  setProbe(undefined);
                  if (!aliasEdited) setAlias(suggestAlias(next));
                }}
                editable={!saving}
                placeholder={t('settings.mounts.pathPlaceholder')}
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
              {probe?.isGitRepo && (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space['1'] }}>
                  <CheckCircle size={16} color={theme.color['status.done']} />
                  <Text
                    style={[
                      styles.flex1,
                      textStyle(theme, 'caption', 'regular'),
                      { color: theme.color['status.done'] },
                    ]}
                  >
                    {t('settings.dirs.detectedGit')}
                  </Text>
                </View>
              )}
            </View>

            {mountPath.trim().length > 0 && (
              <>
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
                    onChangeText={(next) => {
                      setAlias(next);
                      setAliasEdited(Boolean(next.trim()));
                    }}
                    editable={!saving}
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
                </View>
              </>
            )}

            <Alert message={error} />

            <View style={{ flexDirection: 'row', gap: theme.space['2'] }}>
              <Button
                variant="primary"
                disabled={!client || saving || !effectiveAlias || !mountPath.trim()}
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
                  {t('settings.dirs.add')}
                </Text>
              </View>
            </Button>
          </View>
        </>
      )}

      <DirectoryPickerSheet
        open={pickerOpen}
        initialPath={mountPath}
        onClose={() => setPickerOpen(false)}
        onSelect={applyProbe}
      />
    </View>
  );
}

export default function ProjectsSettingsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { state } = useQuokka();
  const settings = state.settings;
  const projects = settings?.projects ?? [];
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

        {!settings ? (
          <SkeletonRows count={3} />
        ) : (
          <>
            <LocalDirectoriesCard mounts={mounts} projects={projects} />
            <ProjectsCard projects={projects} mounts={mounts} />
          </>
        )}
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
