// Settings → Projects on phone (PRODUCT 3.2; DESIGN 1.1, 1.5, 2, 7, 10, 12, 13, 15):
// Flat list of authorized projects, each holding one or more local folders (Git repositories or
// ordinary folders). Pressing New project opens the host directory browser sheet and creates a
// single-folder project in one step. Tapping Edit opens a sheet to rename the project, toggle
// read-only per folder, add or remove folders, or delete the project.
import { suggestProjectNameFromPath } from '@quokka/client-core';
import type {
  DirectoryBrowseResult,
  Project,
  ProjectRepository,
  ProjectRepositoryChange,
} from '@quokka/protocol';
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

function folderTagLabel(repo: ProjectRepository): string {
  const isGit = repo.source === 'provider' || repo.mode === 'git-worktree';
  if (isGit) {
    return repo.readonly
      ? t('settings.projects.typeGitReadOnlyTag')
      : t('settings.projects.typeGitWriteTag');
  }
  return t('settings.projects.typeFolderWriteTag');
}

interface DraftFolder {
  key: string;
  source: 'provider' | 'local';
  ref?: string;
  path?: string;
  isGit: boolean;
  readonly: boolean;
}

function toDraftFolders(project: Project): DraftFolder[] {
  return project.repositories.map((r, idx) => ({
    key: `${r.source}:${r.ref}:${idx}`,
    source: r.source,
    ref: r.ref,
    ...(r.path ? { path: r.path } : {}),
    isGit: r.source === 'provider' || r.mode === 'git-worktree',
    readonly: r.readonly,
  }));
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

function ProjectEditSheet({
  project,
  onClose,
  onPickFolder,
  appendedFolder,
  onConsumeAppended,
}: {
  project: Project | undefined;
  onClose: () => void;
  onPickFolder: () => void;
  appendedFolder: DirectoryBrowseResult | undefined;
  onConsumeAppended: () => void;
}) {
  const theme = useTheme();
  const { client } = useQuokka();
  const [name, setName] = useState(project?.name ?? '');
  const [folders, setFolders] = useState<DraftFolder[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    if (!project) return;
    setName(project.name);
    setFolders(toDraftFolders(project));
    setError(undefined);
    setBusy(false);
  }, [project]);

  useEffect(() => {
    if (!project || !appendedFolder) return;
    const effectivePath =
      appendedFolder.isGitRepo && appendedFolder.gitRoot
        ? appendedFolder.gitRoot
        : appendedFolder.path;
    const normalized = effectivePath.trim().toLowerCase();
    setFolders((prev) => {
      if (prev.some((f) => f.path && f.path.trim().toLowerCase() === normalized)) return prev;
      const label =
        appendedFolder.suggestedAlias ||
        effectivePath
          .replace(/[\\/]+$/, '')
          .split(/[\\/]/)
          .pop() ||
        'folder';
      return [
        ...prev,
        {
          key: `new:${effectivePath}:${Date.now()}`,
          source: 'local',
          ref: label,
          path: effectivePath,
          isGit: appendedFolder.isGitRepo,
          readonly: false,
        },
      ];
    });
    onConsumeAppended();
  }, [project, appendedFolder, onConsumeAppended]);

  const trimmedName = name.trim();

  const onSave = async () => {
    if (!client || !project || busy || !trimmedName || folders.length === 0) return;
    setBusy(true);
    setError(undefined);
    const repositories: ProjectRepositoryChange[] = folders.map((f) => ({
      source: f.source,
      ...(f.path ? { path: f.path } : {}),
      ...(f.ref && !f.key.startsWith('new:') ? { ref: f.ref } : {}),
      readonly: f.isGit && f.readonly,
    }));
    const res = await client.setProject(project.id, { name: trimmedName, repositories });
    setBusy(false);
    setError(problem(res));
    if (res.ok) onClose();
  };

  const onRemove = async () => {
    if (!client || !project || busy) return;
    setBusy(true);
    setError(undefined);
    const res = await client.removeProject(project.id);
    setBusy(false);
    setError(problem(res));
    if (res.ok) onClose();
  };

  return (
    <BottomSheet
      open={Boolean(project)}
      onClose={onClose}
      title={project?.name ?? ''}
      scrollable
      footer={
        <View style={{ gap: theme.space['2'] }}>
          <Button
            variant="primary"
            disabled={!client || busy || !trimmedName || folders.length === 0}
            onPress={() => void onSave()}
          >
            {t('settings.dirs.save')}
          </Button>
          <Button variant="danger" disabled={!client || busy} onPress={() => void onRemove()}>
            {t('settings.projects.delete')}
          </Button>
        </View>
      }
    >
      {project ? (
        <View style={{ gap: theme.space['4'] }}>
          <View style={{ gap: theme.space['1'] }}>
            <Text
              style={[
                textStyle(theme, 'secondary', 'medium'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {t('settings.projects.nameLabel')}
            </Text>
            <TextInput
              value={name}
              onChangeText={setName}
              editable={!busy}
              maxLength={40}
              placeholder={t('settings.projects.namePlaceholder')}
              placeholderTextColor={theme.color['text.muted']}
              style={[
                textStyle(theme, 'body', 'regular'),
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

          <View style={{ gap: theme.space['2'] }}>
            <Text
              style={[
                textStyle(theme, 'secondary', 'medium'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {t('settings.projects.foldersLabel', { count: folders.length })}
            </Text>
            {folders.map((folder, idx) => (
              <View
                key={folder.key}
                style={{
                  borderRadius: theme.radius.row,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: theme.color.line,
                  backgroundColor: theme.color['surface.sunken'],
                  padding: theme.space['3'],
                  gap: theme.space['2'],
                }}
              >
                <View style={{ gap: theme.space['1'] }}>
                  <Text style={[monoStyle(theme, 'body'), { color: theme.color['text.primary'] }]}>
                    {folder.ref || folder.path}
                  </Text>
                  {Boolean(folder.path) && (
                    <Text
                      numberOfLines={2}
                      ellipsizeMode="middle"
                      style={[monoStyle(theme, 'caption'), { color: theme.color['text.muted'] }]}
                    >
                      {folder.path}
                    </Text>
                  )}
                </View>
                {(folder.isGit || folders.length > 1) && (
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: theme.space['2'],
                    }}
                  >
                    {folder.isGit && (
                      <SegmentedControl
                        surface="page"
                        value={folder.readonly ? 'readonly' : 'writable'}
                        disabled={busy}
                        accessibilityLabel={t('settings.projects.accessLabel')}
                        options={[
                          { value: 'writable', label: t('settings.projects.writable') },
                          { value: 'readonly', label: t('settings.projects.readonly') },
                        ]}
                        onChange={(value) => {
                          setFolders((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, readonly: value === 'readonly' } : item,
                            ),
                          );
                        }}
                      />
                    )}
                    {folders.length > 1 && (
                      <Button
                        variant="ghost"
                        disabled={busy}
                        onPress={() => setFolders((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        {t('settings.projects.removeFolder')}
                      </Button>
                    )}
                  </View>
                )}
              </View>
            ))}

            <View style={{ alignSelf: 'flex-start' }}>
              <Button variant="secondary" disabled={busy} onPress={onPickFolder}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space['2'] }}>
                  <Plus size={16} color={theme.color['text.primary']} />
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'medium'),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {t('settings.projects.addFolder')}
                  </Text>
                </View>
              </Button>
            </View>
          </View>

          <Alert message={error} />
        </View>
      ) : null}
    </BottomSheet>
  );
}

function ProjectsCard({ projects }: { projects: Project[] }) {
  const theme = useTheme();
  const { client } = useQuokka();
  const [pickerPurpose, setPickerPurpose] = useState<'new' | 'append' | null>(null);
  const [editing, setEditing] = useState<Project | undefined>();
  const [appendedFolder, setAppendedFolder] = useState<DirectoryBrowseResult | undefined>();
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const onPicked = async (res: DirectoryBrowseResult) => {
    if (pickerPurpose === 'append') {
      setAppendedFolder(res);
      return;
    }
    if (!client || adding) return;
    const effectivePath = res.isGitRepo && res.gitRoot ? res.gitRoot : res.path;
    const name = suggestProjectNameFromPath(
      effectivePath,
      projects.map((p) => p.name),
      res.suggestedAlias,
    );
    setAdding(true);
    setError(undefined);
    const added = await client.addProject({
      name,
      repositories: [{ source: 'local', path: effectivePath, readonly: false }],
    });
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
          setPickerPurpose('new');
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
            {t('settings.projects.add')}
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
        {t('settings.projects.subtitle')}
      </Text>

      {projects.length === 0 ? (
        <Card style={[styles.borderlessCard, { padding: theme.space['4'], gap: theme.space['4'] }]}>
          <Text
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {t('settings.projects.empty')}
          </Text>
          {addButton}
        </Card>
      ) : (
        <>
          <Card style={styles.borderlessCard}>
            {projects.map((project, index) => (
              <View
                key={project.id}
                style={{
                  paddingHorizontal: theme.space['4'],
                  paddingVertical: theme.space['3'],
                  borderTopWidth: index > 0 ? StyleSheet.hairlineWidth : 0,
                  borderTopColor: theme.color.line,
                  gap: theme.space['2'],
                }}
              >
                <View
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: theme.space['2'],
                  }}
                >
                  <View
                    style={[
                      styles.flex1,
                      {
                        flexDirection: 'row',
                        flexWrap: 'wrap',
                        alignItems: 'center',
                        gap: theme.space['2'],
                      },
                    ]}
                  >
                    <Folder size={16} color={theme.color['text.secondary']} />
                    <Text
                      style={[
                        textStyle(theme, 'heading', 'semibold'),
                        { color: theme.color['text.primary'] },
                      ]}
                    >
                      {project.name}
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
                      {t('settings.projects.folderCount', {
                        count: project.repositories.length,
                      })}
                    </Text>
                  </View>
                  <Button
                    variant="ghost"
                    disabled={adding}
                    onPress={() => {
                      setError(undefined);
                      setEditing(project);
                    }}
                  >
                    {t('settings.dirs.edit')}
                  </Button>
                </View>

                <View
                  style={{
                    borderLeftWidth: 2,
                    borderLeftColor: theme.color.line,
                    paddingLeft: theme.space['3'],
                    gap: theme.space['2'],
                  }}
                >
                  {project.repositories.map((repo) => (
                    <View key={`${repo.source}:${repo.ref}`} style={{ gap: theme.space['1'] }}>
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
                          {repo.ref}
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
                          {folderTagLabel(repo)}
                        </Text>
                        {repo.source === 'local' && repo.available === false && (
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
                      {Boolean(repo.path) && (
                        <Text
                          numberOfLines={2}
                          ellipsizeMode="middle"
                          style={[
                            monoStyle(theme, 'caption'),
                            { color: theme.color['text.muted'] },
                          ]}
                        >
                          {repo.path}
                        </Text>
                      )}
                    </View>
                  ))}
                </View>
              </View>
            ))}
          </Card>
          {addButton}
        </>
      )}

      <Alert message={error} />

      <DirectoryPickerSheet
        open={pickerPurpose !== null}
        onClose={() => setPickerPurpose(null)}
        onSelect={(res) => void onPicked(res)}
      />

      <ProjectEditSheet
        project={editing}
        onClose={() => setEditing(undefined)}
        onPickFolder={() => setPickerPurpose('append')}
        appendedFolder={appendedFolder}
        onConsumeAppended={() => setAppendedFolder(undefined)}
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

        {state.connection === 'reconnecting' && (
          <OfflineBanner
            message={t(state.items === undefined ? 'needsYou.readOffline' : 'needsYou.offline')}
          />
        )}

        {!settings ? <SkeletonRows count={3} /> : <ProjectsCard projects={projects} />}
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
