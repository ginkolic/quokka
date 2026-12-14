// Projects (PRODUCT 3.2): a named project configured in Settings containing one or more local
// folders (Git repositories or ordinary folders, and backward-compatible with provider repos).
// Only the user changes projects.
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type {
  LocalMountMode,
  Project,
  ProjectRepository,
  ProjectRepositoryChange,
  RepositorySource,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { UserError } from '../shared/errors.ts';
import type { Ledger } from './ledger.ts';
import { MAX_MOUNTS, MOUNT_ALIAS_RE, suggestMountAlias, validateNewMount } from './mounts.ts';

export const PROJECT_NAME_MAX = 40;
const PROVIDER_REPO = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const SOURCES: readonly RepositorySource[] = ['provider', 'local'];
const FOLD_CASE = process.platform === 'win32' || process.platform === 'darwin';

function normPath(p: string): string {
  const r = resolve(p);
  return FOLD_CASE ? r.toLowerCase() : r;
}

function uniqueAlias(baseRaw: string, taken: Set<string>): string {
  const base = (MOUNT_ALIAS_RE.test(baseRaw) ? baseRaw : suggestMountAlias(baseRaw)).slice(0, 40);
  if (!taken.has(base.toLowerCase())) {
    taken.add(base.toLowerCase());
    return base;
  }
  for (let n = 2; n < 200; n++) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, 40 - suffix.length)}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) {
      taken.add(candidate.toLowerCase());
      return candidate;
    }
  }
  throw new UserError(t('mounts.duplicateAlias', { alias: base }));
}

interface ProjectRow {
  id: string;
  name: string;
  created_at: number;
  updated_at: number;
}

interface ProjectRepoRow {
  project_id: string;
  idx: number;
  source: RepositorySource;
  ref: string;
  readonly: number;
}

/** A project's name and folders/repositories as the user gave them, checked; throws a UserError. */
export function validateProject(
  body: unknown,
  ledger: Ledger,
): { name: string; repositories: { source: RepositorySource; ref: string; readonly: boolean }[] } {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new UserError(t('api.badBody'));
  const rec = body as Record<string, unknown>;
  const name = typeof rec['name'] === 'string' ? rec['name'].trim() : '';
  if (!name || name.length > PROJECT_NAME_MAX || /[\r\n\t]/.test(name))
    throw new UserError(t('projects.badName', { max: PROJECT_NAME_MAX }));
  const raw = rec['repositories'];
  if (!Array.isArray(raw) || raw.length === 0) throw new UserError(t('projects.noRepos'));
  const seen = new Set<string>();
  const repositories = raw.map((item: unknown) => {
    const r = (item ?? {}) as Partial<ProjectRepositoryChange>;
    if (typeof r.ref !== 'string' || !SOURCES.includes(r.source as RepositorySource))
      throw new UserError(t('api.badBody'));
    const ref = r.ref.trim();
    const source = r.source as RepositorySource;
    if (source === 'provider' && (!PROVIDER_REPO.test(ref) || ref.includes('..')))
      throw new UserError(t('repo.badName', { repo: ref }));
    let isGit = source === 'provider';
    if (source === 'local') {
      const mount = MOUNT_ALIAS_RE.test(ref) ? ledger.mounts.get(ref) : undefined;
      if (!mount) throw new UserError(t('projects.notLocalRepo', { alias: ref }));
      isGit = mount.mode === 'git-worktree';
    }
    const key = `${source}:${ref.toLowerCase()}`;
    if (seen.has(key)) throw new UserError(t('projects.duplicateRepo', { repo: ref }));
    seen.add(key);
    return { source, ref, readonly: isGit && r.readonly === true };
  });
  return { name, repositories };
}

export interface PreparedProjectChange {
  name: string;
  repositories: { source: RepositorySource; ref: string; readonly: boolean }[];
  /** Newly validated local mounts to register atomically alongside the project. */
  newMounts: { alias: string; path: string; mode: LocalMountMode }[];
}

/**
 * Validate a project creation/update payload, auto-registering any local folder supplied by host
 * `path` (reusing an existing mount when the canonical path is already registered).
 */
export async function prepareProjectChange(
  body: unknown,
  ledger: Ledger,
  stateRoot?: string,
): Promise<PreparedProjectChange> {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new UserError(t('api.badBody'));
  const rec = body as Record<string, unknown>;
  const name = typeof rec['name'] === 'string' ? rec['name'].trim() : '';
  if (!name || name.length > PROJECT_NAME_MAX || /[\r\n\t]/.test(name))
    throw new UserError(t('projects.badName', { max: PROJECT_NAME_MAX }));
  const raw = rec['repositories'];
  if (!Array.isArray(raw) || raw.length === 0) throw new UserError(t('projects.noRepos'));

  const existingMounts = ledger.mounts.list();
  const byPath = new Map<string, string>();
  const takenAliases = new Set<string>();
  for (const m of existingMounts) {
    byPath.set(normPath(m.path), m.alias);
    takenAliases.add(m.alias.toLowerCase());
  }

  const newMounts: { alias: string; path: string; mode: LocalMountMode }[] = [];
  const seen = new Set<string>();
  const repositories: { source: RepositorySource; ref: string; readonly: boolean }[] = [];

  for (const item of raw) {
    const r = (item ?? {}) as Partial<ProjectRepositoryChange>;
    if (!SOURCES.includes(r.source as RepositorySource)) throw new UserError(t('api.badBody'));
    const source = r.source as RepositorySource;
    let ref = typeof r.ref === 'string' ? r.ref.trim() : '';

    // A folder the project already has, sent back as Settings shows it: nothing new to check.
    const sentPath = typeof r.path === 'string' ? r.path.trim() : '';
    const kept =
      source === 'local' && ref && sentPath
        ? existingMounts.find((m) => m.alias === ref && normPath(m.path) === normPath(sentPath))
        : undefined;

    let isGit = source === 'provider';
    if (kept) {
      isGit = kept.mode === 'git-worktree';
    } else if (source === 'provider') {
      if (!ref || !PROVIDER_REPO.test(ref) || ref.includes('..'))
        throw new UserError(t('repo.badName', { repo: ref }));
    } else if (typeof r.path === 'string' && r.path.trim().length > 0) {
      const preferred = ref && MOUNT_ALIAS_RE.test(ref) ? ref : suggestMountAlias(r.path);
      const validated = await validateNewMount({ alias: preferred, path: r.path }, stateRoot);
      const canon = normPath(validated.path);
      const reused = byPath.get(canon);
      isGit = validated.mode === 'git-worktree';
      if (reused) {
        ref = reused;
        const existing = existingMounts.find((m) => m.alias === reused);
        if (existing) isGit = existing.mode === 'git-worktree';
      } else {
        if (existingMounts.length + newMounts.length >= MAX_MOUNTS) {
          throw new UserError(t('assistant.tooMany', { max: MAX_MOUNTS }));
        }
        const alias = uniqueAlias(validated.alias, takenAliases);
        const mode: LocalMountMode =
          validated.mode === 'git-worktree' ? 'git-worktree' : 'read-write';
        newMounts.push({ alias, path: validated.path, mode });
        byPath.set(canon, alias);
        ref = alias;
      }
    } else {
      const mount = MOUNT_ALIAS_RE.test(ref) ? ledger.mounts.get(ref) : undefined;
      if (!mount) throw new UserError(t('projects.notLocalRepo', { alias: ref }));
      isGit = mount.mode === 'git-worktree';
    }

    const key = `${source}:${ref.toLowerCase()}`;
    if (seen.has(key)) throw new UserError(t('projects.duplicateRepo', { repo: ref }));
    seen.add(key);
    repositories.push({ source, ref, readonly: isGit && r.readonly === true });
  }

  return { name, repositories, newMounts };
}

export class ProjectStore {
  private readonly ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  list(): Project[] {
    const rows = this.ledger.db
      .prepare('SELECT * FROM project ORDER BY name COLLATE NOCASE, id')
      .all() as unknown as ProjectRow[];
    return rows.map((row) => this.toProject(row));
  }

  get(id: string): Project | undefined {
    const row = this.ledger.db.prepare('SELECT * FROM project WHERE id = ?').get(id) as
      ProjectRow | undefined;
    return row ? this.toProject(row) : undefined;
  }

  /** By name, ignoring case, as the user and the assistant say it. */
  byName(name: string): Project | undefined {
    const row = this.ledger.db
      .prepare('SELECT * FROM project WHERE name = ? COLLATE NOCASE')
      .get(name.trim()) as ProjectRow | undefined;
    return row ? this.toProject(row) : undefined;
  }

  /** Add a project, or replace one's name and repositories when `id` is given. */
  save(
    project: {
      name: string;
      repositories: { source: RepositorySource; ref: string; readonly: boolean }[];
    },
    id: string = randomUUID(),
    now = Date.now(),
  ): Project {
    return this.ledger.atomic(() => {
      this.ledger.db
        .prepare(
          `INSERT INTO project (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at`,
        )
        .run(id, project.name, now, now);
      this.ledger.db.prepare('DELETE FROM project_repo WHERE project_id = ?').run(id);
      const insert = this.ledger.db.prepare(
        'INSERT INTO project_repo (project_id, idx, source, ref, readonly) VALUES (?, ?, ?, ?, ?)',
      );
      project.repositories.forEach((repo, idx) =>
        insert.run(id, idx, repo.source, repo.ref, repo.readonly ? 1 : 0),
      );
      return this.get(id)!;
    });
  }

  remove(id: string): boolean {
    return this.ledger.atomic(() => {
      this.ledger.db.prepare('DELETE FROM project_repo WHERE project_id = ?').run(id);
      return Number(this.ledger.db.prepare('DELETE FROM project WHERE id = ?').run(id).changes) > 0;
    });
  }

  private toProject(row: ProjectRow): Project {
    const repos = this.ledger.db
      .prepare('SELECT * FROM project_repo WHERE project_id = ? ORDER BY idx')
      .all(row.id) as unknown as ProjectRepoRow[];
    return {
      id: row.id,
      name: row.name,
      repositories: repos.map((r): ProjectRepository => {
        const repo: ProjectRepository = {
          source: r.source,
          ref: r.ref,
          readonly: r.readonly === 1,
        };
        if (r.source === 'local') {
          const mount = this.ledger.mounts.get(r.ref);
          repo.available = Boolean(mount?.available);
          if (mount) {
            repo.path = mount.path;
            repo.mode = mount.mode;
          }
        }
        return repo;
      }),
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }
}
