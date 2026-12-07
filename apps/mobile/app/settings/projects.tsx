// Settings → Projects: projects, unassigned local repositories, and local folders (PRODUCT 3.2;
// DESIGN 2, 7, 10, 12, 13, 15).
import type { LocalMount, LocalMountMode, Project } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { Stack } from 'expo-router';
import { Plus, Warning } from 'phosphor-react-native';
import { useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ProjectsCard } from '../../src/components/settings-projects.tsx';
import {
  Alert,
  Button,
  Card,
  OfflineBanner,
  SegmentedControl,
  SkeletonRows,
} from '../../src/components/ui.tsx';
import { useQuokka } from '../../src/state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../../src/theme/index.tsx';

const isLocalRepo = (m: LocalMount) => m.mode === 'git-worktree';

function LocalDirsCard({
  kind,
  mounts,
  projects,
}: {
  kind: 'repos' | 'folders';
  mounts: LocalMount[];
  projects: Project[];
}) {
  const theme = useTheme();
  const { client } = useQuokka();
  const inProject = useMemo(
    () =>
      new Set(
        projects.flatMap((p) =>
          p.repositories.filter((r) => r.source === 'local').map((r) => r.ref),
        ),
      ),
    [projects],
  );
  const shown =
    kind === 'repos'
      ? mounts.filter((m) => isLocalRepo(m) && !inProject.has(m.alias))
      : mounts.filter((m) => !isLocalRepo(m));

  const [formOpen, setFormOpen] = useState(false);
  const [alias, setAlias] = useState('');
  const [mountPath, setMountPath] = useState('');
  const [mode, setMode] = useState<LocalMountMode>(kind === 'repos' ? 'git-worktree' : 'read-only');
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();

  const copy =
    kind === 'repos'
      ? {
          title: t('settings.localRepos.title'),
          subtitle: t('settings.localRepos.subtitle'),
          empty: t('settings.localRepos.empty'),
          add: t('settings.localRepos.add'),
          aliasPlaceholder: t('settings.localRepos.aliasPlaceholder'),
          pathPlaceholder: t('settings.localRepos.pathPlaceholder'),
        }
      : {
          title: t('settings.folders.title'),
          subtitle: t('settings.mounts.subtitle'),
          empty: t('settings.folders.empty'),
          add: t('settings.folders.add'),
          aliasPlaceholder: t('settings.mounts.aliasPlaceholder'),
          pathPlaceholder: t('settings.mounts.pathPlaceholder'),
        };

  const folderModeOptions = useMemo(
    () => [
      { value: 'read-only' as const, label: t('mounts.mode.readOnly') },
      { value: 'read-write' as const, label: t('mounts.mode.readWrite') },
    ],
    [],
  );

  const closeForm = () => {
    setFormOpen(false);
    setAlias('');
    setMountPath('');
    setMode(kind === 'repos' ? 'git-worktree' : 'read-only');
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
          {copy.title}
        </Text>
        <Text
          style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
        >
          {copy.subtitle}
        </Text>
      </View>
      <Card style={styles.borderlessCard}>
        {shown.length === 0 ? (
          <View style={{ paddingHorizontal: theme.space['4'], paddingVertical: theme.space['3'] }}>
            <Text
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {copy.empty}
            </Text>
          </View>
        ) : (
          shown.map((mount, idx) => {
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
                    {kind === 'folders' && (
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
                          {t(
                            mount.mode === 'read-write'
                              ? 'mounts.mode.readWrite'
                              : 'mounts.mode.readOnly',
                          )}
                        </Text>
                      </View>
                    )}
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
                placeholder={copy.aliasPlaceholder}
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
                placeholder={copy.pathPlaceholder}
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

            {kind === 'folders' && (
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
                  options={folderModeOptions}
                  value={mode === 'read-write' ? 'read-write' : 'read-only'}
                  disabled={saving}
                  accessibilityLabel={t('settings.mounts.modeLabel')}
                  onChange={(next) => setMode(next)}
                />
              </View>
            )}

            <Alert message={error} />

            <View style={{ flexDirection: 'row', gap: theme.space['2'] }}>
              <Button
                variant="primary"
                disabled={!client || saving || !alias.trim() || !mountPath.trim()}
                onPress={() => void onAdd()}
              >
                {copy.add}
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
                  {copy.add}
                </Text>
              </View>
            </Button>
          </View>
        </>
      )}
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
            <ProjectsCard projects={projects} mounts={mounts} />
            <LocalDirsCard kind="repos" mounts={mounts} projects={projects} />
            <LocalDirsCard kind="folders" mounts={mounts} projects={projects} />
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
