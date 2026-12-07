// Restore a backup. The archive is untrusted, so no tar touches it: GNU, BSD and Windows tar differ
// on links, names and overwriting. This reader takes only what backup.ts writes, into a new empty
// directory where no link can exist, and creates every path exclusively. A member that would
// replace something, or land under a file, fails on the filesystem's own answer. Only a complete,
// checked copy is swapped in, and a failed swap puts everything back.
// Ported from ginkolic/devbot@24976df src/platform/restore.ts. The allowlist now comes from the
// BackupLayout; DevBot's own fix-ups (workspace paths in bot.toml and session headers, turning off
// connectors, pausing routines, skipping groups/) became the layout's `prepare` hook.
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline, type Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { t } from '@quokka/strings';
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  MANIFEST_NAME,
  type BackupLayout,
  type BackupManifest,
} from './backup-format.ts';
import { restrictSecrets } from './secrets-acl.ts';
import { lockState, physicalPath } from './state-lock.ts';
import { UserError } from '../shared/errors.ts';

const BLOCK = 512;
const MAX_MANIFEST = 64 * 1024;
const MAX_PAX = 64 * 1024;
const CHUNK = 64 * 1024;

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

function bad(why: string): UserError {
  return new UserError(t('restore.refused', { why }));
}

/**
 * A member's name as path parts, or throws. Only plain relative paths pass. Names that mean
 * something else on Windows are refused there: `C:x`, `a\b`, `x::$DATA`, `NUL`, and `name.`, which
 * Windows opens as `name`.
 */
export function memberParts(name: string, platform: NodeJS.Platform = process.platform): string[] {
  const parts = name.split('/');
  if (/[\0-\x1f]/.test(name)) throw bad(t('restore.why.controlChar'));
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..')
      throw bad(t('restore.why.unsafePath', { name }));
    if (
      platform === 'win32' &&
      (/[\\:*?"<>|]/.test(part) || /[. ]$/.test(part) || WINDOWS_RESERVED.test(part))
    ) {
      throw bad(t('restore.why.unsafePath', { name }));
    }
  }
  return parts;
}

/** Reads a stream by exact byte counts. */
class Bytes {
  private readonly source: AsyncIterator<Buffer>;
  private held: Buffer = Buffer.alloc(0);

  constructor(stream: Readable) {
    this.source = stream[Symbol.asyncIterator]();
  }

  /** Up to `max` bytes, or undefined at the end. */
  async chunk(max: number): Promise<Buffer | undefined> {
    while (!this.held.length) {
      const { value, done } = await this.source.next();
      if (done) return undefined;
      this.held = value as Buffer;
    }
    const out = this.held.subarray(0, max);
    this.held = this.held.subarray(out.length);
    return out;
  }

  async exactly(size: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    for (let left = size; left > 0;) {
      const part = await this.chunk(left);
      if (!part) throw bad(t('restore.why.incomplete'));
      parts.push(part);
      left -= part.length;
    }
    return Buffer.concat(parts);
  }

  /** Everything left must be the end-of-archive zeros. Reading on also checks the gzip trailer. */
  async expectEnd(): Promise<void> {
    for (;;) {
      const part = await this.chunk(CHUNK);
      if (!part) return;
      if (part.some((byte) => byte !== 0)) throw bad(t('restore.why.trailing'));
    }
  }
}

interface Header {
  name: string;
  type: string;
  size: number;
  mode: number;
  mtime: number;
}

function text(block: Buffer, at: number, width: number): string {
  const field = block.subarray(at, at + width);
  const end = field.indexOf(0);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(
      end < 0 ? field : field.subarray(0, end),
    );
  } catch {
    throw bad(t('restore.why.notUtf8'));
  }
}

function octal(block: Buffer, at: number, width: number): number {
  const field = block.toString('latin1', at, at + width);
  if (!/^[0-7]+[\0 ]*$/.test(field)) throw bad(t('restore.why.badHeader'));
  return parseInt(field, 8);
}

function parseHeader(block: Buffer): Header {
  if (block.toString('latin1', 257, 265) !== 'ustar\0' + '00') throw bad(t('restore.why.notOurs'));
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : block[i]!;
  if (sum !== octal(block, 148, 8)) throw bad(t('restore.why.badHeader'));
  // backup.ts puts long names in a pax record, so a prefix can only be someone else's archive.
  if (block[345] !== 0) throw bad(t('restore.why.notOurs'));
  return {
    name: text(block, 0, 100),
    type: String.fromCharCode(block[156]!),
    size: octal(block, 124, 12),
    mode: octal(block, 100, 8),
    mtime: octal(block, 136, 12),
  };
}

/** The one pax record backup.ts writes. Anything else, like linkpath or size, is refused. */
function paxPath(body: Buffer): string {
  const line = text(body, 0, body.length);
  const space = line.indexOf(' ');
  const length = Number(line.slice(0, space));
  if (
    space < 1 ||
    !Number.isInteger(length) ||
    length !== body.length ||
    !line.endsWith('\n') ||
    !line.startsWith('path=', space + 1)
  ) {
    throw bad(t('restore.why.badPax'));
  }
  return line.slice(space + 1 + 'path='.length, -1);
}

function parseManifest(body: Buffer): BackupManifest {
  let m: Partial<BackupManifest> | null;
  try {
    m = JSON.parse(body.toString('utf8')) as Partial<BackupManifest> | null;
  } catch {
    throw bad(t('restore.why.manifestUnreadable'));
  }
  if (m?.format !== BACKUP_FORMAT || !Number.isInteger(m.version) || m.version! < 1)
    throw bad(t('restore.why.manifestWrong'));
  if (m.version! > BACKUP_VERSION) throw bad(t('restore.why.newer'));
  if (
    typeof m.created !== 'string' ||
    typeof m.stateDir !== 'string' ||
    !Array.isArray(m.optional) ||
    !m.optional.every((name) => typeof name === 'string') ||
    !Number.isInteger(m.files) ||
    m.files! < 0
  ) {
    throw bad(t('restore.why.manifestWrong'));
  }
  return m as BackupManifest;
}

/** Why the filesystem refused a member; only these mean the archive itself is at fault. */
function collision(err: unknown, name: string): unknown {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EEXIST' || code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR'
    ? bad(t('restore.why.collision', { name }))
    : err;
}

/** Unpack the archive into `dir`, which must be new and empty. Returns the checked manifest. */
async function unpack(input: Readable, dir: string, layout: BackupLayout): Promise<BackupManifest> {
  const bytes = new Bytes(input);
  let manifest: BackupManifest | undefined;
  let path: string | undefined;
  let files = 0;
  const found = new Set<string>();
  for (;;) {
    const block = await bytes.exactly(BLOCK);
    if (block.every((byte) => byte === 0)) {
      if (path !== undefined) throw bad(t('restore.why.paxOrphan'));
      await bytes.expectEnd();
      break;
    }
    const header = parseHeader(block);
    const padded = header.size + ((BLOCK - (header.size % BLOCK)) % BLOCK);
    if (header.type === 'x') {
      if (path !== undefined || header.size > MAX_PAX) throw bad(t('restore.why.badPax'));
      path = paxPath((await bytes.exactly(padded)).subarray(0, header.size));
      continue;
    }
    const name = path ?? header.name;
    path = undefined;

    if (header.type === '1' || header.type === '2') throw bad(t('restore.why.link', { name }));
    if (header.type !== '0' && header.type !== '5') throw bad(t('restore.why.special', { name }));
    const directory = header.type === '5';
    if (directory !== name.endsWith('/') || (directory && header.size)) {
      throw bad(t('restore.why.badEntry', { name }));
    }

    if (!manifest) {
      if (name !== MANIFEST_NAME || directory || header.size > MAX_MANIFEST) {
        throw bad(t('restore.why.noManifest'));
      }
      manifest = parseManifest((await bytes.exactly(padded)).subarray(0, header.size));
      continue;
    }

    const parts = memberParts(directory ? name.slice(0, -1) : name);
    const top = parts[0]!;
    const dirs = [...layout.dirs, ...layout.optional.filter((d) => manifest!.optional.includes(d))];
    const allowed =
      parts.length === 1 ? (directory ? dirs : layout.files).includes(top) : dirs.includes(top);
    if (!allowed) throw bad(t('restore.why.notAllowed', { name }));

    const target = join(dir, ...parts);
    if (directory) {
      await mkdir(target, { mode: 0o700 }).catch((err: unknown) => {
        throw collision(err, name);
      });
      if (parts.length === 1) found.add(top);
      continue;
    }
    const file = await open(target, 'wx', header.mode & 0o100 ? 0o700 : 0o600).catch(
      (err: unknown) => {
        throw collision(err, name);
      },
    );
    try {
      for (let left = header.size; left > 0;) {
        const part = await bytes.chunk(Math.min(left, CHUNK));
        if (!part) throw bad(t('restore.why.incomplete'));
        await file.writeFile(part);
        left -= part.length;
      }
      await file.utimes(header.mtime, header.mtime).catch(() => {});
    } finally {
      await file.close();
    }
    await bytes.exactly(padded - header.size);
    files++;
  }
  if (!manifest) throw bad(t('restore.why.noManifest'));
  for (const name of layout.required)
    if (!found.has(name)) throw bad(t('restore.why.missing', { name }));
  if (files !== manifest.files) throw bad(t('restore.why.count'));
  return manifest;
}

/** Unpack `archive` into the new empty directory `dir`. Damaged gzip counts as a bad archive. */
export async function extractBackup(
  archive: string,
  dir: string,
  layout: BackupLayout,
): Promise<BackupManifest> {
  const gunzip = createGunzip();
  pipeline(createReadStream(archive), gunzip, () => {});
  try {
    return await unpack(gunzip, dir, layout);
  } catch (err) {
    if (String((err as NodeJS.ErrnoException).code).startsWith('Z_')) {
      throw bad(t('restore.why.notGzip'));
    }
    throw err;
  } finally {
    gunzip.destroy();
  }
}

export interface RestoreOptions {
  /** Tests make a chosen rename fail. */
  rename?: typeof rename;
}

export interface RestoreResult {
  root: string;
  /** Where the replaced state is now; unset when there was no state directory. */
  kept?: string;
  manifest: BackupManifest;
  /** What stayed from the current state directory because the backup does not hold it. */
  carried: string[];
}

/** A rename on Windows fails briefly while an antivirus or indexer has a file open. */
async function retried(move: typeof rename, from: string, to: string): Promise<void> {
  for (let tries = 0; ; tries++) {
    try {
      return await move(from, to);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (tries >= 10 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err;
      await new Promise((done) => setTimeout(done, 100));
    }
  }
}

/**
 * Put `staged` at `root`. The current directory is renamed aside, and then whatever the backup does
 * not hold moves into the new one: secrets and workspaces stay at their paths, and no second copy
 * of the secrets is left behind. Throws with everything back in place.
 */
async function swap(
  staged: string,
  root: string,
  kept: string,
  move: typeof rename,
  replaces: (name: string) => boolean,
): Promise<string[]> {
  const had = existsSync(root);
  const carried: string[] = [];
  let swapped = false;
  try {
    if (had) await retried(move, root, kept);
    await retried(move, staged, root);
    swapped = true;
    if (had) {
      for (const name of await readdir(kept)) {
        if (replaces(name)) continue;
        await retried(move, join(kept, name), join(root, name));
        carried.push(name);
      }
    }
    return carried;
  } catch (err) {
    try {
      for (const name of carried.toReversed()) {
        await retried(rename, join(root, name), join(kept, name));
      }
      if (swapped) await retried(rename, root, staged);
      if (had && existsSync(kept)) await retried(rename, kept, root);
    } catch {
      throw new UserError(t('restore.rollbackFailed', { kept, root }));
    }
    throw err;
  }
}

/**
 * Replace the state directory with a backup. Holds the state lock from start to end, so a daemon
 * can neither be running nor start meanwhile.
 */
export async function restoreBackup(
  archive: string,
  stateDir: string,
  layout: BackupLayout,
  options: RestoreOptions = {},
): Promise<RestoreResult> {
  const info = await stat(archive).catch(() => undefined);
  if (!info?.isFile()) throw new UserError(t('restore.noArchive', { path: archive }));
  const root = physicalPath(stateDir);
  if (dirname(root) === root) throw new UserError(t('restore.diskRoot'));
  const lock = await lockState(root);
  let staged: string | undefined;
  try {
    await mkdir(dirname(root), { recursive: true });
    // Beside the state directory: the same volume, so the swap is a rename.
    staged = await mkdtemp(`${root}.restore-`);
    const manifest = await extractBackup(archive, staged, layout);
    await layout.prepare?.(staged, manifest, root);

    const restored = new Set(await readdir(staged));
    const replaces = (name: string) => restored.has(name) || layout.files.includes(name);
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
    let kept = `${root}.before-restore-${stamp}`;
    for (let n = 2; existsSync(kept); n++) kept = `${root}.before-restore-${stamp}-${n}`;
    const had = existsSync(root);
    const carried = await swap(staged, root, kept, options.rename ?? rename, replaces);
    if (layout.secrets) restrictSecrets(join(root, layout.secrets));
    return { root, ...(had ? { kept } : {}), manifest, carried };
  } finally {
    if (staged) await rm(staged, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await lock.release();
  }
}
