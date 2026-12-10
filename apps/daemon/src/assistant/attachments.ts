// Conversation attachments (images + safe general text/code/CSV/JSON/PDF files): stored as raw
// files in `<stateDir>/attachments/` with metadata in SQLite (`chat_attachment`). Magic bytes or
// strict UTF-8 validation are always checked so active HTML/SVG/executable uploads are rejected.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { ChatAttachment, ImageMimeType } from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { Ledger } from '../platform/ledger.ts';
import { UserError } from '../shared/errors.ts';

export const ALLOWED_IMAGE_MIMES: readonly ImageMimeType[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
];

/** Allowed non-image text/data/document MIME types (never HTML, SVG, or executables). */
export const ALLOWED_FILE_MIMES: readonly string[] = [
  'text/plain',
  'text/markdown',
  'text/csv',
  'text/tab-separated-values',
  'text/yaml',
  'text/xml',
  'text/javascript',
  'text/typescript',
  'text/x-python',
  'text/x-log',
  'application/json',
  'application/x-ndjson',
  'application/x-yaml',
  'application/xml',
  'application/javascript',
  'application/pdf',
];

/** Extension -> canonical safe MIME mapping for general text/code/PDF files. */
const EXT_FILE_MIME: Record<string, string> = {
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.ndjson': 'application/x-ndjson',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.toml': 'text/plain',
  '.ini': 'text/plain',
  '.cfg': 'text/plain',
  '.conf': 'text/plain',
  '.xml': 'application/xml',
  '.sql': 'text/plain',
  '.py': 'text/x-python',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.jsx': 'text/javascript',
  '.css': 'text/plain',
  '.sh': 'text/plain',
  '.go': 'text/plain',
  '.rs': 'text/plain',
  '.java': 'text/plain',
  '.c': 'text/plain',
  '.cpp': 'text/plain',
  '.h': 'text/plain',
  '.hpp': 'text/plain',
  '.rb': 'text/plain',
  '.php': 'text/plain',
  '.diff': 'text/plain',
  '.patch': 'text/plain',
  '.pdf': 'application/pdf',
};

const BLOCKED_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.xhtml',
  '.svg',
  '.svgz',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bat',
  '.cmd',
  '.ps1',
  '.msi',
  '.app',
  '.dmg',
]);

/** Maximum size of a single uploaded attachment (10 MB). */
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
/** Maximum size of a text/code attachment (2 MB). */
export const TEXT_ATTACHMENT_MAX_BYTES = 2 * 1024 * 1024;
/** Maximum attachments on a single message. */
export const ATTACHMENTS_PER_MESSAGE = 4;
/** Unbound (orphan) uploads are pruned after 24 hours. */
export const ORPHAN_ATTACHMENT_KEEP_MS = 24 * 60 * 60_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_DIMENSION = 32_768;
const FILENAME_MAX = 120;

export interface InspectedImage {
  mimeType: ImageMimeType;
  width?: number;
  height?: number;
}

export function isAllowedImageMime(value: string): value is ImageMimeType {
  const base = value.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return (ALLOWED_IMAGE_MIMES as readonly string[]).includes(base);
}

export function isImageAttachment(meta: Pick<ChatAttachment, 'kind' | 'mimeType'>): boolean {
  if (meta.kind === 'file') return false;
  if (meta.kind === 'image') return true;
  return isAllowedImageMime(meta.mimeType);
}

export function isTextAttachment(meta: Pick<ChatAttachment, 'kind' | 'mimeType'>): boolean {
  if (isImageAttachment(meta)) return false;
  return meta.mimeType !== 'application/pdf';
}

/** Sanitize an uploaded filename to a safe basename (no directory traversal or control chars). */
export function sanitizeFilename(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let cleaned = raw.trim();
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch {
    // Keep raw if not URI-encoded.
  }
  const base = cleaned.split(/[\\/]/).pop() ?? '';
  const safe = base
    .replace(/[\x00-\x1f\x7f<>:"|?*]/g, '')
    .replace(/^\.+/, '')
    .trim();
  if (!safe) return undefined;
  return safe.length > FILENAME_MAX ? safe.slice(0, FILENAME_MAX) : safe;
}

/** Detect an allowed image format from magic bytes and extract pixel dimensions when present. */
export function inspectImage(buf: Buffer): InspectedImage | undefined {
  if (buf.length < 12) return undefined;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    let width: number | undefined;
    let height: number | undefined;
    if (buf.length >= 24 && buf.toString('ascii', 12, 16) === 'IHDR') {
      width = buf.readUInt32BE(16);
      height = buf.readUInt32BE(20);
    }
    return withDimensions('image/png', width, height);
  }
  // GIF: GIF87a or GIF89a
  if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') {
    return withDimensions('image/gif', buf.readUInt16LE(6), buf.readUInt16LE(8));
  }
  // WebP: RIFF....WEBP
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const dims = webpDimensions(buf);
    return withDimensions('image/webp', dims?.width, dims?.height);
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    const dims = jpegDimensions(buf);
    return withDimensions('image/jpeg', dims?.width, dims?.height);
  }
  return undefined;
}

function isPdfBuffer(buf: Buffer): boolean {
  return buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-';
}

function isLikelyUtf8Text(buf: Buffer): boolean {
  if (buf.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

function normalizedExt(filename: string | undefined): string {
  if (!filename) return '';
  const cleaned = filename.replace(/[. ]+$/, '');
  return extname(cleaned).toLowerCase();
}

function inspectFileAttachment(
  buf: Buffer,
  declaredMime: string,
  filename: string | undefined,
): { mimeType: string; filename?: string } | undefined {
  const ext = normalizedExt(filename);
  if (ext && BLOCKED_EXTENSIONS.has(ext)) return undefined;
  if (declaredMime === 'text/html' || declaredMime === 'image/svg+xml') return undefined;

  if (declaredMime === 'application/pdf' || ext === '.pdf') {
    if (!isPdfBuffer(buf)) return undefined;
    return {
      mimeType: 'application/pdf',
      ...(filename ? { filename } : { filename: 'document.pdf' }),
    };
  }

  const extMime = ext ? EXT_FILE_MIME[ext] : undefined;
  let resolvedMime: string | undefined;
  if (ALLOWED_FILE_MIMES.includes(declaredMime)) {
    resolvedMime = extMime ?? declaredMime;
  } else if (
    (!declaredMime || declaredMime === 'application/octet-stream') &&
    extMime &&
    extMime !== 'application/pdf'
  ) {
    resolvedMime = extMime;
  }
  if (!resolvedMime) return undefined;
  if (buf.length > TEXT_ATTACHMENT_MAX_BYTES) {
    throw new UserError(t('assistant.attachmentTooBig'));
  }
  if (!isLikelyUtf8Text(buf)) return undefined;
  return { mimeType: resolvedMime, ...(filename ? { filename } : {}) };
}

function withDimensions(
  mimeType: ImageMimeType,
  width: number | undefined,
  height: number | undefined,
): InspectedImage {
  const valid =
    width !== undefined &&
    height !== undefined &&
    width > 0 &&
    height > 0 &&
    width <= MAX_DIMENSION &&
    height <= MAX_DIMENSION;
  return valid ? { mimeType, width, height } : { mimeType };
}

function webpDimensions(buf: Buffer): { width: number; height: number } | undefined {
  if (buf.length < 16) return undefined;
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X' && buf.length >= 30) {
    const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
    const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
    return { width, height };
  }
  if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height };
  }
  if (
    chunk === 'VP8 ' &&
    buf.length >= 30 &&
    buf[23] === 0x9d &&
    buf[24] === 0x01 &&
    buf[25] === 0x2a
  ) {
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return { width, height };
  }
  return undefined;
}

function jpegDimensions(buf: Buffer): { width: number; height: number } | undefined {
  let offset = 2;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) return undefined;
    while (offset < buf.length && buf[offset] === 0xff) offset++;
    if (offset >= buf.length) return undefined;
    const marker = buf[offset]!;
    offset++;
    // Standalone markers without a length field.
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7))
      continue;
    // Start of scan: image data follows, no more frame headers.
    if (marker === 0xda) return undefined;
    if (offset + 2 > buf.length) return undefined;
    const length = buf.readUInt16BE(offset);
    if (length < 2 || offset + length > buf.length) return undefined;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && offset + 7 <= buf.length) {
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      return { width, height };
    }
    offset += length;
  }
  return undefined;
}

export class AttachmentStore {
  private readonly ledger: Ledger;
  private readonly dir: string;

  constructor(ledger: Ledger, dir: string) {
    this.ledger = ledger;
    this.dir = dir;
  }

  /** Validate, write to disk, and record a newly uploaded image or allowed general file attachment. */
  save(
    bytes: Buffer,
    declaredContentType?: string,
    now = Date.now(),
    rawFilename?: string,
  ): ChatAttachment {
    if (bytes.length === 0) throw new UserError(t('assistant.badAttachment'));
    if (bytes.length > ATTACHMENT_MAX_BYTES) throw new UserError(t('assistant.attachmentTooBig'));
    const declaredMime = declaredContentType?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    const filename = sanitizeFilename(rawFilename);
    const blockedExt = normalizedExt(filename);
    if (blockedExt && BLOCKED_EXTENSIONS.has(blockedExt)) {
      throw new UserError(t('assistant.badAttachment'));
    }

    let attachmentMeta: Omit<ChatAttachment, 'id' | 'bytes'>;
    const imageInfo = inspectImage(bytes);
    if (
      imageInfo &&
      (!declaredMime ||
        isAllowedImageMime(declaredMime) ||
        declaredMime === 'application/octet-stream')
    ) {
      attachmentMeta = {
        mimeType: imageInfo.mimeType,
        kind: 'image',
        ...(filename ? { filename } : {}),
        ...(imageInfo.width === undefined ? {} : { width: imageInfo.width }),
        ...(imageInfo.height === undefined ? {} : { height: imageInfo.height }),
      };
    } else {
      const fileInfo = inspectFileAttachment(bytes, declaredMime, filename);
      if (!fileInfo) throw new UserError(t('assistant.badAttachment'));
      attachmentMeta = {
        mimeType: fileInfo.mimeType,
        kind: 'file',
        ...(fileInfo.filename ? { filename: fileInfo.filename } : {}),
      };
    }

    const id = randomUUID();
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const target = this.filePath(id);
    const partial = `${target}.tmp`;
    writeFileSync(partial, bytes, { mode: 0o600 });
    renameSync(partial, target);
    try {
      return this.ledger.chat.addAttachment(
        {
          id,
          bytes: bytes.length,
          ...attachmentMeta,
        },
        now,
      );
    } catch (err) {
      rmSync(target, { force: true });
      throw err;
    }
  }

  /** Whether an attachment's file still exists on disk. */
  hasFile(id: string): boolean {
    return UUID_RE.test(id) && existsSync(this.filePath(id));
  }

  /** Read an attachment's metadata and bytes, or undefined if missing. */
  readFile(id: string): { meta: ChatAttachment; bytes: Buffer } | undefined {
    if (!UUID_RE.test(id)) return undefined;
    const found = this.ledger.chat.getAttachment(id);
    if (!found) return undefined;
    const path = this.filePath(id);
    if (!existsSync(path)) return undefined;
    const { messageId: _, ...meta } = found;
    return { meta, bytes: readFileSync(path) };
  }

  /** Remove specific unbound uploads immediately (e.g. when a send fails after upload). */
  removeOrphans(ids: readonly string[]): number {
    const removed = this.ledger.chat.deleteUnboundAttachments(ids);
    for (const id of removed) {
      if (UUID_RE.test(id)) rmSync(this.filePath(id), { force: true });
    }
    return removed.length;
  }

  /** Remove unbound uploads older than `beforeMs` from both SQLite and disk. */
  pruneOrphans(beforeMs: number): number {
    const removed = this.ledger.chat.pruneOrphanAttachments(beforeMs);
    for (const id of removed) {
      if (UUID_RE.test(id)) rmSync(this.filePath(id), { force: true });
    }
    return removed.length;
  }

  private filePath(id: string): string {
    return join(this.dir, id);
  }
}
