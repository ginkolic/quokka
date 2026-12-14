// Edits to a start card for a task on several repositories, for this task only (PRODUCT 3.2):
// switch a repository between 改 and 只读, or remove it; the last one left to change stays. Also
// what such a task changed, one repository at a time.
import type { Task, TaskRepository, TaskRepositoryChoice } from '@quokka/protocol';
import { t } from '@quokka/strings';

/** How many repositories the start card shows before folding the rest (DESIGN 4). */
export const HANDOFF_REPO_FOLD = 4;

/** One repository on the start card, as the user has left it for this task. */
export interface HandoffRepoEdit {
  name: string;
  source: TaskRepository['source'];
  access: TaskRepositoryChoice['access'];
  removed: boolean;
}

export function initialRepoEdits(repositories: readonly TaskRepository[]): HandoffRepoEdit[] {
  return repositories.map((r) => ({
    name: r.name,
    source: r.source,
    access: r.access,
    removed: false,
  }));
}

const writableKept = (edits: readonly HandoffRepoEdit[]) =>
  edits.filter((e) => !e.removed && e.access === 'write').length;

/** The last repository left to change can be neither removed nor made read-only. */
export function isLastWritable(edits: readonly HandoffRepoEdit[], index: number): boolean {
  const edit = edits[index];
  return !!edit && !edit.removed && edit.access === 'write' && writableKept(edits) === 1;
}

export function toggleRepoAccess(edits: readonly HandoffRepoEdit[], index: number) {
  if (isLastWritable(edits, index)) return [...edits];
  return edits.map((e, i) =>
    i === index
      ? { ...e, access: e.access === 'write' ? ('readonly' as const) : ('write' as const) }
      : e,
  );
}

/** Remove or bring back one repository; bringing one back is always allowed. */
export function toggleRepoRemoved(edits: readonly HandoffRepoEdit[], index: number) {
  const edit = edits[index];
  if (!edit || (!edit.removed && isLastWritable(edits, index))) return [...edits];
  return edits.map((e, i) => (i === index ? { ...e, removed: !e.removed } : e));
}

export function summarizeRepoEdits(edits: readonly HandoffRepoEdit[]) {
  const kept = edits.filter((e) => !e.removed);
  return {
    write: kept.filter((e) => e.access === 'write').length,
    readonly: kept.filter((e) => e.access === 'readonly').length,
    removed: edits.length - kept.length,
  };
}

/** What 开始 sends: nothing when the card is as proposed, else the kept repositories in order. */
export function repoChoices(
  edits: readonly HandoffRepoEdit[],
  proposed: readonly TaskRepository[],
): TaskRepositoryChoice[] | undefined {
  const changed = edits.some(
    (e, i) => e.removed || e.access !== proposed[i]?.access || e.name !== proposed[i]?.name,
  );
  if (!changed) return undefined;
  return edits.filter((e) => !e.removed).map((e) => ({ name: e.name, access: e.access }));
}

export interface RepoChangeFile {
  path: string;
  added: number;
  removed: number;
}

export interface RepoChanges {
  repo: TaskRepository;
  /** Paths inside the repository (the folder prefix taken off). */
  files: RepoChangeFile[];
  added: number;
  removed: number;
}

/** Split changed files (paths in the task's folder) by the repository folder they start with. */
/**
 * The short line beside a task's repositories. Changes that were never read (offline, still
 * loading, or the workspace is gone) are said to be so, never counted as no changes.
 */
export function repoChangesLine(
  task: Pick<Task, 'workspaceState'>,
  changed: number | undefined,
): string {
  if (changed !== undefined) return t('task.repos.changedCount', { count: changed });
  return t(
    task.workspaceState === 'cleaned' ? 'task.repos.changesGone' : 'task.repos.changesUnread',
  );
}

export function groupRepoChanges(
  repos: readonly TaskRepository[],
  files: readonly RepoChangeFile[],
): { changed: RepoChanges[]; unchanged: TaskRepository[] } {
  const changed: RepoChanges[] = [];
  const unchanged: TaskRepository[] = [];
  for (const repo of repos) {
    const prefix = `${repo.folder ?? repo.name.split('/').at(-1)}/`;
    const own = files
      .filter((f) => f.path.startsWith(prefix))
      .map((f) => ({ ...f, path: f.path.slice(prefix.length) }));
    if (own.length === 0) {
      unchanged.push(repo);
      continue;
    }
    changed.push({
      repo,
      files: own,
      added: own.reduce((n, f) => n + f.added, 0),
      removed: own.reduce((n, f) => n + f.removed, 0),
    });
  }
  return { changed, unchanged };
}
