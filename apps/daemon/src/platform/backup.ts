// Back up a state directory: only the layout's allowlist, never links or files that look like secrets.
// Ported from ginkolic/devbot@24976df src/platform/backup.ts. The walk now follows a BackupLayout;
// DevBot's Bot workspace skip and its HTTP download stay behind.
import { lstat, open, readdir, rename, rm, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { t } from '@quokka/strings';
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  MANIFEST_NAME,
  type BackupLayout,
  type BackupManifest,
} from './backup-format.ts';
import { isEnvFileName } from './env-files.ts';
import { ChangedFileError, sameFile, tarChunks, type FileId, type TarMember } from './tar.ts';
import { UserError } from '../shared/errors.ts';

const SENSITIVE = new Set([
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.git-credentials',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'secrets',
]);
/** Credential files known by path, not just by name. */
const SENSITIVE_PATH = /(^|\/)(\.docker\/config\.json|\.config\/gh)$/;
const missing = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';

export interface BackupOptions {
  /** Which of the layout's optional directories to include. */
  include?: readonly string[];
}

/** The file's bytes, or undefined when the path no longer holds the file that was listed. */
async function readListed(file: string, listed: FileId): Promise<Buffer | undefined> {
  const handle = await open(file, 'r');
  try {
    return sameFile(await handle.stat({ bigint: true }), listed)
      ? await handle.readFile()
      : undefined;
  } finally {
    await handle.close();
  }
}

export function backupFilename(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `quokka-backup-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.tar.gz`;
}

/** Capture small rewritable files now; stream larger, append-only files at their listed size. */
export async function writeBackup(root: string, layout: BackupLayout, options: BackupOptions = {}) {
  const include = [...(options.include ?? [])];
  for (const name of include)
    if (!layout.optional.includes(name)) throw new Error(`Not an optional directory: ${name}`);
  const members: TarMember[] = [];
  const skipped = { links: 0, sensitive: 0 };
  const roots = await readdir(root).catch((err: unknown) => {
    if (missing(err)) throw new UserError(t('backup.noStateDir', { root }));
    throw err;
  });
  const dirs = [...layout.dirs, ...include];
  const excluded = new Set([
    ...layout.excluded,
    ...layout.optional.filter((name) => !include.includes(name)),
  ]);
  const allowed = new Set([...layout.files, ...dirs]);
  for (const name of roots) if (!allowed.has(name)) excluded.add(name);

  const walk = async (file: string, name: string, kind?: 'file' | 'directory'): Promise<void> => {
    try {
      // Bigint stats, so the file's identity is exact (see FileId).
      let stat = await lstat(file, { bigint: true });
      if (!stat.isFile() && !stat.isDirectory()) {
        skipped.links++;
        return;
      }
      if ((kind === 'file' && !stat.isFile()) || (kind === 'directory' && !stat.isDirectory())) {
        skipped.links++;
        return;
      }
      if (stat.isDirectory()) {
        members.push({ name: `${name}/`, size: 0, mtime: stat.mtime, mode: 0o755 });
        const entries = await readdir(file, { withFileTypes: true });
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        for (const entry of entries) {
          if (!entry.isFile() && !entry.isDirectory()) {
            skipped.links++;
            continue;
          }
          const lower = entry.name.toLowerCase();
          if (
            isEnvFileName(lower) ||
            SENSITIVE.has(lower) ||
            /\.(pem|key)$/.test(lower) ||
            SENSITIVE_PATH.test(`${name}/${lower}`.toLowerCase())
          ) {
            skipped.sensitive++;
            continue;
          }
          await walk(join(file, entry.name), `${name}/${entry.name}`);
        }
        return;
      }
      const checkSize = () => {
        if (stat.size >= 8n ** 11n) throw new UserError(t('backup.tooBig', { name }));
      };
      checkSize();
      let data: Buffer | undefined;
      // Optional directories such as workspaces can hold a lot of small files, and nothing in them
      // is a state file rewritten in place.
      if (stat.size < 1024n * 1024n && !include.includes(name.slice(0, name.indexOf('/')))) {
        for (let attempt = 0; attempt < 5; attempt++) {
          data = await readListed(file, stat);
          const after = await lstat(file, { bigint: true });
          if (
            data &&
            after.isFile() &&
            BigInt(data.length) === stat.size &&
            after.size === stat.size &&
            after.mtimeMs === stat.mtimeMs
          )
            break;
          if (attempt === 4) throw new ChangedFileError(name);
          stat = after;
          checkSize();
        }
      }
      members.push({
        name,
        file,
        ...(data === undefined ? {} : { data }),
        listed: { dev: stat.dev, ino: stat.ino },
        size: Number(stat.size),
        mtime: stat.mtime,
        mode: 0o644 | Number(stat.mode & 0o100n),
      });
    } catch (err) {
      if (!missing(err)) throw err;
    }
  };
  for (const name of layout.files) {
    const snapshot = layout.snapshots?.[name];
    if (!snapshot) {
      await walk(join(root, name), name, 'file');
      continue;
    }
    const data = snapshot(join(root, name));
    if (data)
      members.push({
        name,
        file: join(root, name),
        data,
        size: data.length,
        mtime: new Date(),
        mode: 0o600,
      });
  }
  for (const name of dirs) await walk(join(root, name), name, 'directory');
  const manifest: BackupManifest = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    created: new Date().toISOString(),
    stateDir: root,
    optional: include,
    excluded: [...excluded].sort(),
    files: members.filter((m) => m.file !== undefined).length,
    skipped,
  };
  const data = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  members.unshift({
    name: MANIFEST_NAME,
    data,
    size: data.length,
    mtime: new Date(manifest.created),
    mode: 0o600,
  });
  return { manifest, chunks: tarChunks(members) };
}

export async function backupToFile(
  root: string,
  layout: BackupLayout,
  outPath: string,
  options: BackupOptions = {},
): Promise<BackupManifest> {
  // Check before creating the partial file; an existing destination is never replaced.
  try {
    await lstat(outPath);
    throw new UserError(t('backup.exists', { path: outPath }));
  } catch (err) {
    if (!missing(err)) throw err;
  }
  const partial = `${outPath}.partial`;
  for (let attempt = 0; ; attempt++) {
    let output: FileHandle | undefined;
    try {
      output = await open(partial, 'wx', 0o600);
      const { manifest, chunks } = await writeBackup(root, layout, options);
      await pipeline(Readable.from(chunks), createGzip(), output.createWriteStream());
      await rename(partial, outPath);
      return manifest;
    } catch (err) {
      if (output) {
        await output.close();
        await rm(partial, { force: true });
      }
      if (!(err instanceof ChangedFileError) || attempt >= 2) throw err;
    }
  }
}
