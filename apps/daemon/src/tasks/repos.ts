// Local copies of repositories, kept under the state directory's repos/ for tasks to make
// worktrees from. The plugin that provides repositories clones them; the user's own checkouts are
// never used or touched.
import { existsSync, readdirSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { t } from '@quokka/strings';
import type { ApprovalGate } from '../approvals/gate.ts';
import { UserError } from '../shared/errors.ts';
import { git } from './workspace.ts';

/** Clones `repository` (owner/name) into `path`. */
export type CloneRepo = (repository: string, path: string) => Promise<void>;

const NAME = /^[\w.-]+\/[\w.-]+$/;
const SEGMENT = /^[\w.-]+$/;
const MAX_CACHED_REPOS = 50;
const SAFE_REF = /^[^\s\x00-\x1f\x7f~^:?*[\\]+$/;
const FETCHABLE_REMOTE_REF = /^refs\/[A-Za-z0-9._/-]+$/;
const PULL_HEAD_REF = /^refs\/pull\/(\d+)\/head$/;

function isSafeRef(ref: string): boolean {
  return (
    ref.length > 0 &&
    ref.length <= 250 &&
    SAFE_REF.test(ref) &&
    !ref.startsWith('-') &&
    !ref.includes('..') &&
    !ref.includes('@{') &&
    !ref.endsWith('/') &&
    !ref.endsWith('.lock')
  );
}

function localRefForRemote(remoteRef: string): string {
  const pr = remoteRef.match(PULL_HEAD_REF);
  if (pr) return `refs/remotes/origin/pr/${pr[1]}`;
  return `refs/remotes/origin/quokka-ref/${remoteRef.slice('refs/'.length)}`;
}

/**
 * List cached `owner/name` repositories cloned under `reposDir` without exposing filesystem paths.
 */
export function listCachedRepos(reposDir: string): string[] {
  if (!existsSync(reposDir)) return [];
  const out: string[] = [];
  let owners;
  try {
    owners = readdirSync(reposDir, { withFileTypes: true });
  } catch {
    return [];
  }
  owners.sort((a, b) => a.name.localeCompare(b.name));
  for (const owner of owners) {
    if (out.length >= MAX_CACHED_REPOS) break;
    if (!owner.isDirectory() || owner.isSymbolicLink() || !SEGMENT.test(owner.name)) continue;
    const ownerDir = join(reposDir, owner.name);
    let repos;
    try {
      repos = readdirSync(ownerDir, { withFileTypes: true });
    } catch {
      continue;
    }
    repos.sort((a, b) => a.name.localeCompare(b.name));
    for (const repo of repos) {
      if (out.length >= MAX_CACHED_REPOS) break;
      if (!repo.isDirectory() || repo.isSymbolicLink() || !SEGMENT.test(repo.name)) continue;
      if (existsSync(join(ownerDir, repo.name, '.git'))) {
        out.push(`${owner.name}/${repo.name}`);
      }
    }
  }
  return out;
}

/** Per-repository lock so concurrent tasks on the same repo serialize clone/fetch. */
const repoLocks = new Map<string, Promise<unknown>>();
function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
  const prev = repoLocks.get(key) ?? Promise.resolve();
  const next = prev.then(work, work);
  const tail = next.then(
    () => {
      if (repoLocks.get(key) === tail) repoLocks.delete(key);
    },
    () => {
      if (repoLocks.get(key) === tail) repoLocks.delete(key);
    },
  );
  repoLocks.set(key, tail);
  return next;
}

/**
 * The local copy of `repository`, cloned the first time and fetched every time after. Reading
 * GitHub into the daemon's own folder is a read-only product tool; it goes through the gate all
 * the same, so it is in the audit trail.
 */
export async function ensureRepo(
  repository: string,
  reposDir: string,
  clone: CloneRepo,
  gate: ApprovalGate,
  taskId: string,
): Promise<string> {
  const parts = repository.split('/');
  if (
    !NAME.test(repository) ||
    repository.includes('..') ||
    parts.length !== 2 ||
    parts[0] === '.' ||
    parts[1] === '.'
  )
    throw new UserError(t('repo.badName', { repo: repository }));
  const path = join(reposDir, ...repository.split('/'));
  return serialized(path, async () => {
    const fresh = !existsSync(join(path, '.git'));
    const outcome = await gate.request(
      {
        taskId,
        runtime: 'quokka',
        actor: 'tool:git',
        tool: fresh ? 'git.clone' : 'git.fetch',
        effect: 'read-only',
        what: t(fresh ? 'repo.clone' : 'repo.fetch', { repo: repository }),
        where: repository,
        preview: fresh ? `gh repo clone ${repository} ${path}` : `git -C ${path} fetch origin`,
        reversible: true,
      },
      { watched: true },
    );
    if (!outcome.run) throw new UserError(t('repo.notAllowed', { repo: repository }));
    try {
      if (fresh) {
        await mkdir(dirname(path), { recursive: true });
        await clone(repository, path);
      } else await git(path, ['fetch', '--quiet', '--prune', 'origin'], 5 * 60_000);
      gate.settle(outcome.auditId, 'done');
    } catch (err) {
      gate.settle(outcome.auditId, 'failed', (err as Error).message);
      throw new UserError(
        t('repo.fetchFailed', { repo: repository, detail: (err as Error).message }),
        {
          cause: err,
        },
      );
    }
    return path;
  });
}

/** Whether `ref` (for example `origin/main`) resolves to a commit in the local copy at `path`. */
export async function hasRepoRef(path: string, ref: string): Promise<boolean> {
  if (!isSafeRef(ref)) return false;
  return git(path, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).then(
    () => true,
    () => false,
  );
}

/**
 * Fetch a specific remote ref (such as `refs/pull/42/head`) from `origin` into the daemon's cached
 * copy and return the local remote-tracking ref name. Goes through the approval gate like
 * `ensureRepo`.
 */
export async function fetchRepoRef(
  repository: string,
  path: string,
  remoteRef: string,
  gate: ApprovalGate,
  taskId: string,
): Promise<string> {
  const parts = repository.split('/');
  if (
    !NAME.test(repository) ||
    repository.includes('..') ||
    parts.length !== 2 ||
    parts[0] === '.' ||
    parts[1] === '.'
  )
    throw new UserError(t('repo.badName', { repo: repository }));
  if (!FETCHABLE_REMOTE_REF.test(remoteRef) || !isSafeRef(remoteRef) || remoteRef.includes('//')) {
    throw new UserError(t('task.noBase', { base: remoteRef }));
  }
  const localRef = localRefForRemote(remoteRef);
  return serialized(path, async () => {
    const outcome = await gate.request(
      {
        taskId,
        runtime: 'quokka',
        actor: 'tool:git',
        tool: 'git.fetch',
        effect: 'read-only',
        what: t('repo.fetchRef', { repo: repository, ref: remoteRef }),
        where: repository,
        preview: `git -C ${path} fetch origin +${remoteRef}:${localRef}`,
        reversible: true,
      },
      { watched: true },
    );
    if (!outcome.run) throw new UserError(t('repo.notAllowed', { repo: repository }));
    try {
      await git(path, ['fetch', '--quiet', 'origin', `+${remoteRef}:${localRef}`], 5 * 60_000);
      gate.settle(outcome.auditId, 'done');
    } catch (err) {
      gate.settle(outcome.auditId, 'failed', (err as Error).message);
      throw new UserError(
        t('repo.fetchFailed', { repo: repository, detail: (err as Error).message }),
        { cause: err },
      );
    }
    return localRef;
  });
}

/** Where a task on the user's own checkout starts, and how that compares with the remote. */
export interface FreshBase {
  /** The commit to start from; absent means the checkout's own HEAD. */
  base?: string;
  /** The remote branch it was compared with, such as `origin/main`. */
  remote: string;
  /** Commits the remote branch has that the checkout does not. */
  behind: number;
  /** Set when the remote could not be read, so nobody knows whether the checkout is current. */
  failed?: string;
}

/** Longer than this and the task starts from what is on disk rather than keep the user waiting. */
const FRESH_BASE_TIMEOUT_MS = 60_000;

/**
 * Compare a checkout of the user's with its remote branch before a task starts in it, so new work
 * does not quietly begin from an old version. Only remote-tracking refs are updated: the user's
 * branches and files are never touched. A checkout that is simply behind starts from the remote's
 * commit; one with commits of its own starts from those, since the remote does not have them.
 * Undefined when there is nothing to compare with.
 */
export async function freshBase(
  repository: string,
  gate: ApprovalGate,
  taskId: string,
): Promise<FreshBase | undefined> {
  const read = (...args: string[]) => git(repository, args).catch(() => '');
  const branch = await read('symbolic-ref', '--quiet', '--short', 'HEAD');
  if (!branch) return undefined;
  const remoteName = (await read('config', '--get', `branch.${branch}.remote`)) || 'origin';
  if (remoteName === '.' || !(await read('config', '--get', `remote.${remoteName}.url`)))
    return undefined;
  const merge = (await read('config', '--get', `branch.${branch}.merge`)) || `refs/heads/${branch}`;
  const name = merge.replace(/^refs\/heads\//, '');
  const tracking = `refs/remotes/${remoteName}/${name}`;
  if (!isSafeRef(remoteName) || !isSafeRef(name) || !(await hasRepoRef(repository, tracking)))
    return undefined;
  const remote = `${remoteName}/${name}`;

  const failed = await serialized(repository, async () => {
    const outcome = await gate.request(
      {
        taskId,
        runtime: 'quokka',
        actor: 'tool:git',
        tool: 'git.fetch',
        effect: 'read-only',
        what: t('repo.fetchLatest', { remote }),
        where: repository,
        preview: `git -C ${repository} fetch ${remoteName} +${merge}:${tracking}`,
        reversible: true,
      },
      { watched: true },
    );
    if (!outcome.run) return t('repo.notAllowed', { repo: remote });
    try {
      await git(
        repository,
        ['fetch', '--quiet', '--no-tags', remoteName, `+${merge}:${tracking}`],
        FRESH_BASE_TIMEOUT_MS,
      );
      gate.settle(outcome.auditId, 'done');
      return undefined;
    } catch (err) {
      gate.settle(outcome.auditId, 'failed', (err as Error).message);
      return (err as Error).message;
    }
  });

  const count = async (range: string) => Number((await read('rev-list', '--count', range)) || 0);
  const behind = await count(`HEAD..${tracking}`);
  const base =
    behind > 0 && (await count(`${tracking}..HEAD`)) === 0
      ? await read('rev-parse', '--verify', `${tracking}^{commit}`)
      : '';
  return { remote, behind, ...(base ? { base } : {}), ...(failed ? { failed } : {}) };
}
