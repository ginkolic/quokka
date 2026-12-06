// A ustar writer. The archive is written here rather than by the system tar: the tar that ships
// with Windows follows directory junctions, which would pull in files from outside the folder.
// Only real files and directories the caller lists go in; links never do.
// Ported from ginkolic/devbot@24976df src/platform/export.ts (the tar writer).
import { open } from 'node:fs/promises';
import { t } from '@quokka/strings';
import { UserError } from '../shared/errors.ts';

const BLOCK = 512;
/** A ustar size field holds 11 octal digits. */
export const MAX_FILE = 8 ** 11;

export interface TarMember {
  /** Path inside the archive, with forward slashes. */
  name: string;
  /** Absolute path; undefined for a directory. */
  file?: string;
  /** A small file captured while listing, instead of read during streaming. */
  data?: Buffer;
  mode?: number;
  /** The file as listed. The path could be a link by the time it is read, so this is rechecked. */
  listed?: FileId;
  size: number;
  mtime: Date;
}

function header(
  name: string,
  size: number,
  mtime: Date,
  type: '0' | '5' | 'x',
  mode?: number,
): Buffer {
  const block = Buffer.alloc(BLOCK);
  const octal = (value: number, at: number, width: number) =>
    block.write(value.toString(8).padStart(width - 1, '0') + '\0', at, 'latin1');
  block.write(name, 0, 100, 'utf8');
  octal(mode ?? (type === '5' ? 0o755 : 0o644), 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(Math.max(0, Math.floor(mtime.getTime() / 1000)), 136, 12);
  block.fill(' ', 148, 156);
  block.write(type, 156, 'latin1');
  block.write('ustar\0' + '00', 257, 'latin1');
  octal(
    block.reduce((sum, byte) => sum + byte, 0),
    148,
    7,
  );
  return block;
}

function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  const bytes = Buffer.byteLength(body);
  let length = bytes + String(bytes).length;
  if (String(length).length !== String(bytes).length) length = bytes + String(length).length;
  return Buffer.from(`${length}${body}`);
}

const padding = (size: number) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

/**
 * Which file a path held, from bigint stats. A Windows file index is 64 bits with the reuse count in
 * the top bits, so as a plain number nearby files round to the same ino and a swap goes unseen.
 */
export interface FileId {
  dev: bigint;
  ino: bigint;
}

export function sameFile(a: FileId, b: FileId): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** A file shrank or vanished while streaming, or a small file would not hold still. */
export class ChangedFileError extends UserError {
  constructor(name: string) {
    super(t('tar.changed', { name }));
  }
}

/** The uncompressed archive. Throws when a listed file can no longer be read. */
export async function* tarChunks(members: readonly TarMember[]): AsyncGenerator<Buffer> {
  for (const { name, file, data, size, mtime, mode, listed } of members) {
    // Long and non-ASCII names go in a pax record, so they survive every tar.
    if (name.length > 100 || !/^[\x20-\x7e]*$/.test(name)) {
      const record = paxRecord('path', name);
      yield header('PaxHeader', record.length, mtime, 'x');
      yield record;
      yield padding(record.length);
    }
    yield header(name, size, mtime, file || data !== undefined ? '0' : '5', mode);
    if (data !== undefined) {
      yield data;
      yield padding(size);
      continue;
    }
    if (!file) continue;
    let sent = 0;
    if (size > 0) {
      try {
        const handle = await open(file, 'r');
        try {
          if (listed && !sameFile(await handle.stat({ bigint: true }), listed))
            throw new ChangedFileError(name);
          for await (const chunk of handle.createReadStream({ end: size - 1, autoClose: false })) {
            sent += (chunk as Buffer).length;
            yield chunk as Buffer;
          }
        } finally {
          await handle.close();
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    // The header is already out, so a file that shrank would corrupt everything after it.
    if (sent !== size) throw new ChangedFileError(name);
    yield padding(size);
  }
  yield Buffer.alloc(BLOCK * 2);
}
