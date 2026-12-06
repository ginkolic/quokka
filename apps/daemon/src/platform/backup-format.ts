// What a backup holds, shared by the writer (backup.ts) and the reader (restore.ts). Both sides use
// an allowlist: a file added to the state directory later stays out of backups until the layout
// names it, so a new kind of secret cannot slip in.
// Ported from ginkolic/devbot@24976df src/platform/backup-format.ts. DevBot's fixed list of files
// became the BackupLayout the caller passes in, since this project's state layout is its own.

/** The first member of every backup. */
export const MANIFEST_NAME = 'quokka-backup.json';

export const BACKUP_FORMAT = 'quokka-backup';
export const BACKUP_VERSION = 1;

/** Which parts of a state directory a backup holds. Every name is a top-level name. */
export interface BackupLayout {
  /** Files a backup may hold, written in this order. */
  files: readonly string[];
  /** Directories a backup always holds. */
  dirs: readonly string[];
  /** Directories a backup holds only when asked to, such as workspaces. */
  optional: readonly string[];
  /** Directories a restorable backup must contain. */
  required: readonly string[];
  /** Left out on purpose. Listed in the manifest, with any unknown top-level names found. */
  excluded: readonly string[];
  /**
   * Files written from a consistent snapshot instead of copied while open, such as a database.
   * Each returns the bytes, or undefined when there is nothing to snapshot.
   */
  snapshots?: Readonly<Record<string, (path: string) => Buffer | undefined>>;
  /** The secrets directory, kept owner-only after a restore. */
  secrets?: string;
  /**
   * Called on the checked, unpacked copy before it replaces the state directory, to adapt it:
   * move paths, turn off what must not reconnect by itself. A throw leaves everything as it was.
   */
  prepare?: (staged: string, manifest: BackupManifest, root: string) => Promise<void>;
}

export interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  version: number;
  /** ISO time. */
  created: string;
  /** The state directory it was taken from, so `prepare` can move paths that pointed into it. */
  stateDir: string;
  /** The optional directories this backup holds. */
  optional: string[];
  /** Top-level names left out. */
  excluded: string[];
  /** Regular files in the archive, not counting the manifest; restore checks this. */
  files: number;
  /** What the walk left out: links and other non-files, and files that look like secrets. */
  skipped: { links: number; sensitive: number };
}
