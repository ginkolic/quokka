// Named local workspace mounts (PRODUCT 3.2, 5): user-configured local directories exposed to
// workers by short alias (`read-only`, `read-write`, or `git-worktree`). The main assistant sees
// only `{ alias, mode, available }` and never receives raw host absolute paths.
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { LocalMount, LocalMountMode } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { UserError } from '../shared/errors.ts';
import { git } from '../tasks/workspace.ts';
import type { Ledger } from './ledger.ts';

export const MOUNT_ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,39}$/;
export const MOUNT_MODES: readonly LocalMountMode[] = ['read-only', 'read-write', 'git-worktree'];
export const MAX_MOUNTS = 20;

interface MountRow {
  alias: string;
  path: string;
  mode: LocalMountMode;
  created_at: number;
}

const FOLD_CASE = process.platform === 'win32' || process.platform === 'darwin';

function norm(p: string): string {
  const r = resolve(p);
  return FOLD_CASE ? r.toLowerCase() : r;
}

function samePath(a: string, b: string): boolean {
  return norm(a) === norm(b);
}

function sameOrInside(child: string, parent: string): boolean {
  const c = norm(child);
  const p = norm(parent);
  if (c === p) return true;
  const prefix = p.endsWith(sep) ? p : p + sep;
  return c.startsWith(prefix);
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/** Top-level host directories and credential roots that must never be mounted. */
function forbiddenRoots(stateRoot?: string): string[] {
  const home = safeRealpath(homedir());
  const roots: string[] = [
    ...(process.platform === 'win32'
      ? [
          process.env['SystemRoot'] || 'C:\\Windows',
          process.env['ProgramFiles'] || 'C:\\Program Files',
          process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
          process.env['ProgramData'] || 'C:\\ProgramData',
          ...(process.env['APPDATA'] ? [process.env['APPDATA']] : []),
          ...(process.env['LOCALAPPDATA']
            ? [
                join(process.env['LOCALAPPDATA'], 'Microsoft'),
                join(process.env['LOCALAPPDATA'], 'Google'),
                join(process.env['LOCALAPPDATA'], 'Packages'),
              ]
            : []),
          join(home, 'AppData', 'Roaming'),
          join(home, 'AppData', 'LocalLow'),
          join(home, 'AppData', 'Local', 'Microsoft'),
          join(home, 'AppData', 'Local', 'Google'),
          join(home, 'AppData', 'Local', 'Packages'),
        ]
      : [
          '/etc',
          '/var',
          '/usr',
          '/bin',
          '/sbin',
          '/lib',
          '/root',
          '/proc',
          '/sys',
          '/dev',
          '/System',
          '/Library',
          '/private/etc',
          '/private/var',
          join(home, 'Library', 'Keychains'),
          join(home, 'Library', 'Application Support'),
        ]),
    join(home, '.ssh'),
    join(home, '.aws'),
    join(home, '.azure'),
    join(home, '.gnupg'),
    join(home, '.kube'),
    join(home, '.config'),
    join(home, '.docker'),
    join(home, '.quokka'),
    join(home, '.codex'),
    join(home, '.claude'),
    join(home, '.pi'),
    join(home, '.mozilla'),
  ];
  if (stateRoot) roots.push(safeRealpath(stateRoot));
  return roots.map((r) => safeRealpath(r));
}

export function isSensitiveMountPath(targetRealPath: string, stateRoot?: string): boolean {
  const resolved = safeRealpath(targetRealPath);
  // Reject filesystem roots (/, C:\).
  if (samePath(dirname(resolved), resolved)) return true;
  // Reject $HOME itself and AppData / AppData\Local parent folders directly.
  const home = safeRealpath(homedir());
  if (samePath(resolved, home)) return true;
  if (
    process.platform === 'win32' &&
    (samePath(resolved, join(home, 'AppData')) ||
      samePath(resolved, join(home, 'AppData', 'Local')))
  ) {
    return true;
  }
  // Reject Quokka stateRoot and any parent containing stateRoot (to prevent exposing secrets/).
  if (stateRoot) {
    const realState = safeRealpath(stateRoot);
    if (sameOrInside(resolved, realState) || sameOrInside(realState, resolved)) return true;
  }
  for (const forbidden of forbiddenRoots(stateRoot)) {
    if (sameOrInside(resolved, forbidden)) return true;
  }
  return false;
}

/** Validate a user-supplied mount definition and return its canonical real path. */
export async function validateNewMount(
  input: { alias: string; path: string; mode: LocalMountMode },
  stateRoot?: string,
): Promise<{ alias: string; path: string; mode: LocalMountMode }> {
  const alias = input.alias.trim();
  if (!MOUNT_ALIAS_RE.test(alias)) throw new UserError(t('mounts.badAlias'));
  if (!MOUNT_MODES.includes(input.mode)) throw new UserError(t('api.badBody'));
  const rawPath = input.path.trim();
  if (!rawPath || rawPath.includes('\0') || !isAbsolute(rawPath)) {
    throw new UserError(t('mounts.badPath'));
  }
  let realPath: string;
  try {
    realPath = realpathSync(rawPath);
    if (!statSync(realPath).isDirectory()) throw new Error('not dir');
  } catch {
    throw new UserError(t('mounts.notDir'));
  }
  if (isSensitiveMountPath(realPath, stateRoot)) {
    throw new UserError(t('mounts.sensitivePath'));
  }
  if (input.mode === 'git-worktree') {
    try {
      const top = await git(realPath, ['rev-parse', '--show-toplevel']);
      const topReal = safeRealpath(top);
      if (isSensitiveMountPath(topReal, stateRoot)) {
        throw new UserError(t('mounts.sensitivePath'));
      }
      realPath = topReal;
    } catch (err) {
      if (err instanceof UserError) throw err;
      throw new UserError(t('mounts.notGitRepo'));
    }
  }
  return { alias, path: realPath, mode: input.mode };
}

function isDirAvailable(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function toMount(row: MountRow): LocalMount {
  return {
    alias: row.alias,
    path: row.path,
    mode: row.mode,
    available: isDirAvailable(row.path),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export class MountStore {
  private readonly ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  list(): LocalMount[] {
    const rows = this.ledger.db
      .prepare(
        'SELECT alias, path, mode, created_at FROM local_mount ORDER BY created_at DESC, alias',
      )
      .all() as unknown as MountRow[];
    return rows.map(toMount);
  }

  get(alias: string): LocalMount | undefined {
    const row = this.ledger.db
      .prepare('SELECT alias, path, mode, created_at FROM local_mount WHERE alias = ?')
      .get(alias) as unknown as MountRow | undefined;
    return row ? toMount(row) : undefined;
  }

  add(alias: string, path: string, mode: LocalMountMode, now = Date.now()): LocalMount {
    this.ledger.db
      .prepare('INSERT INTO local_mount (alias, path, mode, created_at) VALUES (?, ?, ?, ?)')
      .run(alias, path, mode, now);
    return {
      alias,
      path,
      mode,
      available: isDirAvailable(path),
      createdAt: new Date(now).toISOString(),
    };
  }

  remove(alias: string): boolean {
    const res = this.ledger.db.prepare('DELETE FROM local_mount WHERE alias = ?').run(alias);
    return Number(res.changes) > 0;
  }

  /** Resolve a mount by alias for a worker, verifying it still exists and is not sensitive on disk. */
  resolveForWorker(
    alias: string,
    stateRoot?: string,
  ): { alias: string; mode: LocalMountMode; realPath: string } {
    const mount = this.get(alias);
    if (!mount) throw new UserError(t('mounts.notFound', { alias }));
    if (!mount.available) throw new UserError(t('mounts.unavailable', { alias }));
    const realPath = safeRealpath(mount.path);
    if (isSensitiveMountPath(realPath, stateRoot)) {
      throw new UserError(t('mounts.sensitivePath'));
    }
    return { alias: mount.alias, mode: mount.mode, realPath };
  }
}
