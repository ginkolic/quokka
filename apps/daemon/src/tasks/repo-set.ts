// Which repositories a task works on when the assistant names a project or several repositories
// (#251). A project brings all of its repositories by default; the assistant may leave some out or
// change whether one is only read, but it cannot add one from outside the project. Without a
// project, each repository is `owner/name` (from the plugin that provides repositories) or the
// alias of a local repository registered in Settings. Quokka never looks for repositories itself.
import { t } from '@quokka/strings';
import type { Ledger } from '../platform/ledger.ts';
import { UserError } from '../shared/errors.ts';
import { REPOSITORY } from './repo-tasks.ts';
import type { TaskInput } from './runner.ts';

export interface RepoChoice {
  /** `owner/name` or a local repository's alias. */
  repo: string;
  readonly?: boolean;
}

export interface RepoSet {
  project?: string;
  repos: NonNullable<TaskInput['repos']>;
  /** True when at least one writable local member is an in-place folder without git-worktree isolation. */
  hasInPlaceWrite?: boolean;
  /** True when at least one writable member is a git repository (provider or local git-worktree). */
  hasGitWrite?: boolean;
}

/** The repositories for `project` and/or `repositories`; undefined when neither was given. */
export function resolveRepoSet(
  ledger: Ledger,
  project: string | undefined,
  repositories: readonly RepoChoice[] | undefined,
): RepoSet | undefined {
  const choices = (repositories ?? [])
    .map((c) => ({ ...c, repo: c.repo.trim() }))
    .filter((c) => c.repo);
  const projectName = project?.trim();
  if (!projectName && choices.length === 0) return undefined;
  const seen = new Set<string>();
  for (const c of choices) {
    const key = c.repo.toLowerCase();
    if (seen.has(key)) throw new UserError(t('task.repos.duplicate', { repo: c.repo }));
    seen.add(key);
  }

  let picked: { ref: string; source: 'provider' | 'local'; readonly: boolean }[];
  let name: string | undefined;
  if (projectName) {
    const found = ledger.projects.byName(projectName);
    if (!found) throw new UserError(t('projects.notFoundName', { name: projectName }));
    name = found.name;
    if (choices.length === 0) {
      picked = found.repositories.map((r) => ({ ...r }));
    } else {
      const byRef = new Map(found.repositories.map((r) => [r.ref.toLowerCase(), r]));
      for (const c of choices)
        if (!byRef.has(c.repo.toLowerCase()))
          throw new UserError(t('task.repos.notInProject', { repo: c.repo, project: found.name }));
      const chosen = new Map(choices.map((c) => [c.repo.toLowerCase(), c]));
      // The project's order, with what this task changes.
      picked = found.repositories
        .filter((r) => chosen.has(r.ref.toLowerCase()))
        .map((r) => {
          const c = chosen.get(r.ref.toLowerCase())!;
          return { ...r, readonly: c.readonly ?? r.readonly };
        });
    }
  } else {
    picked = choices.map((c) => ({
      ref: c.repo,
      source: c.repo.includes('/') ? 'provider' : 'local',
      readonly: c.readonly === true,
    }));
  }

  let hasInPlaceWrite = false;
  let hasGitWrite = false;
  const repos = picked.map((r): NonNullable<TaskInput['repos']>[number] => {
    let access: 'write' | 'readonly' = r.readonly ? 'readonly' : 'write';
    if (r.source === 'provider') {
      if (!REPOSITORY.test(r.ref) || r.ref.includes('..'))
        throw new UserError(t('task.repos.unknown', { repo: r.ref }));
      if (access === 'write') hasGitWrite = true;
      return { name: r.ref, source: 'provider', access };
    }
    const mount = ledger.mounts.get(r.ref);
    if (!mount) throw new UserError(t('task.repos.unknown', { repo: r.ref }));
    if (!mount.available)
      throw new UserError(
        name
          ? t('task.repos.unavailable', { project: name, repo: r.ref })
          : t('mounts.unavailable', { alias: r.ref }),
      );
    if (mount.mode === 'read-only' && !r.readonly && !projectName) {
      access = 'readonly';
    }
    if (access === 'write') {
      if (mount.mode === 'git-worktree') hasGitWrite = true;
      else hasInPlaceWrite = true;
    }
    return { name: mount.alias, source: 'local', access, repository: mount.path };
  });
  if (!projectName && !repos.some((r) => r.access === 'write'))
    throw new UserError(t('task.repos.noWritable'));
  return {
    ...(name ? { project: name } : {}),
    repos,
    ...(hasInPlaceWrite ? { hasInPlaceWrite: true } : {}),
    ...(hasGitWrite ? { hasGitWrite: true } : {}),
  };
}
