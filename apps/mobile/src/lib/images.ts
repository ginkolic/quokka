// Mobile image attachment helpers: MIME detection, 1600px JPEG preparation, draft queue
// transitions, upload orchestration, and authenticated daemon image sources.
// Kept free of native Expo imports so Node unit tests exercise every rule directly.
import type { ChatAttachment, ImageMimeType } from '@quokka/protocol';

export const MAX_MOBILE_ATTACHMENTS = 4;
export const MAX_MOBILE_IMAGE_BYTES = 10 * 1024 * 1024;
/** Target maximum length of the longest side (px) when compressing mobile images for upload. */
export const MOBILE_IMAGE_MAX_LONG_EDGE = 1600;
/** Default JPEG compression quality for mobile image uploads. */
export const MOBILE_IMAGE_JPEG_QUALITY = 0.82;
/** Secondary fallback resize target if a 1600px JPEG somehow still exceeds MAX_MOBILE_IMAGE_BYTES. */
export const MOBILE_IMAGE_FALLBACK_LONG_EDGE = 1280;
export const MOBILE_IMAGE_FALLBACK_QUALITY = 0.65;

const EXT_MIME: Record<string, ImageMimeType> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

/** Additional image formats that native mobile pickers emit and expo-image-manipulator transcodes to JPEG. */
const TRANSCODABLE_MIMES = new Set([
  'image/heic',
  'image/heif',
  'image/heic-sequence',
  'image/heif-sequence',
  'image/bmp',
  'image/tiff',
]);
const TRANSCODABLE_EXTS = new Set(['heic', 'heif', 'bmp', 'tif', 'tiff']);

export type DraftImageStatus = 'draft' | 'uploading' | 'ready' | 'error';

export interface MobilePickedImage {
  uri: string;
  width?: number | null | undefined;
  height?: number | null | undefined;
  mimeType?: string | null | undefined;
  fileSize?: number | null | undefined;
  fileName?: string | null | undefined;
}

export interface DraftImageAttachment {
  key: number;
  uri: string;
  width?: number | undefined;
  height?: number | undefined;
  mimeType?: string | null | undefined;
  fileSize?: number | undefined;
  fileName?: string | null | undefined;
  status: DraftImageStatus;
  attachment?: ChatAttachment | undefined;
  error?: string | undefined;
}

export interface MobileImageResizeTarget {
  width?: number;
  height?: number;
}

export type MobileImagePrepareErrorCode = 'unsupported' | 'too_big' | 'compress_failed';

export class MobileImagePrepareError extends Error {
  readonly code: MobileImagePrepareErrorCode;
  constructor(code: MobileImagePrepareErrorCode) {
    super(code);
    this.name = 'MobileImagePrepareError';
    this.code = code;
  }
}

export interface PreparedMobileImage {
  bytes: Uint8Array;
  mimeType: ImageMimeType;
  filename: string;
  uri: string;
  width?: number | undefined;
  height?: number | undefined;
}

export type MobileImageManipulateFn = (
  uri: string,
  options: { resize?: MobileImageResizeTarget | undefined; quality: number },
) => Promise<{ uri: string; width?: number | undefined; height?: number | undefined }>;

export function normalizeMobileImageMime(
  mimeType?: string | null,
  uri?: string,
): ImageMimeType | undefined {
  const base = mimeType?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (base === 'image/jpg') return 'image/jpeg';
  if (
    base === 'image/png' ||
    base === 'image/jpeg' ||
    base === 'image/webp' ||
    base === 'image/gif'
  ) {
    return base;
  }
  if (uri) {
    const ext = uri.split('?', 1)[0]?.split('.').pop()?.toLowerCase() ?? '';
    return EXT_MIME[ext];
  }
  return undefined;
}

/** True when a picked mobile image can be uploaded directly or transcoded to JPEG. */
export function isSupportedMobileImage(mimeType?: string | null, uri?: string): boolean {
  if (normalizeMobileImageMime(mimeType, uri) !== undefined) return true;
  const base = mimeType?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (TRANSCODABLE_MIMES.has(base)) return true;
  if (base === 'image/svg+xml') return false;
  if (uri) {
    const ext = uri.split('?', 1)[0]?.split('.').pop()?.toLowerCase() ?? '';
    if (TRANSCODABLE_EXTS.has(ext)) return true;
  }
  return false;
}

/**
 * Compute single-axis resize dimensions so the image's longest edge fits within `maxLongEdge`
 * while preserving aspect ratio. Returns undefined when already within bounds or dimensions unknown.
 */
export function computeResizeDimensions(
  width?: number | null,
  height?: number | null,
  maxLongEdge = MOBILE_IMAGE_MAX_LONG_EDGE,
): MobileImageResizeTarget | undefined {
  if (
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return undefined;
  }
  if (width <= maxLongEdge && height <= maxLongEdge) return undefined;
  return width >= height ? { width: maxLongEdge } : { height: maxLongEdge };
}

/** Derive a clean filename ending with `.jpg` (or `.gif` for preserved GIFs). */
export function normalizedUploadFilename(
  rawName: string | null | undefined,
  mimeType: ImageMimeType,
): string {
  const ext = mimeType === 'image/gif' ? '.gif' : '.jpg';
  const cleaned = (rawName ?? '').trim().split(/[\\/]/).pop() ?? '';
  if (!cleaned) return `photo${ext}`;
  const stem = cleaned.replace(/\.[^.]+$/, '').trim() || 'photo';
  return `${stem}${ext}`;
}

export interface AppendDraftResult {
  next: DraftImageAttachment[];
  added: DraftImageAttachment[];
  overLimit: boolean;
  unsupportedCount: number;
}

/** Pure state transition for appending picked images into the draft list with max-count clamping. */
export function appendDraftImages(
  existing: readonly DraftImageAttachment[],
  picked: readonly MobilePickedImage[],
  nextKey: () => number,
  maxCount = MAX_MOBILE_ATTACHMENTS,
): AppendDraftResult {
  const slots = Math.max(0, maxCount - existing.length);
  if (slots === 0) {
    return {
      next: [...existing],
      added: [],
      overLimit: picked.length > 0,
      unsupportedCount: 0,
    };
  }

  let unsupportedCount = 0;
  const valid: MobilePickedImage[] = [];
  for (const item of picked) {
    if (!item.uri || !isSupportedMobileImage(item.mimeType, item.uri)) {
      unsupportedCount++;
      continue;
    }
    valid.push(item);
  }

  const overLimit = valid.length > slots;
  const accepted = valid.slice(0, slots);
  const added: DraftImageAttachment[] = accepted.map((asset) => ({
    key: nextKey(),
    uri: asset.uri,
    ...(typeof asset.width === 'number' && asset.width > 0 ? { width: asset.width } : {}),
    ...(typeof asset.height === 'number' && asset.height > 0 ? { height: asset.height } : {}),
    ...(asset.mimeType !== undefined ? { mimeType: asset.mimeType } : {}),
    ...(typeof asset.fileSize === 'number' && asset.fileSize > 0
      ? { fileSize: asset.fileSize }
      : {}),
    ...(asset.fileName !== undefined ? { fileName: asset.fileName } : {}),
    status: 'draft',
  }));

  return {
    next: [...existing, ...added],
    added,
    overLimit,
    unsupportedCount,
  };
}

/** Remove one draft image by key without mutating the input array. */
export function removeDraftImage(
  existing: readonly DraftImageAttachment[],
  key: number,
): DraftImageAttachment[] {
  return existing.filter((item) => item.key !== key);
}

/**
 * Compress and validate a picked mobile image before uploading via the existing `/assistant/attachments`
 * endpoint. Animated GIFs stay GIF within the size limit; all other images (including HEIC/PNG/large
 * camera photos) are resized to fit a ~1600px long edge and encoded as JPEG.
 */
export async function prepareMobileImageForUpload(
  asset: Pick<
    DraftImageAttachment,
    'uri' | 'width' | 'height' | 'mimeType' | 'fileName' | 'fileSize'
  >,
  deps: {
    manipulate: MobileImageManipulateFn;
    readBytes: (uri: string) => Promise<Uint8Array>;
    maxLongEdge?: number;
    quality?: number;
    maxBytes?: number;
  },
): Promise<PreparedMobileImage> {
  if (!isSupportedMobileImage(asset.mimeType, asset.uri)) {
    throw new MobileImagePrepareError('unsupported');
  }

  const maxBytes = deps.maxBytes ?? MAX_MOBILE_IMAGE_BYTES;
  const normalized = normalizeMobileImageMime(asset.mimeType, asset.uri);

  if (normalized === 'image/gif') {
    const bytes = await deps.readBytes(asset.uri);
    if (bytes.byteLength === 0) throw new MobileImagePrepareError('unsupported');
    if (bytes.byteLength > maxBytes) throw new MobileImagePrepareError('too_big');
    return {
      bytes,
      mimeType: 'image/gif',
      filename: normalizedUploadFilename(asset.fileName, 'image/gif'),
      uri: asset.uri,
      ...(asset.width !== undefined ? { width: asset.width } : {}),
      ...(asset.height !== undefined ? { height: asset.height } : {}),
    };
  }

  const maxLongEdge = deps.maxLongEdge ?? MOBILE_IMAGE_MAX_LONG_EDGE;
  const quality = deps.quality ?? MOBILE_IMAGE_JPEG_QUALITY;
  const resize = computeResizeDimensions(asset.width, asset.height, maxLongEdge);

  let rendered: { uri: string; width?: number | undefined; height?: number | undefined };
  try {
    rendered = await deps.manipulate(asset.uri, { resize, quality });
  } catch {
    throw new MobileImagePrepareError('compress_failed');
  }

  let bytes = await deps.readBytes(rendered.uri);
  if (bytes.byteLength === 0) throw new MobileImagePrepareError('unsupported');

  // If the first JPEG pass still exceeds the daemon byte limit, try one tighter pass before failing.
  if (bytes.byteLength > maxBytes) {
    const fallbackResize = computeResizeDimensions(
      rendered.width ?? asset.width,
      rendered.height ?? asset.height,
      Math.min(maxLongEdge, MOBILE_IMAGE_FALLBACK_LONG_EDGE),
    );
    try {
      rendered = await deps.manipulate(rendered.uri, {
        resize: fallbackResize,
        quality: Math.min(quality, MOBILE_IMAGE_FALLBACK_QUALITY),
      });
      bytes = await deps.readBytes(rendered.uri);
    } catch {
      throw new MobileImagePrepareError('too_big');
    }
    if (bytes.byteLength === 0) throw new MobileImagePrepareError('unsupported');
    if (bytes.byteLength > maxBytes) throw new MobileImagePrepareError('too_big');
  }

  return {
    bytes,
    mimeType: 'image/jpeg',
    filename: normalizedUploadFilename(asset.fileName, 'image/jpeg'),
    uri: rendered.uri,
    ...(rendered.width !== undefined ? { width: rendered.width } : {}),
    ...(rendered.height !== undefined ? { height: rendered.height } : {}),
  };
}

export interface UploadDraftImagesResult {
  ok: boolean;
  items: DraftImageAttachment[];
  attachmentIds: string[];
  error?: string | undefined;
}

/**
 * Prepare and upload every un-uploaded draft image in order. Already-uploaded (`ready`) items are
 * reused without re-uploading so retries stay fast and idempotent. Failed items remain in `items`
 * with `status: 'error'` so nothing is lost.
 */
export async function uploadDraftImages(
  initialItems: readonly DraftImageAttachment[],
  deps: {
    prepare: (item: DraftImageAttachment) => Promise<PreparedMobileImage>;
    upload: (
      bytes: Uint8Array,
      mimeType: ImageMimeType,
      filename: string,
    ) => Promise<
      { ok: true; value: ChatAttachment } | { ok: false; status: number; message?: string }
    >;
    formatPrepareError: (code: MobileImagePrepareErrorCode) => string;
    formatUploadError: (status: number, message?: string) => string;
    onItemsChange?: (items: DraftImageAttachment[]) => void;
  },
): Promise<UploadDraftImagesResult> {
  let items: DraftImageAttachment[] = initialItems.map((item) => ({ ...item }));
  let firstError: string | undefined;

  const updateItem = (
    key: number,
    patch: Partial<Pick<DraftImageAttachment, 'status' | 'attachment' | 'error'>>,
  ) => {
    items = items.map((item) => (item.key === key ? { ...item, ...patch } : item));
    deps.onItemsChange?.(items);
  };

  for (const current of items) {
    if (current.status === 'ready' && current.attachment) continue;
    updateItem(current.key, { status: 'uploading', error: undefined });
    let prepared: PreparedMobileImage;
    try {
      prepared = await deps.prepare(current);
    } catch (err) {
      const code: MobileImagePrepareErrorCode =
        err instanceof MobileImagePrepareError ? err.code : 'compress_failed';
      const msg = deps.formatPrepareError(code);
      firstError ??= msg;
      updateItem(current.key, { status: 'error', error: msg });
      continue;
    }

    const uploaded = await deps.upload(prepared.bytes, prepared.mimeType, prepared.filename);
    if (!uploaded.ok) {
      const msg = deps.formatUploadError(uploaded.status, uploaded.message);
      firstError ??= msg;
      updateItem(current.key, { status: 'error', error: msg });
      continue;
    }

    updateItem(current.key, { status: 'ready', attachment: uploaded.value, error: undefined });
  }

  const allReady = items.every((item) => item.status === 'ready' && item.attachment !== undefined);
  return {
    ok: allReady && firstError === undefined,
    items,
    attachmentIds: items
      .filter(
        (item): item is DraftImageAttachment & { attachment: ChatAttachment } =>
          item.status === 'ready' && item.attachment !== undefined,
      )
      .map((item) => item.attachment.id),
    ...(firstError ? { error: firstError } : {}),
  };
}

export async function readLocalImageBytes(uri: string): Promise<Uint8Array> {
  const response = await fetch(uri);
  const buffer = await response.arrayBuffer();
  return new Uint8Array(buffer);
}

export interface MobileImageSource {
  uri: string;
  headers?: Record<string, string>;
}

/** Build an authenticated RN Image source for an uploaded daemon attachment. */
export function remoteAttachmentSource(uri: string, token: string | undefined): MobileImageSource {
  return token ? { uri, headers: { Authorization: `Bearer ${token}` } } : { uri };
}

export function isImageAttachmentMeta(att: Pick<ChatAttachment, 'kind' | 'mimeType'>): boolean {
  if (att.kind === 'file') return false;
  if (att.kind === 'image') return true;
  return att.mimeType.startsWith('image/');
}

export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
