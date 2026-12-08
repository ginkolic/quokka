// Settings → Directories & Projects (PRODUCT 3.2; DESIGN 1.1, 1.5, 1.6, 2, 5, 6, 7, 9, 10, 12, 14):
// Unified local directory management with one-click native folder picking (local desktop) or
// host directory browser dialog (web / remote), automatic Git repository detection and alias
// generation, followed by optional multi-repository projects.
import {
  addLocalMount,
  addProject,
  browseDirectories,
  removeLocalMount,
  removeProject,
  setProject,
} from '@quokka/client-core';
import type {
  DirectoryBrowseResult,
  LocalMount,
  LocalMountMode,
  Project,
  ProjectRepositoryChange,
  RepositorySource,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { CheckCircle, FolderOpen, GitBranch, Plus, Warning } from '@phosphor-icons/react';
import { useId, useMemo, useState } from 'react';
import { DirectoryPickerDialog } from '../components/directory-picker-dialog.tsx';
import {
  Alert,
  Button,
  cardClass,
  fieldClass,
  noteClass,
  SegmentedControl,
  SelectField,
  Switch,
  WorkingRing,
} from '../components/ui.tsx';
import { desktopBridge, isLocalDesktopDaemon, useDesktopInfo } from '../lib/desktop.ts';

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

/** Derive a clean default alias client-side when typing a path before probing completes. */
export function suggestAliasFromPath(rawPath: string): string {
  const cleaned = rawPath
    .trim()
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop();
  if (!cleaned) return '';
  const slug = cleaned
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+$/, '')
    .slice(0, 40);
  return slug;
}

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

/**
 * Reusable folder selection trigger that uses native OS directory picker when running on local
 * Electron desktop, and opens the daemon-backed DirectoryPickerDialog everywhere else.
 */
function FolderPickTrigger({
  currentPath,
  disabled,
  onPickedResult,
  onPickedPath,
}: {
  currentPath: string;
  disabled?: boolean;
  onPickedResult: (res: DirectoryBrowseResult) => void;
  onPickedPath: (path: string) => void;
}) {
  const desktop = desktopBridge();
  const desktopInfo = useDesktopInfo();
  const canUseNative = Boolean(desktop?.pickDirectory && isLocalDesktopDaemon(desktopInfo));
  const [dialogOpen, setDialogOpen] = useState(false);
  const [pickingNative, setPickingNative] = useState(false);

  const openNative = () => {
    if (!desktop?.pickDirectory || pickingNative) return;
    setPickingNative(true);
    void desktop
      .pickDirectory({
        title: t('settings.dirPicker.title'),
        ...(currentPath.trim() ? { defaultPath: currentPath.trim() } : {}),
      })
      .then((res) => {
        setPickingNative(false);
        if (!res.canceled && res.path) {
          onPickedPath(res.path);
        }
      })
      .catch(() => {
        setPickingNative(false);
        setDialogOpen(true);
      });
  };

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {canUseNative ? (
          <>
            <Button
              type="button"
              variant="secondary"
              disabled={disabled || pickingNative}
              onClick={openNative}
            >
              <FolderOpen aria-hidden size={16} />
              <span>
                {currentPath.trim()
                  ? t('settings.dirs.changeFolder')
                  : t('settings.dirs.chooseFolder')}
              </span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={disabled || pickingNative}
              onClick={() => setDialogOpen(true)}
            >
              {t('settings.dirs.browseFolder')}
            </Button>
          </>
        ) : (
          <Button
            type="button"
            variant="secondary"
            disabled={disabled}
            onClick={() => setDialogOpen(true)}
          >
            <FolderOpen aria-hidden size={16} />
            <span>
              {currentPath.trim()
                ? t('settings.dirs.changeFolder')
                : t('settings.dirs.browseFolder')}
            </span>
          </Button>
        )}
      </div>
      <DirectoryPickerDialog
        open={dialogOpen}
        initialPath={currentPath}
        onOpenChange={setDialogOpen}
        onSelect={onPickedResult}
      />
    </>
  );
}

/**
 * Unified local directories list: shows every registered Git repository and local folder in one
 * calm list, with one-click folder picking, automatic Git detection, and auto-suggested alias.
 */
export function LocalDirectoriesSection({
  mounts,
  projects,
}: {
  mounts: LocalMount[];
  projects: Project[];
}) {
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
  const [path, setPath] = useState('');
  const [alias, setAlias] = useState('');
  const [aliasEdited, setAliasEdited] = useState(false);
  const [mode, setMode] = useState<LocalMountMode>('read-only');
  const [probing, setProbing] = useState(false);
  const [probe, setProbe] = useState<DirectoryBrowseResult | undefined>();
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const ids = { path: useId(), alias: useId(), mode: useId() };

  const applyProbeResult = (res: DirectoryBrowseResult) => {
    const effectivePath = res.isGitRepo && res.gitRoot ? res.gitRoot : res.path;
    setProbe(res);
    setPath(effectivePath);
    setError(undefined);
    if (!aliasEdited) {
      setAlias(res.suggestedAlias ?? suggestAliasFromPath(effectivePath));
    }
    if (!res.sensitive) {
      setMode(res.isGitRepo ? 'git-worktree' : 'read-only');
    }
  };

  const inspectPath = (targetPath: string) => {
    const trimmed = targetPath.trim();
    if (!trimmed) {
      setProbe(undefined);
      return;
    }
    setProbing(true);
    setError(undefined);
    void browseDirectories(trimmed).then((res) => {
      setProbing(false);
      if (res.ok) {
        applyProbeResult(res.value);
      } else {
        setProbe(undefined);
        setError(problem(res));
      }
    });
  };

  const closeForm = () => {
    setFormOpen(false);
    setPath('');
    setAlias('');
    setAliasEdited(false);
    setMode('read-only');
    setProbe(undefined);
    setProbing(false);
    setError(undefined);
  };

  const modeOptions = useMemo(() => {
    const base = [
      { value: 'read-only', label: t('settings.dirs.modeReadOnly') },
      { value: 'read-write', label: t('settings.dirs.modeReadWrite') },
    ];
    if (probe?.isGitRepo || mode === 'git-worktree') {
      return [{ value: 'git-worktree', label: t('settings.dirs.modeGit') }, ...base];
    }
    return base;
  }, [probe?.isGitRepo, mode]);

  const effectiveAlias = alias.trim() || suggestAliasFromPath(path);
  const blockedBySensitive = Boolean(probe?.sensitive);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h3 className={headingClass}>{t('settings.dirs.title')}</h3>
        <p className={noteClass}>{t('settings.dirs.subtitle')}</p>
      </div>

      <div className={`${cardClass} flex flex-col divide-y divide-line overflow-hidden`}>
        {mounts.length === 0 && !formOpen ? (
          <p className="px-4 py-4 text-secondary text-text-secondary">{t('settings.dirs.empty')}</p>
        ) : (
          mounts.map((mount) => {
            const belongsTo = projectNamesByAlias.get(mount.alias) ?? [];
            const isGit = isLocalRepo(mount);
            return (
              <div key={mount.alias} className={rowClass}>
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-medium [overflow-wrap:anywhere] text-text-primary">
                      {mount.alias}
                    </span>
                    <span className={tagClass}>
                      {isGit
                        ? t('settings.dirs.typeGitTag')
                        : t(
                            mount.mode === 'read-write'
                              ? 'mounts.mode.readWrite'
                              : 'mounts.mode.readOnly',
                          )}
                    </span>
                    {belongsTo.map((projectName) => (
                      <span key={projectName} className={tagClass}>
                        {t('settings.dirs.inProjectTag', { name: projectName })}
                      </span>
                    ))}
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
            );
          })
        )}

        {formOpen && (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (saving || blockedBySensitive || !path.trim() || !effectiveAlias) return;
              setSaving(true);
              setError(undefined);
              void addLocalMount({
                alias: effectiveAlias,
                path: path.trim(),
                mode,
              }).then((result) => {
                setSaving(false);
                setError(problem(result));
                if (result.ok) closeForm();
              });
            }}
            className="flex flex-col gap-4 bg-surface-sunken/40 px-4 py-4"
          >
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label htmlFor={ids.path} className={labelClass}>
                  {t('settings.mounts.pathLabel')}
                </label>
                <FolderPickTrigger
                  currentPath={path}
                  disabled={saving || probing}
                  onPickedResult={(res) => applyProbeResult(res)}
                  onPickedPath={(picked) => {
                    setPath(picked);
                    if (!aliasEdited) setAlias(suggestAliasFromPath(picked));
                    inspectPath(picked);
                  }}
                />
              </div>
              <input
                id={ids.path}
                type="text"
                required
                value={path}
                disabled={saving}
                placeholder={t('settings.mounts.pathPlaceholder')}
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                onChange={(event) => {
                  const next = event.target.value;
                  setPath(next);
                  setProbe(undefined);
                  if (!aliasEdited) setAlias(suggestAliasFromPath(next));
                }}
                onBlur={() => {
                  if (path.trim() && !probe) inspectPath(path);
                }}
                className={`${fieldClass} font-mono`}
              />
              {probing ? (
                <p
                  role="status"
                  className="inline-flex items-center gap-2 text-caption text-text-secondary"
                >
                  <WorkingRing size="xs" tone="accent" />
                  <span>{t('settings.dirs.detecting')}</span>
                </p>
              ) : probe?.sensitive ? (
                <p className="flex items-start gap-1.5 text-caption text-status-needs-you">
                  <Warning aria-hidden size={16} className="mt-0.5 shrink-0" />
                  <span>{t('settings.dirs.sensitiveBlocked')}</span>
                </p>
              ) : probe?.isGitRepo ? (
                <p className="flex items-start gap-1.5 text-caption text-status-done">
                  <CheckCircle aria-hidden size={16} className="mt-0.5 shrink-0" />
                  <span>
                    {probe.gitRoot && probe.gitRoot !== probe.path
                      ? t('settings.dirs.detectedGitSubdir', { root: probe.gitRoot })
                      : t('settings.dirs.detectedGit')}
                  </span>
                </p>
              ) : probe ? (
                <p className="text-caption text-text-secondary">
                  {t('settings.dirs.detectedFolder')}
                </p>
              ) : null}
            </div>

            {path.trim() && !blockedBySensitive && (
              <div className="grid grid-cols-1 gap-3 tablet:grid-cols-2">
                <div className="flex flex-col gap-1">
                  <label htmlFor={ids.mode} className={labelClass}>
                    {t('settings.mounts.modeLabel')}
                  </label>
                  <SelectField
                    id={ids.mode}
                    value={mode}
                    disabled={saving || probing}
                    options={modeOptions}
                    onValueChange={(next) => setMode(next as LocalMountMode)}
                  />
                </div>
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
                    placeholder={t('settings.mounts.aliasPlaceholder')}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoComplete="off"
                    onChange={(event) => {
                      setAlias(event.target.value);
                      setAliasEdited(Boolean(event.target.value.trim()));
                    }}
                    className={`${fieldClass} font-mono`}
                  />
                  <span className="text-caption text-text-muted">
                    {t('settings.dirs.aliasHint')}
                  </span>
                </div>
              </div>
            )}

            <Alert message={error} />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                variant="primary"
                loading={saving}
                loadingLabel={t('common.adding')}
                disabled={
                  saving || probing || blockedBySensitive || !path.trim() || !effectiveAlias
                }
              >
                {t('settings.mounts.add')}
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
              <span>{t('settings.dirs.add')}</span>
            </Button>
          </div>
        </>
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
  const [source, setSource] = useState<RepositorySource>('local');
  const [githubRef, setGithubRef] = useState('');
  const [localPick, setLocalPick] = useState('');
  const [newAlias, setNewAlias] = useState('');
  const [newAliasEdited, setNewAliasEdited] = useState(false);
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
    const alias = newAlias.trim() || suggestAliasFromPath(newPath);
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
        setNewAliasEdited(false);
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
            { value: 'local', label: t('settings.projects.source.local') },
            { value: 'provider', label: t('settings.projects.source.github') },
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
              <div className="flex flex-col gap-3">
                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label htmlFor={ids.path} className={labelClass}>
                      {t('settings.mounts.pathLabel')}
                    </label>
                    <FolderPickTrigger
                      currentPath={newPath}
                      disabled={saving}
                      onPickedResult={(res) => {
                        const target = res.isGitRepo && res.gitRoot ? res.gitRoot : res.path;
                        setNewPath(target);
                        if (!newAliasEdited) {
                          setNewAlias(res.suggestedAlias ?? suggestAliasFromPath(target));
                        }
                      }}
                      onPickedPath={(picked) => {
                        setNewPath(picked);
                        if (!newAliasEdited) setNewAlias(suggestAliasFromPath(picked));
                      }}
                    />
                  </div>
                  <input
                    id={ids.path}
                    type="text"
                    value={newPath}
                    disabled={saving}
                    placeholder={t('settings.localRepos.pathPlaceholder')}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoComplete="off"
                    onChange={(event) => {
                      const next = event.target.value;
                      setNewPath(next);
                      if (!newAliasEdited) setNewAlias(suggestAliasFromPath(next));
                    }}
                    className={`${fieldClass} font-mono`}
                  />
                </div>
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
                    onChange={(event) => {
                      setNewAlias(event.target.value);
                      setNewAliasEdited(Boolean(event.target.value.trim()));
                    }}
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
                : pick === NEW_LOCAL &&
                  (!(newAlias.trim() || suggestAliasFromPath(newPath)) || !newPath.trim()))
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
        <GitBranch aria-hidden size={16} className="shrink-0 text-text-muted" />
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

/** Optional multi-repository grouping; stays quiet at the bottom when unused. */
export function ProjectsSection({
  projects,
  mounts,
}: {
  projects: Project[];
  mounts: LocalMount[];
}) {
  const [adding, setAdding] = useState(false);

  if (projects.length === 0 && !adding) {
    return (
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <h3 className={headingClass}>{t('settings.projects.title')}</h3>
        </div>
        <div className={`${cardClass} flex flex-wrap items-center justify-between gap-3 px-4 py-4`}>
          <p className="min-w-0 flex-1 text-secondary text-text-secondary">
            {t('settings.projects.empty')}
          </p>
          <Button type="button" variant="secondary" onClick={() => setAdding(true)}>
            <Plus aria-hidden size={16} />
            <span>{t('settings.projects.add')}</span>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h3 className={headingClass}>{t('settings.projects.title')}</h3>
        <p className={noteClass}>{t('settings.projects.subtitle')}</p>
      </div>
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
