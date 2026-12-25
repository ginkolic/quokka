// Settings → Projects (PRODUCT 3.2; DESIGN 1.1, 1.5, 1.6, 2, 5, 6, 7, 9, 10, 12, 13, 14):
// One flat list of authorized projects, each holding one or more local folders (Git repositories
// and/or ordinary folders). Pressing New project opens the native OS folder picker (local desktop)
// or host directory browser dialog (web / remote) and creates a single-folder project in one step.
// Per-project inline Edit lets the user rename the project, toggle each folder between writable and
// read-only, add more local folders, or remove folders.
import {
  addProject,
  removeProject,
  setProject,
  suggestProjectNameFromPath,
} from '@quokka/client-core';
import type {
  DirectoryBrowseResult,
  Project,
  ProjectRepository,
  ProjectRepositoryChange,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { Folder, Plus, Warning } from '@phosphor-icons/react';
import { useId, useState } from 'react';
import { DirectoryPickerDialog } from '../components/directory-picker-dialog.tsx';
import { Alert, Button, cardClass, fieldClass, SegmentedControl } from '../components/ui.tsx';
import { desktopBridge, isLocalDesktopDaemon, useDesktopInfo } from '../lib/desktop.ts';

type Result = { ok: true } | { ok: false; status: number; message?: string };
const problem = (result: Result) =>
  result.ok
    ? undefined
    : result.status === 0
      ? t('needsYou.actOffline')
      : (result.message ?? t('settings.failed'));

const tagClass = 'rounded-mark bg-surface-sunken px-2 py-1 text-caption text-text-secondary';
const labelClass = 'text-secondary font-medium text-text-secondary';

/** Derive a clean default alias client-side from a directory path. */
export function suggestAliasFromPath(rawPath: string): string {
  const cleaned = rawPath
    .trim()
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop();
  if (!cleaned) return '';
  return cleaned
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+$/, '')
    .slice(0, 40);
}

/** Pick a unique alias (appending -2, -3, ... when already taken). */
export function suggestUniqueAlias(
  rawPath: string,
  existingAliases: Iterable<string>,
  preferred?: string,
): string {
  const base = (preferred?.trim() || suggestAliasFromPath(rawPath) || 'folder').slice(0, 40);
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

/** Inline editor for one project: rename, toggle per-folder read-only, add or remove folders. */
function ProjectEditRow({
  project,
  canUseNative,
  onPickFolder,
  onDone,
}: {
  project: Project;
  canUseNative: boolean;
  onPickFolder: (
    onPicked: (picked: { path: string; isGit: boolean; suggestedAlias?: string }) => void,
    forceDialog?: boolean,
  ) => void;
  onDone: () => void;
}) {
  const [name, setName] = useState(project.name);
  const [folders, setFolders] = useState<DraftFolder[]>(() => toDraftFolders(project));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const nameId = useId();

  const trimmedName = name.trim();

  const handleAddFolder = (forceDialog = false) => {
    setError(undefined);
    onPickFolder((picked) => {
      const normalized = picked.path.trim().toLowerCase();
      setFolders((prev) => {
        if (prev.some((f) => f.path && f.path.trim().toLowerCase() === normalized)) return prev;
        const label =
          picked.suggestedAlias ||
          picked.path
            .replace(/[\\/]+$/, '')
            .split(/[\\/]/)
            .pop() ||
          'folder';
        return [
          ...prev,
          {
            key: `new:${picked.path}:${Date.now()}`,
            source: 'local',
            ref: label,
            path: picked.path,
            isGit: picked.isGit,
            readonly: false,
          },
        ];
      });
    }, forceDialog);
  };

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (saving) return;
        if (!trimmedName) {
          setError(t('settings.form.requiredField', { field: t('settings.projects.nameLabel') }));
          return;
        }
        if (folders.length === 0) return;
        setSaving(true);
        setError(undefined);
        const repositories: ProjectRepositoryChange[] = folders.map((f) => ({
          source: f.source,
          ...(f.path ? { path: f.path } : {}),
          ...(f.ref && !f.key.startsWith('new:') ? { ref: f.ref } : {}),
          readonly: f.isGit && f.readonly,
        }));
        void setProject(project.id, { name: trimmedName, repositories }).then((result) => {
          setSaving(false);
          setError(problem(result));
          if (result.ok) onDone();
        });
      }}
      className="flex flex-col gap-4 bg-surface-sunken/40 px-4 py-4"
    >
      <div className="flex flex-col gap-1">
        <label htmlFor={nameId} className={labelClass}>
          {t('settings.projects.nameLabel')}
        </label>
        <input
          id={nameId}
          type="text"
          required
          maxLength={40}
          value={name}
          disabled={saving}
          placeholder={t('settings.projects.namePlaceholder')}
          onChange={(event) => setName(event.target.value)}
          className={fieldClass}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className={labelClass}>
          {t('settings.projects.foldersLabel', { count: folders.length })}
        </span>
        <div className="flex flex-col gap-2">
          {folders.map((folder, idx) => (
            <div
              key={folder.key}
              className="flex flex-wrap items-center justify-between gap-2 rounded-row border border-line bg-surface-card px-3 py-2"
            >
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-body font-medium [overflow-wrap:anywhere] text-text-primary">
                    {folder.ref || folder.path}
                  </span>
                  <span className={tagClass}>
                    {folder.isGit
                      ? t('settings.projects.typeGitWriteTag')
                      : t('settings.projects.typeFolderWriteTag')}
                  </span>
                </div>
                {folder.path && (
                  <span className="font-mono text-caption break-all text-text-muted">
                    {folder.path}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {folder.isGit && (
                  <SegmentedControl
                    surface="page"
                    value={folder.readonly ? 'readonly' : 'writable'}
                    disabled={saving}
                    aria-label={t('settings.projects.accessLabel')}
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
                    type="button"
                    variant="ghost"
                    disabled={saving}
                    onClick={() => setFolders((prev) => prev.filter((_, i) => i !== idx))}
                  >
                    {t('settings.projects.removeFolder')}
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            type="button"
            variant="secondary"
            disabled={saving}
            onClick={() => handleAddFolder(false)}
          >
            <Plus aria-hidden size={16} />
            <span>{t('settings.projects.addFolder')}</span>
          </Button>
          {canUseNative && (
            <Button
              type="button"
              variant="ghost"
              disabled={saving}
              onClick={() => handleAddFolder(true)}
            >
              {t('settings.dirs.browseFolder')}
            </Button>
          )}
        </div>
      </div>

      <Alert message={error} />

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          variant="primary"
          loading={saving}
          disabled={saving || !trimmedName || folders.length === 0}
        >
          {t('settings.dirs.save')}
        </Button>
        <Button type="button" variant="ghost" disabled={saving} onClick={onDone}>
          {t('common.cancel')}
        </Button>
      </div>
    </form>
  );
}

/**
 * Projects settings section: each project holds one or more local folders (Git repos or ordinary
 * folders) with automatic Git detection, one-step project creation, and quiet inline editing.
 */
export function ProjectsSection({ projects }: { projects: Project[] }) {
  const desktop = desktopBridge();
  const desktopInfo = useDesktopInfo();
  const canUseNative = Boolean(desktop?.pickDirectory && isLocalDesktopDaemon(desktopInfo));

  const [dialogOpen, setDialogOpen] = useState(false);
  const [pendingPickerCb, setPendingPickerCb] = useState<
    ((picked: { path: string; isGit: boolean; suggestedAlias?: string }) => void) | undefined
  >();
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | undefined>();
  const [removingId, setRemovingId] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();

  const openFolderPicker = (
    onPicked: (picked: { path: string; isGit: boolean; suggestedAlias?: string }) => void,
    forceDialog = false,
  ) => {
    setError(undefined);
    if (!forceDialog && canUseNative && desktop?.pickDirectory) {
      void desktop
        .pickDirectory({ title: t('settings.dirPicker.title') })
        .then((res) => {
          if (res.canceled || !res.path) return;
          onPicked({ path: res.path, isGit: false });
        })
        .catch(() => {
          setPendingPickerCb(() => onPicked);
          setDialogOpen(true);
        });
      return;
    }
    setPendingPickerCb(() => onPicked);
    setDialogOpen(true);
  };

  const createProjectFromPath = (picked: { path: string; suggestedAlias?: string }) => {
    const trimmed = picked.path.trim();
    if (!trimmed || adding) return;
    const name = suggestProjectNameFromPath(
      trimmed,
      projects.map((p) => p.name),
      picked.suggestedAlias,
    );
    setAdding(true);
    setError(undefined);
    void addProject({
      name,
      repositories: [{ source: 'local', path: trimmed, readonly: false }],
    }).then((result) => {
      setAdding(false);
      setError(problem(result));
    });
  };

  const onPickedDialog = (res: DirectoryBrowseResult) => {
    const effectivePath = res.isGitRepo && res.gitRoot ? res.gitRoot : res.path;
    const cb = pendingPickerCb;
    setPendingPickerCb(undefined);
    if (cb) {
      cb({
        path: effectivePath,
        isGit: res.isGitRepo,
        ...(res.suggestedAlias ? { suggestedAlias: res.suggestedAlias } : {}),
      });
    }
  };

  const addActions = (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        type="button"
        variant="secondary"
        loading={adding}
        loadingLabel={t('common.adding')}
        disabled={adding}
        onClick={() => openFolderPicker(createProjectFromPath, false)}
      >
        <Plus aria-hidden size={16} />
        <span>{t('settings.projects.add')}</span>
      </Button>
      {canUseNative && (
        <Button
          type="button"
          variant="ghost"
          disabled={adding}
          onClick={() => openFolderPicker(createProjectFromPath, true)}
        >
          {t('settings.dirs.browseFolder')}
        </Button>
      )}
    </div>
  );

  return (
    <div className="flex flex-col gap-3">
      {projects.length === 0 ? (
        <div className={`${cardClass} flex flex-col gap-4 px-4 py-4`}>
          <p className="text-secondary text-text-secondary">{t('settings.projects.empty')}</p>
          {addActions}
        </div>
      ) : (
        <>
          <div className={`${cardClass} flex flex-col divide-y divide-line overflow-hidden`}>
            {projects.map((project) => {
              if (editingId === project.id) {
                return (
                  <ProjectEditRow
                    key={project.id}
                    project={project}
                    canUseNative={canUseNative}
                    onPickFolder={openFolderPicker}
                    onDone={() => setEditingId(undefined)}
                  />
                );
              }
              return (
                <div key={project.id} className="flex flex-col gap-3 px-4 py-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                      <Folder aria-hidden size={16} className="shrink-0 text-text-secondary" />
                      <span className="text-heading font-semibold [overflow-wrap:anywhere] text-text-primary">
                        {project.name}
                      </span>
                      <span className={tagClass}>
                        {t('settings.projects.folderCount', {
                          count: project.repositories.length,
                        })}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={removingId === project.id || adding}
                        onClick={() => {
                          setError(undefined);
                          setEditingId(project.id);
                        }}
                      >
                        {t('settings.dirs.edit')}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={removingId === project.id || adding}
                        onClick={() => {
                          setRemovingId(project.id);
                          setError(undefined);
                          void removeProject(project.id).then((result) => {
                            setRemovingId(undefined);
                            setError(problem(result));
                          });
                        }}
                      >
                        {t('settings.projects.deleteShort')}
                      </Button>
                    </div>
                  </div>
                  <div className="flex flex-col gap-2 border-l-2 border-line pl-3">
                    {project.repositories.map((repo) => (
                      <div
                        key={`${repo.source}:${repo.ref}`}
                        className="flex min-w-0 flex-col gap-0.5"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-body font-medium [overflow-wrap:anywhere] text-text-primary">
                            {repo.ref}
                          </span>
                          <span className={tagClass}>{folderTagLabel(repo)}</span>
                          {repo.source === 'local' && repo.available === false && (
                            <span className="inline-flex items-center gap-1 text-caption text-status-needs-you">
                              <Warning aria-hidden size={16} className="shrink-0" />
                              {t('settings.mounts.missing')}
                            </span>
                          )}
                        </div>
                        {repo.path && (
                          <span className="font-mono text-caption break-all text-text-muted">
                            {repo.path}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
          {addActions}
        </>
      )}

      <Alert message={error} />

      <DirectoryPickerDialog
        open={dialogOpen}
        onOpenChange={(open) => {
          setDialogOpen(open);
          if (!open) setPendingPickerCb(undefined);
        }}
        onSelect={onPickedDialog}
      />
    </div>
  );
}

/** Backward-compatible alias while callers migrate to `ProjectsSection`. */
export const LocalDirectoriesSection = ProjectsSection;
