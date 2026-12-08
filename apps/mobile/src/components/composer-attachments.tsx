// Shared mobile composer image attachment hook and UI components (DESIGN 5, 7, 8, 9, 10, 12, 13):
// - Photo library picker + optional camera capture via official Expo packages.
// - Thumbnail preview strip with full-size preview, delete, and per-item retry on upload failure.
// - Compress to ~1600px JPEG on send and upload via existing `/assistant/attachments` endpoint.
// - Offline draft retention: selected images stay in the draft until connected and sent.
import type { QuokkaClient } from '@quokka/client-core';
import type { ChatAttachment } from '@quokka/protocol';
import { t } from '@quokka/strings';
import * as Haptics from 'expo-haptics';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import * as ImagePicker from 'expo-image-picker';
import * as Linking from 'expo-linking';
import {
  ArrowClockwise,
  Camera,
  FileText,
  Image as ImageIcon,
  ImageBroken,
  X,
} from 'phosphor-react-native';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Image, Pressable, StyleSheet, Text, View } from 'react-native';
import {
  appendDraftImages,
  formatAttachmentSize,
  MAX_MOBILE_ATTACHMENTS,
  prepareMobileImageForUpload,
  readLocalImageBytes,
  removeDraftImage,
  uploadDraftImages,
  type DraftImageAttachment,
  type MobileImageManipulateFn,
  type MobileImagePrepareErrorCode,
  type MobileImageSource,
} from '../lib/images.ts';
import { monoStyle, textStyle, useTheme } from '../theme/index.tsx';
import { ImagePreviewModal } from './image-preview-modal.tsx';
import { Alert, BottomSheet, Button, SheetItem, WorkingRing } from './ui.tsx';

export const manipulateNativeImage: MobileImageManipulateFn = async (uri, { resize, quality }) => {
  const ctx = ImageManipulator.manipulate(uri);
  try {
    if (resize) ctx.resize(resize);
    const rendered = await ctx.renderAsync();
    try {
      const saved = await rendered.saveAsync({
        format: SaveFormat.JPEG,
        compress: quality,
      });
      return { uri: saved.uri, width: saved.width, height: saved.height };
    } finally {
      rendered.release?.();
    }
  } finally {
    ctx.release?.();
  }
};

export function formatMobilePrepareError(code: MobileImagePrepareErrorCode): string {
  if (code === 'too_big') return t('assistant.attachmentTooBig');
  if (code === 'unsupported') return t('assistant.badAttachment');
  return t('mobile.image.compressFailed');
}

export function formatMobileUploadError(status: number, message?: string): string {
  if (status === 0) return t('assistant.sendFailed');
  return message ?? t('assistant.imageUploadFailed');
}

export function useMobileImageDraft(options: {
  client: QuokkaClient | undefined;
  offline: boolean;
  disabled?: boolean;
}) {
  const { client, offline, disabled = false } = options;
  const [images, setImages] = useState<DraftImageAttachment[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [previewSrc, setPreviewSrc] = useState<MobileImageSource | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [permissionDenied, setPermissionDenied] = useState<'library' | 'camera' | undefined>();
  const [uploading, setUploading] = useState(false);

  const keyRef = useRef(0);
  const imagesRef = useRef<DraftImageAttachment[]>(images);
  imagesRef.current = images;
  const uploadLockRef = useRef(false);

  // Clear offline-only draft notice automatically when reconnected.
  useEffect(() => {
    if (!offline && error === t('mobile.image.offlineDraftKept')) {
      setError(undefined);
    }
  }, [offline, error]);

  const nextKey = useCallback(() => {
    keyRef.current += 1;
    return keyRef.current;
  }, []);

  const addAssets = useCallback(
    (assets: readonly ImagePicker.ImagePickerAsset[]) => {
      if (assets.length === 0) return;
      setPermissionDenied(undefined);
      const res = appendDraftImages(imagesRef.current, assets, nextKey, MAX_MOBILE_ATTACHMENTS);
      setImages(res.next);
      imagesRef.current = res.next;
      if (res.overLimit) {
        setError(t('assistant.tooManyAttachments', { max: MAX_MOBILE_ATTACHMENTS }));
      } else if (res.unsupportedCount > 0) {
        setError(t('assistant.badAttachment'));
      } else if (offline && res.added.length > 0) {
        setError(t('mobile.image.offlineDraftKept'));
      } else {
        setError(undefined);
      }
    },
    [nextKey, offline],
  );

  const pickFromLibrary = useCallback(async () => {
    setPickerOpen(false);
    const remaining = MAX_MOBILE_ATTACHMENTS - imagesRef.current.length;
    if (remaining <= 0) {
      setError(t('assistant.tooManyAttachments', { max: MAX_MOBILE_ATTACHMENTS }));
      return;
    }
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) {
      setPermissionDenied('library');
      setError(t('mobile.image.libraryDenied'));
      return;
    }
    setPermissionDenied(undefined);
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsMultipleSelection: true,
      selectionLimit: remaining,
      quality: 1,
    });
    if (!result.canceled && result.assets.length > 0) {
      addAssets(result.assets);
    }
  }, [addAssets]);

  const takePhoto = useCallback(async () => {
    setPickerOpen(false);
    const remaining = MAX_MOBILE_ATTACHMENTS - imagesRef.current.length;
    if (remaining <= 0) {
      setError(t('assistant.tooManyAttachments', { max: MAX_MOBILE_ATTACHMENTS }));
      return;
    }
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (!perm.granted) {
      setPermissionDenied('camera');
      setError(t('mobile.image.cameraDenied'));
      return;
    }
    setPermissionDenied(undefined);
    const result = await ImagePicker.launchCameraAsync({
      mediaTypes: ['images'],
      quality: 1,
    });
    if (!result.canceled && result.assets.length > 0) {
      addAssets(result.assets);
    }
  }, [addAssets]);

  const removeImage = useCallback((key: number) => {
    if (uploadLockRef.current) return;
    const next = removeDraftImage(imagesRef.current, key);
    imagesRef.current = next;
    setImages(next);
    if (next.every((item) => item.status !== 'error')) {
      setError(undefined);
    }
  }, []);

  const replaceImages = useCallback((next: DraftImageAttachment[]) => {
    const maxKey = next.reduce((max, item) => Math.max(max, item.key), keyRef.current);
    keyRef.current = maxKey;
    imagesRef.current = next;
    setImages(next);
  }, []);

  const clearImages = useCallback(() => {
    imagesRef.current = [];
    setImages([]);
    setError(undefined);
    setPermissionDenied(undefined);
  }, []);

  const prepareAndUploadAll = useCallback(async (): Promise<{
    ok: boolean;
    offline?: boolean | undefined;
    items: DraftImageAttachment[];
    attachmentIds: string[];
    error?: string | undefined;
  }> => {
    const current = imagesRef.current;
    if (current.length === 0) {
      return { ok: true, items: [], attachmentIds: [] };
    }
    if (offline || !client) {
      const msg = t('mobile.image.offlineDraftKept');
      setError(msg);
      return { ok: false, offline: true, items: current, attachmentIds: [], error: msg };
    }
    if (uploadLockRef.current) {
      return { ok: false, items: current, attachmentIds: [] };
    }
    uploadLockRef.current = true;
    setUploading(true);
    setError(undefined);
    setPermissionDenied(undefined);
    try {
      const result = await uploadDraftImages(current, {
        prepare: (item) =>
          prepareMobileImageForUpload(item, {
            manipulate: manipulateNativeImage,
            readBytes: readLocalImageBytes,
          }),
        upload: (bytes, mimeType, filename) =>
          client.uploadAttachment(bytes, mimeType, { filename }),
        formatPrepareError: formatMobilePrepareError,
        formatUploadError: formatMobileUploadError,
        onItemsChange: (updated) => {
          imagesRef.current = updated;
          setImages(updated);
        },
      });
      imagesRef.current = result.items;
      setImages(result.items);
      if (!result.ok && result.error) setError(result.error);
      return result;
    } finally {
      uploadLockRef.current = false;
      setUploading(false);
    }
  }, [client, offline]);

  const retryImage = useCallback(
    async (key: number) => {
      const target = imagesRef.current.find((item) => item.key === key);
      if (!target || uploadLockRef.current) return;
      if (offline || !client) {
        setError(t('mobile.image.offlineDraftKept'));
        return;
      }
      uploadLockRef.current = true;
      setUploading(true);
      setError(undefined);
      try {
        const result = await uploadDraftImages([target], {
          prepare: (item) =>
            prepareMobileImageForUpload(item, {
              manipulate: manipulateNativeImage,
              readBytes: readLocalImageBytes,
            }),
          upload: (bytes, mimeType, filename) =>
            client.uploadAttachment(bytes, mimeType, { filename }),
          formatPrepareError: formatMobilePrepareError,
          formatUploadError: formatMobileUploadError,
          onItemsChange: ([updated]) => {
            if (!updated) return;
            const next = imagesRef.current.map((item) => (item.key === key ? updated : item));
            imagesRef.current = next;
            setImages(next);
          },
        });
        const updated = result.items[0];
        if (updated) {
          const next = imagesRef.current.map((item) => (item.key === key ? updated : item));
          imagesRef.current = next;
          setImages(next);
        }
        if (!result.ok && result.error) setError(result.error);
      } finally {
        uploadLockRef.current = false;
        setUploading(false);
      }
    },
    [client, offline],
  );

  const openPicker = useCallback(() => {
    if (disabled || uploading) return;
    if (imagesRef.current.length >= MAX_MOBILE_ATTACHMENTS) {
      setError(t('assistant.tooManyAttachments', { max: MAX_MOBILE_ATTACHMENTS }));
      return;
    }
    void Haptics.selectionAsync().catch(() => {});
    setPickerOpen(true);
  }, [disabled, uploading]);

  const openSystemSettings = useCallback(() => {
    void Linking.openSettings().catch(() => {});
  }, []);

  return {
    images,
    uploading,
    pickerOpen,
    setPickerOpen,
    previewSrc,
    setPreviewSrc,
    error,
    setError,
    permissionDenied,
    openPicker,
    pickFromLibrary,
    takePhoto,
    removeImage,
    retryImage,
    replaceImages,
    clearImages,
    prepareAndUploadAll,
    openSystemSettings,
    canAddMore: !disabled && !uploading && images.length < MAX_MOBILE_ATTACHMENTS,
    hasFailedImages: images.some((item) => item.status === 'error'),
    hasUnuploadedImages: images.some((item) => item.status !== 'ready'),
  };
}

/** Thumbnail strip shown inside a mobile composer for selected draft images. */
export function ComposerAttachmentStrip({
  images,
  disabled = false,
  onPreview,
  onRemove,
  onRetry,
}: {
  images: readonly DraftImageAttachment[];
  disabled?: boolean;
  onPreview: (src: MobileImageSource) => void;
  onRemove: (key: number) => void;
  onRetry: (key: number) => void;
}) {
  const theme = useTheme();
  if (images.length === 0) return null;

  return (
    <View style={[styles.pendingRow, { gap: theme.space['2'], padding: theme.space['1'] }]}>
      {images.map((item) => (
        <View
          key={item.key}
          style={[
            styles.inlineRow,
            {
              gap: theme.space['1'],
              padding: theme.space['1'],
              borderRadius: theme.radius.row,
              backgroundColor: theme.color['surface.card'],
              borderWidth: StyleSheet.hairlineWidth,
              borderColor:
                item.status === 'error' ? theme.color['status.failed'] : theme.color.line,
            },
          ]}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              item.status === 'uploading'
                ? t('assistant.imageUploading')
                : t('assistant.imagePreview')
            }
            onPress={() => onPreview({ uri: item.uri })}
            style={{
              width: theme.size.touch,
              height: theme.size.touch,
              borderRadius: theme.radius.mark,
              overflow: 'hidden',
              backgroundColor: theme.color['surface.sunken'],
            }}
          >
            <Image
              source={{ uri: item.uri }}
              accessibilityLabel={t('assistant.imageAlt')}
              style={[styles.thumbImage, { opacity: item.status === 'uploading' ? 0.45 : 1 }]}
              resizeMode="cover"
            />
            {item.status === 'uploading' && (
              <View
                pointerEvents="none"
                style={[
                  StyleSheet.absoluteFill,
                  { alignItems: 'center', justifyContent: 'center' },
                ]}
              >
                <WorkingRing size={16} borderWidth={2} color={theme.color.accent} />
              </View>
            )}
          </Pressable>
          {item.status === 'error' && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('mobile.image.retryLabel')}
              disabled={disabled}
              onPress={() => onRetry(item.key)}
              style={[
                styles.iconBtn,
                {
                  width: theme.size.touch,
                  height: theme.size.touch,
                  opacity: disabled ? 0.4 : 1,
                },
              ]}
            >
              <ArrowClockwise size={16} color={theme.color.accent} />
            </Pressable>
          )}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('assistant.removeImage')}
            disabled={disabled}
            onPress={() => onRemove(item.key)}
            style={[
              styles.iconBtn,
              {
                width: theme.size.touch,
                height: theme.size.touch,
                opacity: disabled ? 0.4 : 1,
              },
            ]}
          >
            <X size={16} color={theme.color['text.muted']} />
          </Pressable>
        </View>
      ))}
    </View>
  );
}

/** Error banner for attachment validation, permissions, upload failure, or offline retention. */
export function ComposerAttachmentFeedback({
  error,
  permissionDenied,
  hasFailedImages,
  disabled = false,
  onOpenSettings,
  onRetryAll,
}: {
  error: string | undefined;
  permissionDenied?: 'library' | 'camera' | undefined;
  hasFailedImages?: boolean;
  disabled?: boolean;
  onOpenSettings?: () => void;
  onRetryAll?: () => void;
}) {
  const theme = useTheme();
  if (!error) return null;

  return (
    <View style={{ gap: theme.space['1'] }}>
      <Alert message={error} />
      {(permissionDenied !== undefined || hasFailedImages) && (
        <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
          {permissionDenied !== undefined && onOpenSettings && (
            <Button variant="ghost" disabled={disabled} onPress={onOpenSettings}>
              {t('mobile.image.openSettings')}
            </Button>
          )}
          {hasFailedImages && onRetryAll && (
            <Button variant="ghost" disabled={disabled} onPress={onRetryAll}>
              {t('mobile.image.retryUpload')}
            </Button>
          )}
        </View>
      )}
    </View>
  );
}

/** Bottom sheet offering photo library selection and optional camera capture + full preview modal. */
export function ComposerAttachmentModals({
  pickerOpen,
  onClosePicker,
  onPickLibrary,
  onTakePhoto,
  previewSrc,
  onClosePreview,
}: {
  pickerOpen: boolean;
  onClosePicker: () => void;
  onPickLibrary: () => void;
  onTakePhoto: () => void;
  previewSrc: MobileImageSource | undefined;
  onClosePreview: () => void;
}) {
  return (
    <>
      <BottomSheet open={pickerOpen} onClose={onClosePicker} title={t('assistant.addImage')}>
        <SheetItem icon={ImageIcon} label={t('mobile.image.library')} onPress={onPickLibrary} />
        <SheetItem icon={Camera} label={t('mobile.image.camera')} onPress={onTakePhoto} />
      </BottomSheet>
      <ImagePreviewModal source={previewSrc} onClose={onClosePreview} />
    </>
  );
}

/** Shared file attachment pills for Conversation and Task messages (DESIGN 4, 8, 10). */
export function MobileFileAttachmentPills({
  files,
  align = 'end',
}: {
  files: readonly ChatAttachment[];
  align?: 'start' | 'end';
}) {
  const theme = useTheme();
  if (files.length === 0) return null;
  return (
    <View
      style={[
        styles.galleryWrap,
        {
          gap: theme.space['2'],
          maxWidth: align === 'start' ? '100%' : '85%',
          justifyContent: align === 'start' ? 'flex-start' : 'flex-end',
        },
      ]}
    >
      {files.map((file) => (
        <View
          key={file.id}
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            minHeight: theme.size.touch,
            gap: theme.space['2'],
            paddingHorizontal: theme.space['3'],
            borderRadius: theme.radius.row,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: theme.color.line,
            backgroundColor: theme.color['surface.card'],
          }}
        >
          <FileText size={16} color={theme.color['text.secondary']} />
          <Text
            numberOfLines={1}
            ellipsizeMode="middle"
            style={[
              monoStyle(theme, 'caption'),
              { color: theme.color['text.primary'], maxWidth: 180 },
            ]}
          >
            {file.filename ?? file.id}
          </Text>
          <Text
            style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
          >
            {formatAttachmentSize(file.bytes)}
          </Text>
        </View>
      ))}
    </View>
  );
}

function MobileAttachmentImageTile({
  source,
  single,
  onPreview,
}: {
  source: MobileImageSource;
  single: boolean;
  onPreview: (src: MobileImageSource) => void;
}) {
  const theme = useTheme();
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <View
        style={[
          styles.inlineRow,
          {
            minHeight: theme.size.touch,
            gap: theme.space['2'],
            paddingHorizontal: theme.space['3'],
            borderRadius: theme.radius.card,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: theme.color.line,
            backgroundColor: theme.color['surface.sunken'],
          },
        ]}
      >
        <ImageBroken size={16} color={theme.color['text.muted']} />
        <Text
          style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
        >
          {t('assistant.imageLoadFailed')}
        </Text>
      </View>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t('assistant.imagePreview')}
      onPress={() => onPreview(source)}
      style={{
        overflow: 'hidden',
        borderRadius: theme.radius.card,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.color.line,
        backgroundColor: theme.color['surface.sunken'],
      }}
    >
      <Image
        source={source}
        accessibilityLabel={t('assistant.imageAlt')}
        onError={() => setFailed(true)}
        style={single ? styles.singleImage : styles.gridImage}
        resizeMode={single ? 'contain' : 'cover'}
      />
    </Pressable>
  );
}

/** Shared image attachment gallery for Conversation and Task messages (DESIGN 4, 8, 10). */
export function MobileAttachmentGallery({
  sources,
  onPreview,
  align = 'end',
}: {
  sources: MobileImageSource[];
  onPreview: (src: MobileImageSource) => void;
  align?: 'start' | 'end';
}) {
  const theme = useTheme();
  if (sources.length === 0) return null;
  const single = sources.length === 1;
  return (
    <View
      style={[
        styles.galleryWrap,
        {
          gap: theme.space['2'],
          maxWidth: align === 'start' ? '100%' : '85%',
          justifyContent: align === 'start' ? 'flex-start' : 'flex-end',
        },
      ]}
    >
      {sources.map((src, i) => (
        <MobileAttachmentImageTile
          key={`${src.uri}-${i}`}
          source={src}
          single={single}
          onPreview={onPreview}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  pendingRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  galleryWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  singleImage: {
    width: 240,
    height: 180,
  },
  gridImage: {
    width: 108,
    height: 108,
  },
  thumbImage: {
    width: '100%',
    height: '100%',
  },
  iconBtn: {
    alignItems: 'center',
    justifyContent: 'center',
  },
});
