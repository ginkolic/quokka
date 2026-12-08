// Settings → Projects → 项目, on the phone (PRODUCT 3.2; DESIGN 2, 4, 7, 10, 12, 13). A project is a
// name for a set of repositories, GitHub `owner/name` or local repositories already registered;
// registering a new local folder needs its path on the computer, so it stays in the card below.
import type {
  LocalMount,
  Project,
  ProjectRepositoryChange,
  RepositorySource,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { CaretDown, CaretUp, Plus, Warning } from 'phosphor-react-native';
import { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useQuokka } from '../state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../theme/index.tsx';
import { Alert, Button, Card, Chip, SegmentedControl, Switch } from './ui.tsx';

const FOLD = 4;
type Result = { ok: true } | { ok: false; status: number; message?: string };
const problem = (res: Result) =>
  res.ok
    ? undefined
    : res.status === 0
      ? t('needsYou.actOffline')
      : (res.message ?? t('settings.failed'));

const inputStyle = (theme: ReturnType<typeof useTheme>) => ({
  minHeight: 44,
  borderRadius: theme.radius.button,
  borderWidth: StyleSheet.hairlineWidth,
  borderColor: theme.color.line,
  backgroundColor: theme.color['surface.sunken'],
  color: theme.color['text.primary'],
  paddingHorizontal: theme.space['3'],
  paddingVertical: theme.space['2'],
});

function RepoLine({
  repo,
  mounts,
}: {
  repo: { source: RepositorySource; ref: string; readonly: boolean; available?: boolean };
  mounts: LocalMount[];
}) {
  const theme = useTheme();
  const caption = textStyle(theme, 'caption', 'regular');
  const mount = repo.source === 'local' ? mounts.find((m) => m.alias === repo.ref) : undefined;
  return (
    <View style={[styles.flex1, { gap: theme.space['1'] }]}>
      <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
        <Text style={[monoStyle(theme, 'body'), { color: theme.color['text.primary'] }]}>
          {repo.ref}
        </Text>
        {repo.readonly ? (
          <Text
            style={[
              caption,
              {
                color: theme.color['text.secondary'],
                backgroundColor: theme.color['surface.sunken'],
                borderRadius: theme.radius.mark,
                paddingHorizontal: theme.space['2'],
                paddingVertical: theme.space['1'],
              },
            ]}
          >
            {t('settings.projects.readonlyTag')}
          </Text>
        ) : null}
        {repo.available === false ? (
          <View style={[styles.wrapRow, { gap: theme.space['1'] }]}>
            <Warning size={16} color={theme.color['status.needsYou']} />
            <Text style={[caption, { color: theme.color['status.needsYou'] }]}>
              {t('settings.projects.missing')}
            </Text>
          </View>
        ) : null}
      </View>
      {repo.source === 'local' ? (
        <Text
          numberOfLines={2}
          ellipsizeMode="middle"
          style={[monoStyle(theme, 'caption'), { color: theme.color['text.muted'] }]}
        >
          {mount?.path ?? ''}
        </Text>
      ) : (
        <Text style={[caption, { color: theme.color['text.muted'] }]}>
          {t('settings.projects.github')}
        </Text>
      )}
    </View>
  );
}

function ProjectEditor({
  project,
  mounts,
  onDone,
}: {
  project?: Project;
  mounts: LocalMount[];
  onDone: () => void;
}) {
  const theme = useTheme();
  const { client } = useQuokka();
  const [name, setName] = useState(project?.name ?? '');
  const [repos, setRepos] = useState<Required<ProjectRepositoryChange>[]>(
    project?.repositories.map((r) => ({ source: r.source, ref: r.ref, readonly: r.readonly })) ??
      [],
  );
  const [source, setSource] = useState<RepositorySource>('provider');
  const [githubRef, setGithubRef] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const label = [textStyle(theme, 'secondary', 'medium'), { color: theme.color['text.secondary'] }];
  const taken = new Set(repos.map((r) => `${r.source}:${r.ref.toLowerCase()}`));
  const localChoices = mounts.filter(
    (m) => m.mode === 'git-worktree' && !taken.has(`local:${m.alias.toLowerCase()}`),
  );
  const add = (repo: Required<ProjectRepositoryChange>) => {
    if (taken.has(`${repo.source}:${repo.ref.toLowerCase()}`)) return;
    setRepos([...repos, repo]);
  };

  const save = async () => {
    if (!client || saving) return;
    setSaving(true);
    setError(undefined);
    const change = { name: name.trim(), repositories: repos };
    const res = project
      ? await client.setProject(project.id, change)
      : await client.addProject(change);
    setSaving(false);
    setError(problem(res));
    if (res.ok) onDone();
  };

  return (
    <View style={{ padding: theme.space['4'], gap: theme.space['3'] }}>
      <View style={{ gap: theme.space['1'] }}>
        <Text style={label}>{t('settings.projects.nameLabel')}</Text>
        <TextInput
          value={name}
          onChangeText={setName}
          editable={!saving}
          placeholder={t('settings.projects.namePlaceholder')}
          placeholderTextColor={theme.color['text.muted']}
          style={[textStyle(theme, 'body', 'regular'), inputStyle(theme)]}
        />
      </View>

      <View style={{ gap: theme.space['1'] }}>
        <Text style={label}>{t('settings.projects.reposLabel')}</Text>
        {repos.length === 0 ? (
          <Text
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {t('settings.projects.noReposYet')}
          </Text>
        ) : (
          repos.map((repo, index) => (
            <View
              key={`${repo.source}:${repo.ref}`}
              style={[
                styles.wrapRow,
                {
                  gap: theme.space['2'],
                  paddingVertical: theme.space['2'],
                  borderTopWidth: index > 0 ? StyleSheet.hairlineWidth : 0,
                  borderTopColor: theme.color.line,
                },
              ]}
            >
              <RepoLine repo={{ ...repo, readonly: false }} mounts={mounts} />
              <Text
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {t('settings.projects.readonlyLabel')}
              </Text>
              <Switch
                checked={repo.readonly}
                disabled={saving}
                accessibilityLabel={`${t('settings.projects.readonlyLabel')} ${repo.ref}`}
                onCheckedChange={(readonly) =>
                  setRepos(repos.map((r, i) => (i === index ? { ...r, readonly } : r)))
                }
              />
              <Button
                variant="ghost"
                disabled={saving}
                onPress={() => setRepos(repos.filter((_, i) => i !== index))}
              >
                {t('settings.projects.removeRepo')}
              </Button>
            </View>
          ))
        )}
      </View>

      <View
        style={{
          gap: theme.space['3'],
          padding: theme.space['3'],
          borderRadius: theme.radius.row,
          backgroundColor: theme.color['surface.sunken'],
        }}
      >
        <SegmentedControl
          surface="page"
          value={source}
          disabled={saving}
          accessibilityLabel={t('settings.projects.addRepo')}
          options={[
            { value: 'provider', label: t('settings.projects.source.github') },
            { value: 'local', label: t('settings.projects.source.local') },
          ]}
          onChange={setSource}
        />
        {source === 'provider' ? (
          <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
            <TextInput
              value={githubRef}
              onChangeText={setGithubRef}
              editable={!saving}
              placeholder={t('settings.projects.githubPlaceholder')}
              placeholderTextColor={theme.color['text.muted']}
              autoCapitalize="none"
              autoCorrect={false}
              accessibilityLabel={t('settings.projects.githubLabel')}
              style={[monoStyle(theme, 'body'), inputStyle(theme), styles.flex1]}
            />
            <Button
              variant="secondary"
              disabled={saving || !githubRef.trim()}
              onPress={() => {
                add({ source: 'provider', ref: githubRef.trim(), readonly: false });
                setGithubRef('');
              }}
            >
              {t('settings.projects.addRepo')}
            </Button>
          </View>
        ) : localChoices.length === 0 ? (
          <Text
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {t('settings.localRepos.empty')}
          </Text>
        ) : (
          <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
            {localChoices.map((m) => (
              <Chip
                key={m.alias}
                surface="page"
                disabled={saving}
                onPress={() => add({ source: 'local', ref: m.alias, readonly: false })}
              >
                {m.alias}
              </Chip>
            ))}
          </View>
        )}
      </View>

      <Alert message={error} />
      <View style={{ flexDirection: 'row', gap: theme.space['2'] }}>
        <Button
          variant="primary"
          disabled={!client || saving || !name.trim() || repos.length === 0}
          onPress={() => void save()}
        >
          {t('settings.projects.save')}
        </Button>
        <Button variant="ghost" disabled={saving} onPress={onDone}>
          {t('common.cancel')}
        </Button>
      </View>
    </View>
  );
}

function ProjectCard({ project, mounts }: { project: Project; mounts: LocalMount[] }) {
  const theme = useTheme();
  const { client } = useQuokka();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  if (editing)
    return (
      <Card style={styles.borderless}>
        <ProjectEditor project={project} mounts={mounts} onDone={() => setEditing(false)} />
      </Card>
    );

  const shown = open ? project.repositories : project.repositories.slice(0, FOLD);
  const hidden = project.repositories.length - FOLD;
  const divider = { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.color.line };
  return (
    <Card style={styles.borderless}>
      <View
        style={[
          styles.wrapRow,
          {
            gap: theme.space['2'],
            paddingHorizontal: theme.space['4'],
            paddingVertical: theme.space['2'],
          },
        ]}
      >
        <Text
          accessibilityRole="header"
          style={[textStyle(theme, 'body', 'semibold'), { color: theme.color['text.primary'] }]}
        >
          {project.name}
        </Text>
        <Text
          style={[
            textStyle(theme, 'caption', 'regular'),
            styles.flex1,
            { color: theme.color['text.muted'] },
          ]}
        >
          {t('settings.projects.repoCount', { count: project.repositories.length })}
        </Text>
        {confirming ? null : (
          <>
            <Button variant="ghost" onPress={() => setEditing(true)}>
              {t('settings.projects.edit')}
            </Button>
            <Button variant="ghost" onPress={() => setConfirming(true)}>
              {t('settings.projects.remove')}
            </Button>
          </>
        )}
      </View>
      {confirming ? (
        <View style={[{ gap: theme.space['2'], padding: theme.space['4'] }, divider]}>
          <Text
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {t('settings.projects.removeConfirm', { name: project.name })}
          </Text>
          <View style={{ flexDirection: 'row', gap: theme.space['2'] }}>
            <Button
              variant="danger"
              disabled={!client || busy}
              onPress={() => {
                if (!client) return;
                setBusy(true);
                void client.removeProject(project.id).then((res) => {
                  setBusy(false);
                  setError(problem(res));
                });
              }}
            >
              {t('settings.projects.remove')}
            </Button>
            <Button variant="ghost" disabled={busy} onPress={() => setConfirming(false)}>
              {t('common.cancel')}
            </Button>
          </View>
        </View>
      ) : null}
      {shown.map((repo) => (
        <View
          key={`${repo.source}:${repo.ref}`}
          style={[
            { paddingHorizontal: theme.space['4'], paddingVertical: theme.space['3'] },
            divider,
          ]}
        >
          <RepoLine repo={repo} mounts={mounts} />
        </View>
      ))}
      {hidden > 0 ? (
        <View style={[{ alignItems: 'flex-start', paddingHorizontal: theme.space['2'] }, divider]}>
          <Button variant="ghost" onPress={() => setOpen(!open)}>
            {open ? t('settings.projects.less') : t('settings.projects.more', { count: hidden })}
          </Button>
        </View>
      ) : null}
      {error ? (
        <View style={{ padding: theme.space['4'] }}>
          <Alert message={error} />
        </View>
      ) : null}
    </Card>
  );
}

export function ProjectsCard({ projects, mounts }: { projects: Project[]; mounts: LocalMount[] }) {
  const theme = useTheme();
  const [expanded, setExpanded] = useState(projects.length > 0);
  const [adding, setAdding] = useState(false);
  const isOpen = expanded || adding;
  return (
    <View style={{ gap: theme.space['2'] }}>
      <Card style={styles.borderless}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: isOpen }}
          onPress={() => setExpanded((prev) => !prev)}
          style={{
            minHeight: theme.size.touch,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: theme.space['3'],
            paddingHorizontal: theme.space['4'],
            paddingVertical: theme.space['3'],
          }}
        >
          <View style={[styles.flex1, { gap: theme.space['1'] }]}>
            <Text
              style={[
                textStyle(theme, 'secondary', 'semibold'),
                { color: theme.color['text.primary'] },
              ]}
            >
              {t('settings.projects.title')}
            </Text>
            <Text
              style={[
                textStyle(theme, 'caption', 'regular'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {t('settings.projects.advancedHint')}
            </Text>
          </View>
          {isOpen ? (
            <CaretUp size={16} color={theme.color['text.muted']} />
          ) : (
            <CaretDown size={16} color={theme.color['text.muted']} />
          )}
        </Pressable>
      </Card>
      {isOpen ? (
        <>
          {projects.length === 0 && !adding ? (
            <Card style={styles.borderless}>
              <Text
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  {
                    color: theme.color['text.secondary'],
                    paddingHorizontal: theme.space['4'],
                    paddingVertical: theme.space['3'],
                  },
                ]}
              >
                {t('settings.projects.empty')}
              </Text>
            </Card>
          ) : null}
          {projects.map((project) => (
            <ProjectCard key={project.id} project={project} mounts={mounts} />
          ))}
          {adding ? (
            <Card style={styles.borderless}>
              <ProjectEditor mounts={mounts} onDone={() => setAdding(false)} />
            </Card>
          ) : (
            <View style={{ alignSelf: 'flex-start' }}>
              <Button variant="secondary" onPress={() => setAdding(true)}>
                <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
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
          )}
        </>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  borderless: { borderWidth: 0, overflow: 'hidden' },
  flex1: { flex: 1 },
  wrapRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' },
});
