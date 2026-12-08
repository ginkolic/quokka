// Shared helpers for explicit composer references (@ projects/repos, / enabled skills) and
// multi-folder project presentation across Web, Desktop, and Mobile.
import type { ChatRefs, NewChatMessage, Project, SkillSummary } from '@quokka/protocol';
import { t } from '@quokka/strings';

export const MAX_COMPOSER_SKILLS = 3;

export interface ComposerTriggerMatch {
  kind: 'project' | 'skill';
  query: string;
  start: number;
  end: number;
}

export interface ProjectRefCandidate {
  kind: 'project' | 'repository';
  id: string;
  name: string;
  description: string;
}

/**
 * Detect an active `@` (project/repository) or `/` (skill) trigger ending at `caret`.
 * Allows start-of-input, whitespace, or CJK/punctuation immediately before `@`/`/`, while ignoring
 * email addresses (`a@b.com`) and URLs/paths (`https://`, `src/app`).
 */
export function detectComposerTrigger(
  text: string,
  caret: number,
): ComposerTriggerMatch | undefined {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, safeCaret);
  const match = before.match(/(?:^|[^A-Za-z0-9._:/-])([@/])([^\s@/]*)$/);
  if (!match) return undefined;
  const symbol = match[1]!;
  const query = match[2] ?? '';
  const start = safeCaret - query.length - 1;
  return {
    kind: symbol === '@' ? 'project' : 'skill',
    query,
    start,
    end: safeCaret,
  };
}

/** Remove the `@query` or `/query` token once the user picks an item from the composer picker. */
export function stripComposerTrigger(
  text: string,
  trigger: Pick<ComposerTriggerMatch, 'start' | 'end'>,
): { text: string; caret: number } {
  const start = Math.max(0, Math.min(trigger.start, text.length));
  const end = Math.max(start, Math.min(trigger.end, text.length));
  const next = text.slice(0, start) + text.slice(end);
  return { text: next, caret: start };
}

/** Whether a `ChatRefs` selection carries at least one project/repo or skill. */
export function hasChatRefs(refs: ChatRefs | undefined): boolean {
  if (!refs) return false;
  return Boolean(refs.project || (refs.skills && refs.skills.length > 0));
}

/** Convert UI `ChatRefs` state into the `NewChatMessage['refs']` request payload. */
export function toNewChatMessageRefs(
  refs: ChatRefs | undefined,
): NewChatMessage['refs'] | undefined {
  if (!refs) return undefined;
  const projectId = refs.project?.kind === 'project' ? refs.project.id : undefined;
  const repository = refs.project?.kind === 'repository' ? refs.project.id : undefined;
  const skillIds =
    refs.skills && refs.skills.length > 0
      ? [...new Set(refs.skills.map((s) => s.id))].slice(0, MAX_COMPOSER_SKILLS)
      : undefined;
  if (!projectId && !repository && !skillIds) return undefined;
  return {
    ...(projectId ? { projectId } : {}),
    ...(repository ? { repository } : {}),
    ...(skillIds ? { skillIds } : {}),
  };
}

/** Concise one-line description of a project's folders for Settings and the `@` picker. */
export function formatProjectFolderSummary(project: Project): string {
  const repos = project.repositories;
  if (repos.length === 1) {
    const only = repos[0]!;
    const isGit = only.source === 'provider' || only.mode === 'git-worktree';
    if (isGit) {
      return t(
        only.readonly
          ? 'settings.projects.summarySingleGitReadOnly'
          : 'settings.projects.summarySingleGit',
      );
    }
    return t(
      only.readonly
        ? 'settings.projects.summarySingleFolderReadOnly'
        : 'settings.projects.summarySingleFolder',
    );
  }
  const gitCount = repos.filter((r) => r.source === 'provider' || r.mode === 'git-worktree').length;
  const roCount = repos.filter((r) => r.readonly).length;
  const parts = [t('settings.projects.summaryMulti', { count: repos.length })];
  if (gitCount > 0) parts.push(t('settings.projects.summaryMultiGit', { count: gitCount }));
  if (roCount > 0) parts.push(t('settings.projects.summaryMultiReadOnly', { count: roCount }));
  return parts.join(' · ');
}

/** Filter configured projects and cached GitHub repositories for the composer `@` picker. */
export function filterProjectCandidates(
  projects: readonly Project[],
  cachedRepos: readonly string[],
  query: string,
): { projects: ProjectRefCandidate[]; repositories: ProjectRefCandidate[] } {
  const q = query.trim().toLowerCase();
  const projectMatches: ProjectRefCandidate[] = [];
  for (const project of projects) {
    const hit =
      !q ||
      project.name.toLowerCase().includes(q) ||
      project.repositories.some((r) => r.ref.toLowerCase().includes(q));
    if (!hit) continue;
    projectMatches.push({
      kind: 'project',
      id: project.id,
      name: project.name,
      description: formatProjectFolderSummary(project),
    });
  }
  const repoMatches: ProjectRefCandidate[] = [];
  for (const repo of cachedRepos) {
    if (q && !repo.toLowerCase().includes(q)) continue;
    repoMatches.push({
      kind: 'repository',
      id: repo,
      name: repo,
      description: t('chat.refs.repoDesc'),
    });
  }
  return { projects: projectMatches, repositories: repoMatches };
}

/** Filter enabled skills for the composer `/` picker. */
export function filterSkillCandidates(
  skills: readonly SkillSummary[],
  query: string,
): SkillSummary[] {
  const q = query.trim().toLowerCase();
  return skills.filter((s) => {
    if (!s.enabled) return false;
    if (!q) return true;
    return (
      s.id.toLowerCase().includes(q) ||
      s.name.toLowerCase().includes(q) ||
      s.description.toLowerCase().includes(q)
    );
  });
}

/** Suggest a unique default project name derived from a selected folder's basename. */
export function suggestProjectNameFromPath(
  rawPath: string,
  existingNames: Iterable<string>,
  preferred?: string,
): string {
  let trimmed = rawPath.trim();
  while (trimmed.endsWith('/') || trimmed.endsWith('\\')) {
    trimmed = trimmed.slice(0, -1);
  }
  const folder = trimmed.split(/[\\/]/).pop();
  const base = (preferred?.trim() || folder?.trim() || 'project')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 40);
  const taken = new Set<string>();
  for (const n of existingNames) taken.add(n.toLowerCase());
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; n < 200; n++) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, 40 - suffix.length)}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return base;
}
