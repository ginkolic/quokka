// Settings → Local directories (PRODUCT 3.2; DESIGN 1.1, 1.5, 1.6, 2, 5, 6, 7, 9, 10, 12, 13, 14):
// One flat list of authorized local folders and Git repositories. Pressing Add directory opens the
// native OS folder picker (local desktop) or host directory browser dialog (web / remote) and
// registers the chosen folder in one step with automatic Git detection and a unique alias.
// Per-row Edit lets the user rename an alias or switch an ordinary folder between read-write and
// read-only without any upfront form or multi-repository group configuration.
import { addLocalMount, removeLocalMount, updateLocalMount } from '@quokka/client-core';
import type { DirectoryBrowseResult, LocalMount, LocalMountMode } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { Plus, Warning } from '@phosphor-icons/react';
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
const rowClass = 'flex flex-wrap items-start justify-between gap-3 px-4 py-4 tablet:flex-nowrap';

const isLocalRepo = (m: LocalMount) => m.mode === 'git-worktree';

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

/** Pick a unique mount alias (appending -2, -3, ... when already taken) for one-step adding. */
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

/** Inline editor for one registered local directory: rename alias, and for ordinary folders toggle read-only. */
function DirectoryEditRow({ mount, onDone }: { mount: LocalMount; onDone: () => void }) {
  const isGit = isLocalRepo(mount);
  const [alias, setAlias] = useState(mount.alias);
  const [mode, setMode] = useState<'read-write' | 'read-only'>(
    mount.mode === 'read-only' ? 'read-only' : 'read-write',
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const aliasId = useId();

  const trimmedAlias = alias.trim();
  const nextMode: LocalMountMode = isGit ? 'git-worktree' : mode;
  const unchanged = trimmedAlias === mount.alias && nextMode === mount.mode;

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (saving || !trimmedAlias || unchanged) return;
        setSaving(true);
        setError(undefined);
        void updateLocalMount(mount.alias, {
          alias: trimmedAlias,
          ...(isGit ? {} : { mode }),
        }).then((result) => {
          setSaving(false);
          setError(problem(result));
          if (result.ok) onDone();
        });
      }}
      className="flex flex-col gap-4 bg-surface-sunken/40 px-4 py-4"
    >
      <span className="font-mono text-caption break-all text-text-muted">{mount.path}</span>

      <div className="flex flex-col gap-1">
        <label htmlFor={aliasId} className={labelClass}>
          {t('settings.mounts.aliasLabel')}
        </label>
        <input
          id={aliasId}
          type="text"
          required
          value={alias}
          disabled={saving}
          placeholder={t('settings.mounts.aliasPlaceholder')}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          onChange={(event) => setAlias(event.target.value)}
          className={`${fieldClass} font-mono`}
        />
        <span className="text-caption text-text-muted">{t('settings.dirs.aliasEditHint')}</span>
      </div>

      {!isGit && (
        <div className="flex flex-col gap-2">
          <span className={labelClass}>{t('settings.mounts.modeLabel')}</span>
          <SegmentedControl
            surface="page"
            value={mode}
            disabled={saving}
            aria-label={t('settings.mounts.modeLabel')}
            options={[
              { value: 'read-write', label: t('mounts.mode.readWrite') },
              { value: 'read-only', label: t('mounts.mode.readOnly') },
            ]}
            onChange={setMode}
          />
          <span className="text-caption text-text-muted">
            {mode === 'read-only'
              ? t('settings.dirs.readOnlyHint')
              : t('settings.dirs.readWriteHint')}
          </span>
        </div>
      )}

      <Alert message={error} />

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          variant="primary"
          loading={saving}
          disabled={saving || !trimmedAlias || unchanged}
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
 * Single flat local directories list: one-step folder picking with automatic Git detection and
 * unique alias generation, plus quiet per-row inline editing.
 */
export function LocalDirectoriesSection({ mounts }: { mounts: LocalMount[] }) {
  const desktop = desktopBridge();
  const desktopInfo = useDesktopInfo();
  const canUseNative = Boolean(desktop?.pickDirectory && isLocalDesktopDaemon(desktopInfo));

  const [dialogOpen, setDialogOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [editingAlias, setEditingAlias] = useState<string | undefined>();
  const [removing, setRemoving] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();

  const registerPath = (targetPath: string, preferredAlias?: string) => {
    const trimmed = targetPath.trim();
    if (!trimmed || adding) return;
    const alias = suggestUniqueAlias(
      trimmed,
      mounts.map((m) => m.alias),
      preferredAlias,
    );
    setAdding(true);
    setError(undefined);
    void addLocalMount({ alias, path: trimmed }).then((result) => {
      setAdding(false);
      setError(problem(result));
    });
  };

  const onPickedDialog = (res: DirectoryBrowseResult) => {
    const effectivePath = res.isGitRepo && res.gitRoot ? res.gitRoot : res.path;
    registerPath(effectivePath, res.suggestedAlias);
  };

  const onAddPress = () => {
    if (adding) return;
    setError(undefined);
    if (!canUseNative || !desktop?.pickDirectory) {
      setDialogOpen(true);
      return;
    }
    setAdding(true);
    void desktop
      .pickDirectory({ title: t('settings.dirPicker.title') })
      .then((res) => {
        if (res.canceled || !res.path) {
          setAdding(false);
          return;
        }
        const alias = suggestUniqueAlias(
          res.path,
          mounts.map((m) => m.alias),
        );
        return addLocalMount({ alias, path: res.path }).then((result) => {
          setAdding(false);
          setError(problem(result));
        });
      })
      .catch(() => {
        setAdding(false);
        setDialogOpen(true);
      });
  };

  const addActions = (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        type="button"
        variant="secondary"
        loading={adding}
        loadingLabel={t('common.adding')}
        disabled={adding}
        onClick={onAddPress}
      >
        <Plus aria-hidden size={16} />
        <span>{t('settings.dirs.add')}</span>
      </Button>
      {canUseNative && (
        <Button
          type="button"
          variant="ghost"
          disabled={adding}
          onClick={() => {
            setError(undefined);
            setDialogOpen(true);
          }}
        >
          {t('settings.dirs.browseFolder')}
        </Button>
      )}
    </div>
  );

  return (
    <div className="flex flex-col gap-3">
      {mounts.length === 0 ? (
        <div className={`${cardClass} flex flex-col gap-4 px-4 py-4`}>
          <p className="text-secondary text-text-secondary">{t('settings.dirs.empty')}</p>
          {addActions}
        </div>
      ) : (
        <>
          <div className={`${cardClass} flex flex-col divide-y divide-line overflow-hidden`}>
            {mounts.map((mount) => {
              if (editingAlias === mount.alias) {
                return (
                  <DirectoryEditRow
                    key={mount.alias}
                    mount={mount}
                    onDone={() => setEditingAlias(undefined)}
                  />
                );
              }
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
                          : mount.mode === 'read-only'
                            ? t('settings.dirs.typeFolderReadOnlyTag')
                            : t('settings.dirs.typeFolderTag')}
                      </span>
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
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={removing === mount.alias || adding}
                      onClick={() => {
                        setError(undefined);
                        setEditingAlias(mount.alias);
                      }}
                    >
                      {t('settings.dirs.edit')}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={removing === mount.alias || adding}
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
        onOpenChange={setDialogOpen}
        onSelect={onPickedDialog}
      />
    </div>
  );
}
