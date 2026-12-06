// Projects (PRODUCT 3.2): a named set of repositories the user configures in Settings, so a task
// can start on all of them at once. A project mixes repositories from the plugin that provides
// repositories (`owner/name`) and local repositories (the alias of a `git-worktree` mount). It is
// not a place in the app: no chat, no screen, no task filter. Only the user changes projects.
import { randomUUID } from 'node:crypto';
import type {
  Project,
  ProjectRepository,
  ProjectRepositoryChange,
  RepositorySource,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { UserError } from '../shared/errors.ts';
import type { Ledger } from './ledger.ts';
import { MOUNT_ALIAS_RE } from './mounts.ts';

export const PROJECT_NAME_MAX = 40;
const PROVIDER_REPO = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const SOURCES: readonly RepositorySource[] = ['provider', 'local'];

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

/** A project's name and repositories as the user gave them, checked; throws a UserError. */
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
    if (source === 'local') {
      const mount = MOUNT_ALIAS_RE.test(ref) ? ledger.mounts.get(ref) : undefined;
      if (!mount || mount.mode !== 'git-worktree')
        throw new UserError(t('projects.notLocalRepo', { alias: ref }));
    }
    const key = `${source}:${ref.toLowerCase()}`;
    if (seen.has(key)) throw new UserError(t('projects.duplicateRepo', { repo: ref }));
    seen.add(key);
    return { source, ref, readonly: r.readonly === true };
  });
  return { name, repositories };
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
          repo.available = Boolean(mount?.available && mount.mode === 'git-worktree');
        }
        return repo;
      }),
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }
}
