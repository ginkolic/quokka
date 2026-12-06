import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  appendDraftImages,
  computeResizeDimensions,
  isSupportedMobileImage,
  MAX_MOBILE_ATTACHMENTS,
  MOBILE_IMAGE_MAX_LONG_EDGE,
  MobileImagePrepareError,
  normalizedUploadFilename,
  normalizeMobileImageMime,
  prepareMobileImageForUpload,
  remoteAttachmentSource,
  removeDraftImage,
  uploadDraftImages,
  type DraftImageAttachment,
} from '../src/lib/images.ts';

describe('mobile image attachment helpers', () => {
  test('normalizeMobileImageMime normalizes MIME strings and falls back to file extension', () => {
    assert.equal(normalizeMobileImageMime('image/png'), 'image/png');
    assert.equal(normalizeMobileImageMime('image/jpg'), 'image/jpeg');
    assert.equal(normalizeMobileImageMime('image/webp; charset=utf-8'), 'image/webp');
    assert.equal(normalizeMobileImageMime('image/svg+xml'), undefined);
    assert.equal(normalizeMobileImageMime(undefined, 'file:///tmp/photo.JPG?v=1'), 'image/jpeg');
    assert.equal(normalizeMobileImageMime(null, 'file:///tmp/anim.gif'), 'image/gif');
    assert.equal(normalizeMobileImageMime(undefined, 'file:///tmp/doc.pdf'), undefined);
  });

  test('isSupportedMobileImage accepts standard and transcodable mobile photo formats and rejects SVG/PDF', () => {
    assert.equal(isSupportedMobileImage('image/heic', 'file:///IMG_001.HEIC'), true);
    assert.equal(isSupportedMobileImage(undefined, 'file:///IMG_002.heif'), true);
    assert.equal(isSupportedMobileImage('image/png'), true);
    assert.equal(isSupportedMobileImage('image/svg+xml', 'file:///vector.svg'), false);
    assert.equal(isSupportedMobileImage('application/pdf', 'file:///spec.pdf'), false);
    assert.equal(isSupportedMobileImage('video/mp4', 'file:///clip.mp4'), false);
  });

  test('computeResizeDimensions fits long edge to 1600px while preserving aspect ratio', () => {
    assert.deepEqual(computeResizeDimensions(4032, 3024), { width: MOBILE_IMAGE_MAX_LONG_EDGE });
    assert.deepEqual(computeResizeDimensions(3024, 4032), { height: MOBILE_IMAGE_MAX_LONG_EDGE });
    assert.deepEqual(computeResizeDimensions(2000, 2000), { width: MOBILE_IMAGE_MAX_LONG_EDGE });
    assert.equal(computeResizeDimensions(1600, 1200), undefined);
    assert.equal(computeResizeDimensions(800, 600), undefined);
    assert.equal(computeResizeDimensions(undefined, undefined), undefined);
  });

  test('appendDraftImages and removeDraftImage enforce attachment limits and keep existing drafts', () => {
    let seq = 0;
    const nextKey = () => ++seq;

    const first = appendDraftImages(
      [],
      [
        { uri: 'file:///a.heic', mimeType: 'image/heic', width: 4000, height: 3000 },
        { uri: 'file:///bad.svg', mimeType: 'image/svg+xml' },
        { uri: 'file:///b.png', mimeType: 'image/png', width: 800, height: 600 },
      ],
      nextKey,
    );
    assert.equal(first.next.length, 2);
    assert.equal(first.unsupportedCount, 1);
    assert.equal(first.overLimit, false);
    assert.deepEqual(
      first.next.map((item) => item.status),
      ['draft', 'draft'],
    );

    const overflow = appendDraftImages(
      first.next,
      [
        { uri: 'file:///c.jpg', mimeType: 'image/jpeg' },
        { uri: 'file:///d.jpg', mimeType: 'image/jpeg' },
        { uri: 'file:///e.jpg', mimeType: 'image/jpeg' },
      ],
      nextKey,
      MAX_MOBILE_ATTACHMENTS,
    );
    assert.equal(overflow.next.length, MAX_MOBILE_ATTACHMENTS);
    assert.equal(overflow.overLimit, true);

    const removed = removeDraftImage(overflow.next, overflow.next[1]!.key);
    assert.equal(removed.length, MAX_MOBILE_ATTACHMENTS - 1);
    assert.ok(!removed.some((item) => item.uri === 'file:///b.png'));
  });

  test('prepareMobileImageForUpload resizes oversized photos to 1600px JPEG and falls back if still too large', async () => {
    const calls: { uri: string; resize?: { width?: number; height?: number }; quality: number }[] =
      [];
    const prepared = await prepareMobileImageForUpload(
      {
        uri: 'file:///camera.HEIC',
        width: 4032,
        height: 3024,
        mimeType: 'image/heic',
        fileName: 'IMG_1024.HEIC',
      },
      {
        manipulate: async (uri, opts) => {
          calls.push({
            uri,
            ...(opts.resize ? { resize: opts.resize } : {}),
            quality: opts.quality,
          });
          return { uri: 'file:///cache/out.jpg', width: 1600, height: 1200 };
        },
        readBytes: async () => new Uint8Array(1024),
      },
    );

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.resize, { width: 1600 });
    assert.equal(prepared.mimeType, 'image/jpeg');
    assert.equal(prepared.filename, 'IMG_1024.jpg');
    assert.equal(prepared.bytes.byteLength, 1024);

    // Fallback pass triggers when first JPEG exceeds maxBytes.
    let pass = 0;
    const compressed = await prepareMobileImageForUpload(
      { uri: 'file:///huge.png', width: 3200, height: 2400, mimeType: 'image/png' },
      {
        maxBytes: 500,
        manipulate: async (_uri, opts) => {
          pass++;
          return {
            uri: `file:///cache/pass-${pass}.jpg`,
            width: opts.resize?.width ?? 1600,
            height: 900,
          };
        },
        readBytes: async (uri) => new Uint8Array(uri.includes('pass-1') ? 800 : 300),
      },
    );
    assert.equal(pass, 2);
    assert.equal(compressed.bytes.byteLength, 300);

    // Still too big after fallback throws typed 'too_big'.
    await assert.rejects(
      () =>
        prepareMobileImageForUpload(
          { uri: 'file:///still-huge.png', width: 3200, height: 2400, mimeType: 'image/png' },
          {
            maxBytes: 500,
            manipulate: async () => ({ uri: 'file:///cache/huge.jpg', width: 1280, height: 960 }),
            readBytes: async () => new Uint8Array(600),
          },
        ),
      (err: unknown) => err instanceof MobileImagePrepareError && err.code === 'too_big',
    );
  });

  test('prepareMobileImageForUpload preserves valid GIFs and rejects oversized or empty images', async () => {
    const gif = await prepareMobileImageForUpload(
      { uri: 'file:///anim.gif', mimeType: 'image/gif', fileName: 'demo.gif' },
      {
        manipulate: async () => {
          throw new Error('GIF should not be transcoded');
        },
        readBytes: async () => new Uint8Array(256),
      },
    );
    assert.equal(gif.mimeType, 'image/gif');
    assert.equal(gif.filename, 'demo.gif');
    assert.equal(normalizedUploadFilename(undefined, 'image/jpeg'), 'photo.jpg');

    await assert.rejects(
      () =>
        prepareMobileImageForUpload(
          { uri: 'file:///empty.jpg', mimeType: 'image/jpeg' },
          {
            manipulate: async () => ({ uri: 'file:///empty-out.jpg' }),
            readBytes: async () => new Uint8Array(0),
          },
        ),
      (err: unknown) => err instanceof MobileImagePrepareError && err.code === 'unsupported',
    );
  });

  test('uploadDraftImages uploads pending items, retains failed items for retry, and skips already-ready items', async () => {
    const drafts: DraftImageAttachment[] = [
      { key: 1, uri: 'file:///1.jpg', mimeType: 'image/jpeg', status: 'draft' },
      { key: 2, uri: 'file:///2.jpg', mimeType: 'image/jpeg', status: 'draft' },
    ];
    const uploadedUris: string[] = [];
    let attempt = 0;

    const firstRun = await uploadDraftImages(drafts, {
      prepare: async (item) => ({
        bytes: new Uint8Array(128),
        mimeType: 'image/jpeg',
        filename: `img-${item.key}.jpg`,
        uri: item.uri,
      }),
      upload: async (_bytes, mimeType, filename) => {
        attempt++;
        uploadedUris.push(filename);
        if (attempt === 2) return { ok: false, status: 500, message: 'server error' };
        return {
          ok: true,
          value: { id: `att-${attempt}`, mimeType, bytes: 128, kind: 'image', filename },
        };
      },
      formatPrepareError: (code) => `prep:${code}`,
      formatUploadError: (_status, msg) => msg ?? 'upload failed',
    });

    assert.equal(firstRun.ok, false);
    assert.equal(firstRun.error, 'server error');
    assert.equal(firstRun.items[0]?.status, 'ready');
    assert.equal(firstRun.items[0]?.attachment?.id, 'att-1');
    assert.equal(firstRun.items[1]?.status, 'error');
    assert.equal(firstRun.items[1]?.error, 'server error');

    // Retry reuses ready item #1 without re-uploading it, and uploads only failed item #2.
    const retryRun = await uploadDraftImages(firstRun.items, {
      prepare: async (item) => ({
        bytes: new Uint8Array(128),
        mimeType: 'image/jpeg',
        filename: `img-${item.key}.jpg`,
        uri: item.uri,
      }),
      upload: async (_bytes, mimeType, filename) => {
        attempt++;
        uploadedUris.push(filename);
        return {
          ok: true,
          value: { id: 'att-2', mimeType, bytes: 128, kind: 'image', filename },
        };
      },
      formatPrepareError: (code) => `prep:${code}`,
      formatUploadError: (_status, msg) => msg ?? 'upload failed',
    });

    assert.equal(retryRun.ok, true);
    assert.deepEqual(retryRun.attachmentIds, ['att-1', 'att-2']);
    assert.deepEqual(uploadedUris, ['img-1.jpg', 'img-2.jpg', 'img-2.jpg']);
  });

  test('remoteAttachmentSource attaches Bearer token header when paired', () => {
    assert.deepEqual(
      remoteAttachmentSource('https://quokka.example/api/assistant/attachments/a1', 'tok'),
      {
        uri: 'https://quokka.example/api/assistant/attachments/a1',
        headers: { Authorization: 'Bearer tok' },
      },
    );
    assert.deepEqual(
      remoteAttachmentSource('https://quokka.example/api/assistant/attachments/a1', undefined),
      {
        uri: 'https://quokka.example/api/assistant/attachments/a1',
      },
    );
  });
});
