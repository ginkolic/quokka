// When the user turns it on in Settings, workspaces of tasks that ended some days ago are removed,
// with the branch the task worked on, so the state directory and the user's repositories do not
// fill up with old worktrees. Nothing that could be lost is removed: a workspace stays when its
// commits are not on the remote or when it holds the only copy of files the task made, and its
// task's record says so once.
import { existsSync, lstatSync, rmSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { t } from '@quokka/strings';
import type { Ledger } from '../platform/ledger.ts';
import { withRepoLock } from './locks.ts';
import { ENDED, isMultiRepo, type TaskRecord, type TaskRepoRecord } from './store.ts';
import {
  commitsSince,
  git,
  gitRepoLockKey,
  hasWorkspaceChanges,
  hasWorkspaceOutputs,
  headCommit,
  REPOS_AGENTS_FILE,
} from './workspace.ts';

/**
 * True only when `workspacePath` is a Quokka-managed workspace directly under `<stateDir>/workspaces/`.
 * With `workspacesRoot` the parent must be exactly that directory; without it, the parent must be
 * named `workspaces`.
 */
export function isManagedWorkspacePath(workspacePath: string, workspacesRoot?: string): boolean {
  const parent = dirname(resolve(workspacePath));
  if (workspacesRoot === undefined) return basename(parent) === 'workspaces';
  const root = resolve(workspacesRoot);
  return process.platform === 'win32'
    ? parent.toLowerCase() === root.toLowerCase()
    : parent === root;
}

/**
 * Remove a task's git worktree so that a second try always finishes what a first one left behind.
 * `git worktree remove` can fail half way (on Windows, paths in `node_modules` longer than 260
 * characters fail with "Filename too long" after `.git` is already gone), and from then on git no
 * longer calls the directory a working tree. When that happens to a managed workspace, the
 * directory is removed directly and git is told to forget it. A directory outside
 * `<stateDir>/workspaces/` is never removed here: the git error is passed on instead.
 */
async function removeWorktree(repo: string, path: string, managed: boolean): Promise<void> {
  const lockKey = await gitRepoLockKey(repo);
  await withRepoLock(lockKey, async () => {
    if (existsSync(path)) {
      try {
        await git(repo, ['-c', 'core.longpaths=true', 'worktree', 'remove', '--force', path]);
      } catch (err) {
        if (!managed) throw err;
        // Node removes long paths on Windows itself; retry briefly for files held open a moment.
        rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      }
    }
    // Forget the worktree (also when it was removed by hand or half removed above).
    await git(repo, ['worktree', 'prune']).catch(() => '');
  });
}

/** Remove any task-scoped external worker session files (such as `<stateDir>/sessions/pi/<taskId>`) alongside the workspace. */
function removeTaskSessionFiles(workspacePath: string, taskId: string): void {
  const safeId = taskId.replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safeId) return;
  try {
    const parent = dirname(workspacePath);
    if (basename(parent) !== 'workspaces') return;
    const stateRoot = dirname(parent);
    const piSessionDir = join(stateRoot, 'sessions', 'pi', safeId);
    if (existsSync(piSessionDir)) {
      rmSync(piSessionDir, { recursive: true, force: true });
    }
  } catch {
    // Best-effort cleanup of auxiliary session transcripts.
  }
}

/** How long an ended task keeps its workspace when cleanup is on and no other time is given. */
export const WORKSPACE_KEEP_MS = 7 * 24 * 60 * 60_000;
/** How long clean read-only scratch directories and detached repo copies stay before silent reclaim. */
export const READONLY_CACHE_KEEP_MS = 7 * 24 * 60 * 60_000;
const KEPT_STEP = 'cleanup:kept';

export interface CleanupResult {
  removed: string[];
  kept: string[];
}

/** Why a workspace cannot be removed yet, or undefined when nothing would be lost. */
async function keepReason(task: TaskRecord): Promise<'dirty' | 'unpushed' | undefined> {
  const path = task.workspace!;
  // Never destroy uncommitted or untracked changes (e.g. from a failed or stopped worker).
  const dirty = await git(path, ['status', '--porcelain']);
  if (dirty.length > 0) return 'dirty';
  if (!task.baseCommit || (await commitsSince(path, task.baseCommit)) === 0) return undefined;
  const head = await headCommit(path);
  try {
    await git(path, ['merge-base', '--is-ancestor', head, `refs/remotes/origin/${task.branch}`]);
    return undefined;
  } catch {
    return 'unpushed';
  }
}

/** Why one repository's worktree in a task's folder cannot be removed yet. */
async function repoKeepReason(
  path: string,
  repo: TaskRepoRecord,
): Promise<'dirty' | 'unpushed' | undefined> {
  if ((await git(path, ['status', '--porcelain'])).length > 0) return 'dirty';
  if (repo.access !== 'write' || !repo.branch || !repo.baseCommit) return undefined;
  if ((await commitsSince(path, repo.baseCommit)) === 0) return undefined;
  const head = await headCommit(path);
  if (repo.pushedCommit === head) return undefined;
  try {
    await git(path, ['merge-base', '--is-ancestor', head, `refs/remotes/origin/${repo.branch}`]);
    return undefined;
  } catch {
    return 'unpushed';
  }
}

/** For a task on several repositories: why its folder must stay, or undefined when nothing would be lost. */
async function reposKeepReason(
  task: TaskRecord & { repos: TaskRepoRecord[] },
): Promise<'dirty' | 'unpushed' | undefined> {
  let reason: 'unpushed' | undefined;
  for (const repo of task.repos) {
    const path = join(task.workspace!, repo.dir);
    if (!existsSync(join(path, '.git'))) continue;
    // The user's own folder, only linked here: removing the link loses nothing.
    if (lstatSync(path).isSymbolicLink()) continue;
    const found = await repoKeepReason(path, repo);
    if (found === 'dirty') return 'dirty';
    if (found) reason = found;
  }
  // Files the task left beside the repositories are in no repository at all.
  const own = new Set([REPOS_AGENTS_FILE, ...task.repos.map((repo) => repo.dir)]);
  if (hasWorkspaceOutputs(task.workspace!, own)) return 'dirty';
  return reason;
}

/**
 * Remove each repository's worktree in a task's folder and the task's branch in it, then the
 * folder itself when Quokka manages it.
 */
async function removeReposFolder(
  task: TaskRecord & { repos: TaskRepoRecord[] },
  managed: boolean,
): Promise<void> {
  const folder = task.workspace!;
  for (const repo of task.repos) {
    if (!repo.repositoryPath) continue;
    const entryPath = join(folder, repo.dir);
    let isLink = false;
    try {
      isLink = lstatSync(entryPath).isSymbolicLink();
    } catch {
      isLink = false;
    }
    if (isLink) {
      // Never delete files inside a user-owned linked ordinary folder: only unlink the junction/symlink.
      unlinkSync(entryPath);
      continue;
    }
    await removeWorktree(repo.repositoryPath, entryPath, managed);
    if (repo.access === 'write' && repo.branch)
      await git(repo.repositoryPath, ['branch', '-D', repo.branch]).catch(() => undefined);
  }
  if (managed && existsSync(folder))
    rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}

function markWorkspaceKept(
  ledger: Ledger,
  taskId: string,
  reason: 'dirty' | 'unpushed',
  detail?: string,
): void {
  ledger.tasks.step(taskId, {
    externalId: KEPT_STEP,
    kind: 'tool',
    title: t(reason === 'dirty' ? 'task.cleanup.keptDirty' : 'task.cleanup.kept'),
    status: 'done',
    ...(detail ? { detail } : {}),
  });
  ledger.tasks.setWorkspaceState(taskId, reason === 'dirty' ? 'kept-dirty' : 'kept-unpushed');
}

function recordWorkspaceRemoved(
  ledger: Ledger,
  task: TaskRecord,
  path: string,
  options: { standalone: boolean; manual: boolean },
): void {
  ledger.atomic(() => {
    const auditId = ledger.audit.record({
      taskId: task.id,
      actor: options.manual ? 'user' : 'quokka',
      tool: 'workspace.remove',
      effect: 'local-write',
      what: t(options.standalone ? 'task.cleanup.whatStandalone' : 'task.cleanup.what', {
        title: task.title,
      }),
      target: path,
      decision: 'allowed',
      decidedBy: options.manual ? 'user' : 'mode',
    });
    ledger.audit.settle(auditId, 'done');
    ledger.tasks.forgetWorkspace(task.id, options.manual);
  });
}

/** Remove the workspaces of tasks that ended before `now - keepMs`. One failure skips that task. */
export async function cleanWorkspaces(
  ledger: Ledger,
  options: { now?: number; keepMs?: number; signal?: AbortSignal; workspacesRoot?: string } = {},
): Promise<CleanupResult> {
  const before = (options.now ?? Date.now()) - (options.keepMs ?? WORKSPACE_KEEP_MS);
  const { workspacesRoot } = options;
  const result: CleanupResult = { removed: [], kept: [] };
  for (const task of ledger.tasks.withWorkspace()) {
    if (options.signal?.aborted) break;
    if (!ENDED.includes(task.status) || Date.parse(task.updatedAt) > before) continue;
    if (task.closure?.stage === 'pending-next' || task.closure?.stage === 'watching') continue;
    const path = task.workspace!;
    const repo = task.repositoryPath;
    const managed = isManagedWorkspacePath(path, workspacesRoot);
    try {
      if (isMultiRepo(task)) {
        const reason = existsSync(path) ? await reposKeepReason(task) : undefined;
        if (reason !== undefined) {
          result.kept.push(task.id);
          markWorkspaceKept(ledger, task.id, reason);
          continue;
        }
        await removeReposFolder(task, managed);
        removeTaskSessionFiles(path, task.id);
        recordWorkspaceRemoved(ledger, task, path, { standalone: false, manual: false });
        result.removed.push(task.id);
        continue;
      }
      if (!repo) {
        // Never delete a user-owned mounted local directory outside `<stateDir>/workspaces/`.
        if (managed) {
          // The files of a task without a repository exist nowhere else.
          if (existsSync(path) && hasWorkspaceOutputs(path)) {
            result.kept.push(task.id);
            markWorkspaceKept(ledger, task.id, 'dirty', path);
            continue;
          }
          if (existsSync(path)) rmSync(path, { recursive: true, force: true });
          removeTaskSessionFiles(path, task.id);
        }
        recordWorkspaceRemoved(ledger, task, path, { standalone: true, manual: false });
        result.removed.push(task.id);
        continue;
      }
      // A managed directory without `.git` is what an earlier, half finished removal left: that
      // removal already found nothing to lose, and git can no longer look inside it.
      const remnant = managed && existsSync(path) && !existsSync(join(path, '.git'));
      if (existsSync(path) && !remnant) {
        const reason = await keepReason(task);
        if (reason !== undefined) {
          result.kept.push(task.id);
          markWorkspaceKept(ledger, task.id, reason, path);
          continue;
        }
      }
      // Also covers one removed by hand, or half removed by an earlier try.
      await removeWorktree(repo, path, managed);
      if (task.branch) await git(repo, ['branch', '-D', task.branch]).catch(() => undefined);
      removeTaskSessionFiles(path, task.id);
      recordWorkspaceRemoved(ledger, task, path, { standalone: false, manual: false });
      result.removed.push(task.id);
    } catch (err) {
      console.error(`workspace cleanup skipped ${task.id}: ${(err as Error).message}`);
    }
  }
  return result;
}

/**
 * Quietly reclaim clean read-only scratch directories and branchless detached repository copies
 * from ended settled tasks once they exceed `keepMs` (default 7 days), even when general workspace
 * auto-cleanup is off (#249). Never removes copies with branches, uncommitted changes, or
 * standalone directories with user-exported files.
 */
export async function cleanReadonlyCaches(
  ledger: Ledger,
  options: { now?: number; keepMs?: number; signal?: AbortSignal; workspacesRoot?: string } = {},
): Promise<CleanupResult> {
  const before = (options.now ?? Date.now()) - (options.keepMs ?? READONLY_CACHE_KEEP_MS);
  const { workspacesRoot } = options;
  const result: CleanupResult = { removed: [], kept: [] };
  for (const task of ledger.tasks.withWorkspace()) {
    if (options.signal?.aborted) break;
    if (task.branch || (task.repos?.length ?? 0) > 0) continue;
    const isDetachedRepoCopy = Boolean(task.repositoryPath);
    if (!isDetachedRepoCopy) continue;
    if (task.workspaceState === 'kept-dirty' || task.workspaceState === 'kept-unpushed') continue;
    if (!ENDED.includes(task.status) || Date.parse(task.updatedAt) > before) continue;
    if (task.closure?.stage === 'pending-next' || task.closure?.stage === 'watching') continue;
    const path = task.workspace!;
    const repo = task.repositoryPath;
    const managed = isManagedWorkspacePath(path, workspacesRoot);
    try {
      if (!repo) {
        if (!managed) continue;
        if (existsSync(path) && hasWorkspaceOutputs(path)) {
          result.kept.push(task.id);
          continue;
        }
        if (existsSync(path)) rmSync(path, { recursive: true, force: true, maxRetries: 3 });
        removeTaskSessionFiles(path, task.id);
        recordWorkspaceRemoved(ledger, task, path, { standalone: true, manual: false });
        result.removed.push(task.id);
        continue;
      }
      const remnant = managed && existsSync(path) && !existsSync(join(path, '.git'));
      if (existsSync(path) && !remnant) {
        if (await hasWorkspaceChanges(path, task.baseCommit)) {
          ledger.tasks.setWorkspaceState(task.id, 'kept-dirty');
          result.kept.push(task.id);
          continue;
        }
      }
      await removeWorktree(repo, path, managed);
      removeTaskSessionFiles(path, task.id);
      recordWorkspaceRemoved(ledger, task, path, { standalone: false, manual: false });
      result.removed.push(task.id);
    } catch (err) {
      console.error(`readonly cache cleanup skipped ${task.id}: ${(err as Error).message}`);
    }
  }
  return result;
}

/** Manually remove one ended task's workspace at the user's explicit request. */
export async function removeTaskWorkspace(
  ledger: Ledger,
  task: TaskRecord,
  workspacesRoot?: string,
): Promise<void> {
  const path = task.workspace;
  if (!path) {
    ledger.tasks.forgetWorkspace(task.id, true);
    return;
  }
  const repo = task.repositoryPath;
  const managed = isManagedWorkspacePath(path, workspacesRoot);
  if (isMultiRepo(task)) {
    await removeReposFolder(task, managed);
    removeTaskSessionFiles(path, task.id);
    recordWorkspaceRemoved(ledger, task, path, { standalone: false, manual: true });
    return;
  }
  if (!repo) {
    // Never delete a user-owned mounted local directory outside `<stateDir>/workspaces/`.
    if (managed) {
      if (existsSync(path)) rmSync(path, { recursive: true, force: true, maxRetries: 3 });
      removeTaskSessionFiles(path, task.id);
    }
    recordWorkspaceRemoved(ledger, task, path, { standalone: true, manual: true });
    return;
  }
  await removeWorktree(repo, path, managed);
  if (task.branch) await git(repo, ['branch', '-D', task.branch]).catch(() => undefined);
  removeTaskSessionFiles(path, task.id);
  recordWorkspaceRemoved(ledger, task, path, { standalone: false, manual: true });
}
