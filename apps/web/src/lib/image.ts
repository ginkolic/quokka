// Client-side image preparation for conversation uploads: validates MIME types and downscales
// oversized photos on a canvas so uploads stay fast over remote links (Tailscale / Cloudflare).
import type { ChatAttachment, ImageMimeType } from '@quokka/protocol';

export const ACCEPTED_IMAGE_MIMES: readonly ImageMimeType[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
];

/** Safe non-image file extensions accepted in the conversation composer (never HTML/SVG/executables). */
export const ACCEPTED_FILE_EXTENSIONS: readonly string[] = [
  '.txt',
  '.md',
  '.markdown',
  '.csv',
  '.tsv',
  '.json',
  '.jsonl',
  '.yaml',
  '.yml',
  '.xml',
  '.log',
  '.sql',
  '.py',
  '.js',
  '.ts',
  '.tsx',
  '.jsx',
  '.diff',
  '.patch',
  '.pdf',
];

export const ACCEPTED_FILE_ACCEPT = ACCEPTED_FILE_EXTENSIONS.join(',');
export const ACCEPTED_CHAT_ATTACHMENTS = [
  ...ACCEPTED_IMAGE_MIMES,
  ...ACCEPTED_FILE_EXTENSIONS,
].join(',');

export const MAX_ATTACHMENTS = 4;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;

export function isImageChatAttachment(att: Pick<ChatAttachment, 'kind' | 'mimeType'>): boolean {
  if (att.kind === 'file') return false;
  if (att.kind === 'image') return true;
  return normalizeImageMime(att.mimeType) !== undefined;
}

export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function prepareAttachmentForUpload(
  file: File,
): Promise<{ blob: Blob; mimeType: string; filename: string; kind: 'image' | 'file' }> {
  if (normalizeImageMime(file.type)) {
    const img = await prepareImageForUpload(file);
    return {
      blob: img.blob,
      mimeType: img.mimeType,
      filename: file.name || 'image.png',
      kind: 'image',
    };
  }
  const lower = file.name.toLowerCase();
  const isPdf = file.type === 'application/pdf' || lower.endsWith('.pdf');
  const maxBytes = isPdf ? MAX_IMAGE_BYTES : MAX_TEXT_FILE_BYTES;
  if (file.size === 0) throw new Error('unsupported');
  if (file.size > maxBytes) throw new Error('too_big');
  return {
    blob: file,
    mimeType: file.type || (isPdf ? 'application/pdf' : 'text/plain'),
    filename: file.name || (isPdf ? 'document.pdf' : 'file.txt'),
    kind: 'file',
  };
}
const MAX_DIMENSION = 1568;
const RECOMPRESS_THRESHOLD = 1.5 * 1024 * 1024;
const JPEG_QUALITY = 0.86;

export function normalizeImageMime(type: string): ImageMimeType | undefined {
  const base = type.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (base === 'image/jpg') return 'image/jpeg';
  return (ACCEPTED_IMAGE_MIMES as readonly string[]).includes(base)
    ? (base as ImageMimeType)
    : undefined;
}

function loadBitmap(file: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('unreadable image'));
    };
    img.src = url;
  });
}

function canvasToBlob(canvas: HTMLCanvasElement, mime: ImageMimeType): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mime, mime === 'image/png' ? undefined : JPEG_QUALITY);
  });
}

/**
 * Prepare a picked/pasted/dropped image for upload. GIFs are kept as-is to preserve animation;
 * large static images are scaled down to fit within MAX_DIMENSION on the longest side.
 */
export async function prepareImageForUpload(
  file: File,
): Promise<{ blob: Blob; mimeType: ImageMimeType }> {
  const mime = normalizeImageMime(file.type);
  if (!mime) throw new Error('unsupported');
  if (mime === 'image/gif') {
    if (file.size > MAX_IMAGE_BYTES) throw new Error('too_big');
    return { blob: file, mimeType: mime };
  }
  let img: HTMLImageElement;
  try {
    img = await loadBitmap(file);
  } catch {
    if (file.size > MAX_IMAGE_BYTES) throw new Error('too_big');
    return { blob: file, mimeType: mime };
  }
  const { naturalWidth: w, naturalHeight: h } = img;
  const needsScale = w > MAX_DIMENSION || h > MAX_DIMENSION;
  const needsCompress = file.size > RECOMPRESS_THRESHOLD;
  if (!needsScale && !needsCompress) return { blob: file, mimeType: mime };

  const scale = needsScale ? MAX_DIMENSION / Math.max(w, h) : 1;
  const targetW = Math.max(1, Math.round(w * scale));
  const targetH = Math.max(1, Math.round(h * scale));
  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    if (file.size > MAX_IMAGE_BYTES) throw new Error('too_big');
    return { blob: file, mimeType: mime };
  }
  ctx.drawImage(img, 0, 0, targetW, targetH);

  // Preserve PNG for screenshots unless it is still large, in which case fall back to JPEG/WebP.
  const preferred: ImageMimeType = mime === 'image/png' ? 'image/png' : 'image/jpeg';
  let out = await canvasToBlob(canvas, preferred);
  if (preferred === 'image/png' && out && out.size > RECOMPRESS_THRESHOLD) {
    const smaller =
      (await canvasToBlob(canvas, 'image/webp')) ?? (await canvasToBlob(canvas, 'image/jpeg'));
    if (smaller && smaller.size < out.size) {
      out = smaller;
      const outMime = normalizeImageMime(smaller.type) ?? 'image/jpeg';
      if (out.size > MAX_IMAGE_BYTES) throw new Error('too_big');
      return { blob: out, mimeType: outMime };
    }
  }
  if (!out || out.size >= file.size) {
    if (file.size > MAX_IMAGE_BYTES) throw new Error('too_big');
    return { blob: file, mimeType: mime };
  }
  if (out.size > MAX_IMAGE_BYTES) throw new Error('too_big');
  return { blob: out, mimeType: normalizeImageMime(out.type) ?? preferred };
}
