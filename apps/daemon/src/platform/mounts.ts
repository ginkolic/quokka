// Named local workspace mounts (PRODUCT 3.2, 5): user-configured local directories exposed to
// workers by short alias (`read-write` or `git-worktree`). The main assistant sees
// only `{ alias, mode, available }` and never receives raw host absolute paths.
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type {
  DirectoryBrowseResult,
  DirectoryEntry,
  LocalMount,
  LocalMountMode,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { UserError } from '../shared/errors.ts';
import { git, gitProblem, gitTop } from '../tasks/workspace.ts';
import type { Ledger } from './ledger.ts';

export const MOUNT_ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,39}$/;
export const MOUNT_MODES: readonly LocalMountMode[] = ['read-write', 'git-worktree'];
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

/**
 * True when a directory itself is inside a forbidden OS/credential/state root and must not even be
 * browsed in the Settings directory picker. Unlike `isSensitiveMountPath`, `$HOME` and drive/fs
 * roots remain browsable containers so users can navigate down to their own project folders.
 */
function isForbiddenBrowseRoot(targetRealPath: string, stateRoot?: string): boolean {
  const resolved = safeRealpath(targetRealPath);
  if (stateRoot) {
    const realState = safeRealpath(stateRoot);
    if (sameOrInside(resolved, realState)) return true;
  }
  for (const forbidden of forbiddenRoots(stateRoot)) {
    if (sameOrInside(resolved, forbidden)) return true;
  }
  return false;
}

/** Derive a valid mount alias (`MOUNT_ALIAS_RE`) from a directory path's base name. */
export function suggestMountAlias(dirPath: string): string {
  const base = basename(dirPath.replace(/[\\/]+$/, ''));
  const cleaned = base
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+$/, '')
    .slice(0, 40);
  return MOUNT_ALIAS_RE.test(cleaned) ? cleaned : 'folder';
}

const MAX_BROWSE_ENTRIES = 400;
const SKIP_DIR_NAMES = new Set(['$recycle.bin', 'system volume information']);

function listWindowsDrives(): DirectoryEntry[] {
  const entries: DirectoryEntry[] = [];
  for (let code = 67; code <= 90; code++) {
    const drive = `${String.fromCharCode(code)}:\\`;
    try {
      if (statSync(drive).isDirectory()) {
        entries.push({ name: drive, path: drive, isGitRepo: false });
      }
    } catch {
      // Drive letter not mounted or unreadable; skip quietly.
    }
  }
  return entries;
}

function hasGitAncestor(startDir: string): boolean {
  let cur = startDir;
  for (let depth = 0; depth < 12; depth++) {
    try {
      if (existsSync(join(cur, '.git'))) return true;
    } catch {
      return false;
    }
    const parent = dirname(cur);
    if (samePath(parent, cur)) break;
    cur = parent;
  }
  return false;
}

/**
 * List immediate visible non-sensitive subdirectories for the user-only Settings folder picker.
 * Never returns files, never scans recursively, and never exposes forbidden host directories.
 */
export async function browseDirectories(
  rawPath: string | null | undefined,
  stateRoot?: string,
): Promise<DirectoryBrowseResult> {
  const home = safeRealpath(homedir());

  // On Windows, explicit empty string lists mounted drive roots (C:\, D:\, ...).
  if (rawPath === '' && process.platform === 'win32') {
    return {
      path: '',
      home,
      isGitRepo: false,
      sensitive: true,
      entries: listWindowsDrives(),
    };
  }

  let target: string;
  if (rawPath === undefined || rawPath === null || rawPath.trim() === '') {
    target = home;
  } else {
    const trimmed = rawPath.trim();
    if (trimmed === '~') {
      target = home;
    } else if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
      target = join(home, trimmed.slice(2));
    } else {
      if (trimmed.includes('\0') || !isAbsolute(trimmed)) {
        throw new UserError(t('mounts.badPath'));
      }
      target = trimmed;
    }
  }

  let realPath: string;
  try {
    realPath = realpathSync(target);
    if (!statSync(realPath).isDirectory()) throw new Error('not dir');
  } catch {
    throw new UserError(t('mounts.notDir'));
  }

  if (isForbiddenBrowseRoot(realPath, stateRoot)) {
    throw new UserError(t('mounts.sensitivePath'));
  }

  const parentDir = dirname(realPath);
  const atRoot = samePath(parentDir, realPath);
  const parent: string | undefined = atRoot
    ? process.platform === 'win32'
      ? ''
      : undefined
    : parentDir;

  const entries: DirectoryEntry[] = [];
  try {
    const dirents = readdirSync(realPath, { withFileTypes: true });
    for (const dirent of dirents) {
      if (dirent.name.startsWith('.')) continue;
      if (process.platform === 'win32' && SKIP_DIR_NAMES.has(dirent.name.toLowerCase())) continue;
      const childPath = join(realPath, dirent.name);
      let isDir = dirent.isDirectory();
      if (!isDir && dirent.isSymbolicLink()) {
        try {
          isDir = statSync(childPath).isDirectory();
        } catch {
          isDir = false;
        }
      }
      if (!isDir) continue;
      const childReal = safeRealpath(childPath);
      if (isForbiddenBrowseRoot(childReal, stateRoot)) continue;
      let childGit = false;
      try {
        childGit = existsSync(join(childPath, '.git'));
      } catch {
        childGit = false;
      }
      entries.push({ name: dirent.name, path: childPath, isGitRepo: childGit });
    }
  } catch {
    // Unreadable directory yields an empty list rather than crashing the picker.
  }

  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  if (entries.length > MAX_BROWSE_ENTRIES) {
    entries.length = MAX_BROWSE_ENTRIES;
  }

  const sensitive = isSensitiveMountPath(realPath, stateRoot);
  let isGitRepo = false;
  let gitRoot: string | undefined;
  if (!sensitive && hasGitAncestor(realPath)) {
    try {
      const top = await git(realPath, ['rev-parse', '--show-toplevel']);
      const topReal = safeRealpath(top);
      if (!isSensitiveMountPath(topReal, stateRoot)) {
        isGitRepo = true;
        gitRoot = topReal;
      }
    } catch {
      // Not a usable git worktree; treat as an ordinary folder.
    }
  }

  const suggestedAlias = !sensitive ? suggestMountAlias(gitRoot ?? realPath) : undefined;
  return {
    path: realPath,
    ...(parent !== undefined ? { parent } : {}),
    home,
    isGitRepo,
    ...(gitRoot ? { gitRoot } : {}),
    ...(suggestedAlias ? { suggestedAlias } : {}),
    sensitive,
    entries,
  };
}

/** Validate a user-supplied mount definition and return its canonical real path and resolved mode. */
export async function validateNewMount(
  input: { alias: string; path: string; mode?: LocalMountMode },
  stateRoot?: string,
): Promise<{ alias: string; path: string; mode: LocalMountMode }> {
  const alias = input.alias.trim();
  if (!MOUNT_ALIAS_RE.test(alias)) throw new UserError(t('mounts.badAlias'));
  if (input.mode !== undefined && !MOUNT_MODES.includes(input.mode)) {
    throw new UserError(t('api.badBody'));
  }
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
  if (input.mode === undefined) {
    if (hasGitAncestor(realPath)) {
      let top: string | undefined;
      try {
        top = await gitTop(realPath);
      } catch (err) {
        // A repository git cannot open (another owner, git missing, a dead worktree) must not pass
        // for an ordinary folder: its files would be changed in place, without a branch.
        const detail = gitProblem(err, realPath);
        if (detail) throw new UserError(t('mounts.gitUnreadable', { detail }), { cause: err });
      }
      const topReal = top === undefined ? undefined : safeRealpath(top);
      if (topReal !== undefined && !isSensitiveMountPath(topReal, stateRoot)) {
        return { alias, path: topReal, mode: 'git-worktree' };
      }
    }
    return { alias, path: realPath, mode: 'read-write' };
  }
  if (input.mode === 'git-worktree') {
    try {
      const top = await gitTop(realPath);
      const topReal = safeRealpath(top);
      if (isSensitiveMountPath(topReal, stateRoot)) {
        throw new UserError(t('mounts.sensitivePath'));
      }
      realPath = topReal;
    } catch (err) {
      if (err instanceof UserError) throw err;
      const detail = gitProblem(err, realPath);
      throw new UserError(detail ? t('mounts.gitUnreadable', { detail }) : t('mounts.notGitRepo'), {
        cause: err,
      });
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

  update(currentAlias: string, next: { alias: string; mode: LocalMountMode }): boolean {
    const res = this.ledger.db
      .prepare('UPDATE local_mount SET alias = ?, mode = ? WHERE alias = ?')
      .run(next.alias, next.mode, currentAlias);
    if (Number(res.changes) > 0 && next.alias !== currentAlias) {
      this.ledger.db
        .prepare("UPDATE project_repo SET ref = ? WHERE source = 'local' AND ref = ?")
        .run(next.alias, currentAlias);
    }
    return Number(res.changes) > 0;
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
