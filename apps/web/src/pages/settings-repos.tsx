// Settings → Projects: projects, local repositories that belong to no project, and local folders
// (PRODUCT 3.2). A project is a name for a set of repositories; it lives only here. Remote addresses
// are never shown: a local repository shows the path the user registered, a GitHub one says GitHub.
import {
  addLocalMount,
  addProject,
  removeLocalMount,
  removeProject,
  setProject,
} from '@quokka/client-core';
import type {
  LocalMount,
  LocalMountMode,
  Project,
  ProjectRepositoryChange,
  RepositorySource,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { Plus, Warning } from '@phosphor-icons/react';
import { useId, useMemo, useState } from 'react';
import {
  Alert,
  Button,
  cardClass,
  fieldClass,
  noteClass,
  SegmentedControl,
  SelectField,
  Switch,
} from '../components/ui.tsx';

type Result = { ok: true } | { ok: false; status: number; message?: string };
const problem = (result: Result) =>
  result.ok
    ? undefined
    : result.status === 0
      ? t('needsYou.actOffline')
      : (result.message ?? t('settings.failed'));

/** How many repositories a project shows before folding the rest. */
export const PROJECT_FOLD = 4;
const NEW_LOCAL = '__new__';
const tagClass = 'rounded-mark bg-surface-sunken px-2 py-1 text-caption text-text-secondary';
const headingClass = 'text-secondary font-semibold text-text-secondary';
const labelClass = 'text-secondary font-medium text-text-secondary';
const rowClass = 'flex flex-wrap items-start justify-between gap-3 px-4 py-4 tablet:flex-nowrap';

const isLocalRepo = (m: LocalMount) => m.mode === 'git-worktree';

/** One repository line: its name, 默认只读, and where it is (path for a local one, else GitHub). */
function RepoLine({
  repo,
  mounts,
}: {
  repo: { source: RepositorySource; ref: string; readonly: boolean; available?: boolean };
  mounts: LocalMount[];
}) {
  const mount = repo.source === 'local' ? mounts.find((m) => m.alias === repo.ref) : undefined;
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono font-medium [overflow-wrap:anywhere] text-text-primary">
          {repo.ref}
        </span>
        {repo.readonly && <span className={tagClass}>{t('settings.projects.readonlyTag')}</span>}
        {repo.available === false && (
          <span className="inline-flex items-center gap-1 text-caption text-status-needs-you">
            <Warning aria-hidden size={16} className="shrink-0" />
            {t('settings.projects.missing')}
          </span>
        )}
      </div>
      {repo.source === 'local' ? (
        <span className="font-mono text-caption break-all text-text-muted">
          {mount?.path ?? ''}
        </span>
      ) : (
        <span className="text-caption text-text-muted">{t('settings.projects.github')}</span>
      )}
    </div>
  );
}

/** A new or changed project: its name and repositories, saved together. */
function ProjectEditor({
  project,
  mounts,
  onDone,
}: {
  project?: Project;
  mounts: LocalMount[];
  onDone: () => void;
}) {
  const [name, setName] = useState(project?.name ?? '');
  const [repos, setRepos] = useState<Required<ProjectRepositoryChange>[]>(
    project?.repositories.map((r) => ({ source: r.source, ref: r.ref, readonly: r.readonly })) ??
      [],
  );
  const [source, setSource] = useState<RepositorySource>('provider');
  const [githubRef, setGithubRef] = useState('');
  const [localPick, setLocalPick] = useState('');
  const [newAlias, setNewAlias] = useState('');
  const [newPath, setNewPath] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const ids = { name: useId(), github: useId(), local: useId(), alias: useId(), path: useId() };

  const localOptions = useMemo(() => {
    const taken = new Set(repos.filter((r) => r.source === 'local').map((r) => r.ref));
    return [
      ...mounts
        .filter((m) => isLocalRepo(m) && !taken.has(m.alias))
        .map((m) => ({ value: m.alias, label: m.alias })),
      { value: NEW_LOCAL, label: t('settings.projects.localNew') },
    ];
  }, [mounts, repos]);
  const pick = localPick || localOptions[0]!.value;

  const addRepo = (repo: Required<ProjectRepositoryChange>) => {
    if (
      repos.some((r) => r.source === repo.source && r.ref.toLowerCase() === repo.ref.toLowerCase())
    )
      return;
    setRepos([...repos, repo]);
  };

  const onAdd = () => {
    setError(undefined);
    if (source === 'provider') {
      const ref = githubRef.trim();
      if (!ref) return;
      addRepo({ source: 'provider', ref, readonly: false });
      setGithubRef('');
      return;
    }
    if (pick !== NEW_LOCAL) {
      addRepo({ source: 'local', ref: pick, readonly: false });
      setLocalPick('');
      return;
    }
    // Registering a new local repository and putting it in the project is one step for the user.
    const alias = newAlias.trim();
    const path = newPath.trim();
    if (!alias || !path) return;
    setSaving(true);
    void addLocalMount({ alias, path, mode: 'git-worktree' satisfies LocalMountMode }).then(
      (result) => {
        setSaving(false);
        setError(problem(result));
        if (!result.ok) return;
        addRepo({ source: 'local', ref: alias, readonly: false });
        setNewAlias('');
        setNewPath('');
        setLocalPick('');
      },
    );
  };

  const save = () => {
    setSaving(true);
    setError(undefined);
    const change = { name: name.trim(), repositories: repos };
    void (project ? setProject(project.id, change) : addProject(change)).then((result) => {
      setSaving(false);
      setError(problem(result));
      if (result.ok) onDone();
    });
  };

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (!saving) save();
      }}
      className="flex flex-col gap-4 px-4 py-4"
    >
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.name} className={labelClass}>
          {t('settings.projects.nameLabel')}
        </label>
        <input
          id={ids.name}
          type="text"
          required
          value={name}
          disabled={saving}
          placeholder={t('settings.projects.namePlaceholder')}
          autoComplete="off"
          onChange={(event) => setName(event.target.value)}
          className={fieldClass}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className={labelClass}>{t('settings.projects.reposLabel')}</span>
        <div className={`${cardClass} flex flex-col divide-y divide-line overflow-hidden`}>
          {repos.length === 0 ? (
            <p className="px-4 py-4 text-secondary text-text-secondary">
              {t('settings.projects.noReposYet')}
            </p>
          ) : (
            repos.map((repo, index) => {
              const switchLabel = `${t('settings.projects.readonlyLabel')} ${repo.ref}`;
              return (
                <div key={`${repo.source}:${repo.ref}`} className={`${rowClass} items-center`}>
                  <RepoLine repo={{ ...repo, readonly: false }} mounts={mounts} />
                  <div className="flex items-center gap-2">
                    <span className="text-secondary text-text-secondary" aria-hidden>
                      {t('settings.projects.readonlyLabel')}
                    </span>
                    <Switch
                      checked={repo.readonly}
                      disabled={saving}
                      aria-label={switchLabel}
                      onCheckedChange={(readonly) =>
                        setRepos(repos.map((r, i) => (i === index ? { ...r, readonly } : r)))
                      }
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={saving}
                      onClick={() => setRepos(repos.filter((_, i) => i !== index))}
                    >
                      {t('settings.projects.removeRepo')}
                    </Button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      <div className="flex flex-col gap-3 rounded-card bg-surface-sunken/40 p-4">
        <SegmentedControl
          aria-label={t('settings.projects.addRepo')}
          value={source}
          onChange={setSource}
          disabled={saving}
          options={[
            { value: 'provider', label: t('settings.projects.source.github') },
            { value: 'local', label: t('settings.projects.source.local') },
          ]}
        />
        {source === 'provider' ? (
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.github} className={labelClass}>
              {t('settings.projects.githubLabel')}
            </label>
            <input
              id={ids.github}
              type="text"
              value={githubRef}
              disabled={saving}
              placeholder={t('settings.projects.githubPlaceholder')}
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
              onChange={(event) => setGithubRef(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  onAdd();
                }
              }}
              className={`${fieldClass} font-mono`}
            />
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <label htmlFor={ids.local} className={labelClass}>
                {t('settings.projects.localPick')}
              </label>
              <SelectField
                id={ids.local}
                value={pick}
                disabled={saving}
                mono
                options={localOptions}
                onValueChange={setLocalPick}
              />
            </div>
            {pick === NEW_LOCAL && (
              <div className="grid grid-cols-1 gap-3 tablet:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                <div className="flex flex-col gap-1">
                  <label htmlFor={ids.alias} className={labelClass}>
                    {t('settings.mounts.aliasLabel')}
                  </label>
                  <input
                    id={ids.alias}
                    type="text"
                    value={newAlias}
                    disabled={saving}
                    placeholder={t('settings.localRepos.aliasPlaceholder')}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoComplete="off"
                    onChange={(event) => setNewAlias(event.target.value)}
                    className={`${fieldClass} font-mono`}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor={ids.path} className={labelClass}>
                    {t('settings.mounts.pathLabel')}
                  </label>
                  <input
                    id={ids.path}
                    type="text"
                    value={newPath}
                    disabled={saving}
                    placeholder={t('settings.localRepos.pathPlaceholder')}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoComplete="off"
                    onChange={(event) => setNewPath(event.target.value)}
                    className={`${fieldClass} font-mono`}
                  />
                </div>
              </div>
            )}
          </div>
        )}
        <div className="flex">
          <Button
            type="button"
            variant="secondary"
            disabled={
              saving ||
              (source === 'provider'
                ? !githubRef.trim()
                : pick === NEW_LOCAL && (!newAlias.trim() || !newPath.trim()))
            }
            onClick={onAdd}
          >
            <Plus aria-hidden size={16} />
            <span>{t('settings.projects.addRepo')}</span>
          </Button>
        </div>
      </div>

      <Alert message={error} />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          variant="primary"
          disabled={saving || !name.trim() || repos.length === 0}
        >
          {t('settings.projects.save')}
        </Button>
        <Button type="button" variant="secondary" disabled={saving} onClick={onDone}>
          {t('common.cancel')}
        </Button>
      </div>
    </form>
  );
}

/** One project: its name and repositories, folded after four; edit and delete in its header. */
function ProjectCard({ project, mounts }: { project: Project; mounts: LocalMount[] }) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const titleId = useId();

  if (editing)
    return (
      <div className={`${cardClass} overflow-hidden`}>
        <ProjectEditor project={project} mounts={mounts} onDone={() => setEditing(false)} />
      </div>
    );

  const shown = open ? project.repositories : project.repositories.slice(0, PROJECT_FOLD);
  const hidden = project.repositories.length - PROJECT_FOLD;
  return (
    <section
      aria-labelledby={titleId}
      className={`${cardClass} flex flex-col divide-y divide-line overflow-hidden`}
    >
      <div className="flex flex-wrap items-center gap-2 px-4 py-3">
        <h4
          id={titleId}
          className="min-w-0 font-semibold [overflow-wrap:anywhere] text-text-primary"
        >
          {project.name}
        </h4>
        <span className="text-caption text-text-muted">
          {t('settings.projects.repoCount', { count: project.repositories.length })}
        </span>
        <span className="flex-1" />
        {confirming ? (
          <>
            <span className="text-secondary text-text-secondary">
              {t('settings.projects.removeConfirm', { name: project.name })}
            </span>
            <Button
              type="button"
              variant="danger"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void removeProject(project.id).then((result) => {
                  setBusy(false);
                  setError(problem(result));
                });
              }}
            >
              {t('settings.projects.remove')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => setConfirming(false)}
            >
              {t('common.cancel')}
            </Button>
          </>
        ) : (
          <>
            <Button type="button" variant="ghost" onClick={() => setEditing(true)}>
              {t('settings.projects.edit')}
            </Button>
            <Button type="button" variant="ghost" onClick={() => setConfirming(true)}>
              {t('settings.projects.remove')}
            </Button>
          </>
        )}
      </div>
      {shown.map((repo) => (
        <div key={`${repo.source}:${repo.ref}`} className={rowClass}>
          <RepoLine repo={repo} mounts={mounts} />
        </div>
      ))}
      {hidden > 0 && (
        <div className="px-4 py-2">
          <Button type="button" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? t('settings.projects.less') : t('settings.projects.more', { count: hidden })}
          </Button>
        </div>
      )}
      {error && (
        <div className="px-4 py-3">
          <Alert message={error} />
        </div>
      )}
    </section>
  );
}

export function ProjectsSection({
  projects,
  mounts,
}: {
  projects: Project[];
  mounts: LocalMount[];
}) {
  const [adding, setAdding] = useState(false);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h3 className={headingClass}>{t('settings.projects.title')}</h3>
        <p className={noteClass}>{t('settings.projects.subtitle')}</p>
      </div>
      {projects.length === 0 && !adding && (
        <div className={cardClass}>
          <p className="px-4 py-4 text-secondary text-text-secondary">
            {t('settings.projects.empty')}
          </p>
        </div>
      )}
      {projects.map((project) => (
        <ProjectCard key={project.id} project={project} mounts={mounts} />
      ))}
      {adding ? (
        <div className={`${cardClass} overflow-hidden`}>
          <ProjectEditor mounts={mounts} onDone={() => setAdding(false)} />
        </div>
      ) : (
        <div className="flex">
          <Button type="button" variant="secondary" onClick={() => setAdding(true)}>
            <Plus aria-hidden size={16} />
            <span>{t('settings.projects.add')}</span>
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * A list of local directories of one kind: local repositories that belong to no project, or
 * folders (read-only or read-write). Adding and removing are the user's own actions.
 */
export function LocalDirsSection({
  kind,
  mounts,
  projects,
}: {
  kind: 'repos' | 'folders';
  mounts: LocalMount[];
  projects: Project[];
}) {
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
  const [path, setPath] = useState('');
  const [mode, setMode] = useState<LocalMountMode>(kind === 'repos' ? 'git-worktree' : 'read-only');
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const ids = { alias: useId(), path: useId(), mode: useId() };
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
  const closeForm = () => {
    setFormOpen(false);
    setAlias('');
    setPath('');
    setMode(kind === 'repos' ? 'git-worktree' : 'read-only');
    setError(undefined);
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h3 className={headingClass}>{copy.title}</h3>
        <p className={noteClass}>{copy.subtitle}</p>
      </div>
      <div className={`${cardClass} flex flex-col divide-y divide-line overflow-hidden`}>
        {shown.length === 0 ? (
          <p className="px-4 py-4 text-secondary text-text-secondary">{copy.empty}</p>
        ) : (
          shown.map((mount) => (
            <div key={mount.alias} className={rowClass}>
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono font-medium [overflow-wrap:anywhere] text-text-primary">
                    {mount.alias}
                  </span>
                  {kind === 'folders' && (
                    <span className={tagClass}>
                      {t(
                        mount.mode === 'read-write'
                          ? 'mounts.mode.readWrite'
                          : 'mounts.mode.readOnly',
                      )}
                    </span>
                  )}
                  {!mount.available && (
                    <span className="inline-flex items-center gap-1 text-caption text-status-needs-you">
                      <Warning aria-hidden size={16} className="shrink-0" />
                      {t('settings.mounts.missing')}
                    </span>
                  )}
                </div>
                <span className="font-mono text-caption break-all text-text-muted">
                  {mount.path}
                </span>
              </div>
              <Button
                type="button"
                variant="ghost"
                disabled={removing === mount.alias || saving}
                onClick={() => {
                  setRemoving(mount.alias);
                  setError(undefined);
                  void removeLocalMount(mount.alias).then((result) => {
                    setRemoving(undefined);
                    setError(problem(result));
                  });
                }}
              >
                {t('settings.mounts.remove')}
              </Button>
            </div>
          ))
        )}
        {formOpen && (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (saving) return;
              setSaving(true);
              setError(undefined);
              void addLocalMount({ alias: alias.trim(), path: path.trim(), mode }).then(
                (result) => {
                  setSaving(false);
                  setError(problem(result));
                  if (result.ok) closeForm();
                },
              );
            }}
            className="flex flex-col gap-3 bg-surface-sunken/40 px-4 py-4"
          >
            <div className="grid grid-cols-1 gap-3 tablet:grid-cols-2">
              <div className="flex flex-col gap-1">
                <label htmlFor={ids.alias} className={labelClass}>
                  {t('settings.mounts.aliasLabel')}
                </label>
                <input
                  id={ids.alias}
                  type="text"
                  required
                  value={alias}
                  disabled={saving}
                  placeholder={copy.aliasPlaceholder}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoComplete="off"
                  onChange={(event) => setAlias(event.target.value)}
                  className={`${fieldClass} font-mono`}
                />
              </div>
              {kind === 'folders' && (
                <div className="flex flex-col gap-1">
                  <label htmlFor={ids.mode} className={labelClass}>
                    {t('settings.mounts.modeLabel')}
                  </label>
                  <SelectField
                    id={ids.mode}
                    value={mode}
                    disabled={saving}
                    options={[
                      { value: 'read-only', label: t('mounts.mode.readOnly') },
                      { value: 'read-write', label: t('mounts.mode.readWrite') },
                    ]}
                    onValueChange={(next) => setMode(next as LocalMountMode)}
                  />
                </div>
              )}
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor={ids.path} className={labelClass}>
                {t('settings.mounts.pathLabel')}
              </label>
              <input
                id={ids.path}
                type="text"
                required
                value={path}
                disabled={saving}
                placeholder={copy.pathPlaceholder}
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                onChange={(event) => setPath(event.target.value)}
                className={`${fieldClass} font-mono`}
              />
            </div>
            <Alert message={error} />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                variant="primary"
                disabled={saving || !alias.trim() || !path.trim()}
              >
                {copy.add}
              </Button>
              <Button type="button" variant="secondary" disabled={saving} onClick={closeForm}>
                {t('common.cancel')}
              </Button>
            </div>
          </form>
        )}
      </div>
      {!formOpen && (
        <>
          <Alert message={error} />
          <div className="flex">
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                setError(undefined);
                setFormOpen(true);
              }}
            >
              <Plus aria-hidden size={16} />
              <span>{copy.add}</span>
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
