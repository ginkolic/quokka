// Shared mobile assistant composer across Home (Today/Tasks) and Conversation (DESIGN 1.4, 2, 8, 10, 14).
// Supports multiline auto-grow up to 6 lines, unified + sheet (photo attachment, @ project/repo refs,
// / skill refs), inline @ and / typing suggestions, offline draft retention, and unified Send/Stop.
import {
  detectComposerTrigger,
  filterProjectCandidates,
  filterSkillCandidates,
  hasChatRefs,
  MAX_COMPOSER_SKILLS,
  resolveComposerAction,
  stripComposerTrigger,
  type ComposerTriggerMatch,
  type NeedsYouState,
  type ProjectRefCandidate,
  type QuokkaClient,
} from '@quokka/client-core';
import type { ChatAbout, ChatAttachment, ChatRefs, SkillSummary, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import * as Haptics from 'expo-haptics';
import {
  ArrowBendUpLeft,
  ArrowBendUpRight,
  ArrowUp,
  BookOpenText,
  Check,
  Folder,
  GitBranch,
  ImageSquare,
  LinkSimple,
  Plus,
  Stop,
  X,
} from 'phosphor-react-native';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
} from 'react';
import { Keyboard, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import {
  ComposerAttachmentFeedback,
  ComposerAttachmentModals,
  ComposerAttachmentStrip,
  useMobileImageDraft,
} from './composer-attachments.tsx';
import { BottomSheet, WorkingRing, type SettleGuard } from './ui.tsx';
import type { DraftImageAttachment, MobileImageSource } from '../lib/images.ts';
import { monoStyle, textStyle, useTheme } from '../theme/index.tsx';

export interface MobileComposerPrefillValue {
  seq: number;
  text: string;
  refs?: ChatRefs | undefined;
  images?: DraftImageAttachment[] | undefined;
  focus?: boolean;
  /** When true, only fills text if the current input is empty (empty-state example chips). */
  fillIfEmpty?: boolean;
}

export interface MobileComposerSendPayload {
  text: string;
  about?: ChatAbout;
  refs?: ChatRefs;
  readyDrafts: DraftImageAttachment[];
  sentImages: { id: string; uri: string }[];
  attachmentIds: string[];
}

export interface MobileComposerInstructPayload {
  text: string;
  attachmentIds: string[];
}

export function AssistantComposer({
  client,
  state,
  offline,
  active = true,
  allowOfflineQueue = false,
  canUpload = true,
  replying = false,
  stopRequested = false,
  vision,
  placeholder: placeholderOverride,
  surface = 'sunken',
  leading,
  topContent,
  about,
  onAboutChange,
  instructTarget,
  onClearInstruct,
  prefillValue,
  focusSignal = 0,
  externalError,
  onExternalErrorChange,
  onHasDraftChange,
  onHasImagesChange,
  onPreviewImage,
  onSend,
  onStop,
  onInstruct,
  settle,
  isSettlingExtra,
}: {
  client: QuokkaClient | undefined;
  state: NeedsYouState;
  offline: boolean;
  /** Loads enabled skills when focused/active. */
  active?: boolean;
  /** Conversation allows queueing text-only messages while offline; Home keeps draft and warns. */
  allowOfflineQueue?: boolean;
  /** Whether image attachments should be uploaded before calling `onSend`. */
  canUpload?: boolean;
  replying?: boolean;
  stopRequested?: boolean;
  vision: boolean | undefined;
  placeholder?: string | undefined;
  /** Composer box surface token: `sunken` on `surface.card` (Chat), `card` on `surface.grouped` (Home). */
  surface?: 'sunken' | 'card';
  /** Leading control rendered beside the composer pill (e.g. NavOrb). */
  leading?: ReactNode;
  /** Optional dock banners above the composer (e.g. back-to-card bar, queued bubbles). */
  topContent?: ReactNode;
  about?: ChatAbout | undefined;
  onAboutChange?: (about: ChatAbout | undefined) => void;
  instructTarget?: Task | undefined;
  onClearInstruct?: () => void;
  prefillValue?: MobileComposerPrefillValue | undefined;
  focusSignal?: number;
  externalError?: string | undefined;
  onExternalErrorChange?: (error: string | undefined) => void;
  onHasDraftChange?: (hasDraft: boolean) => void;
  onHasImagesChange?: (hasImages: boolean) => void;
  onPreviewImage?: (src: MobileImageSource) => void;
  onSend: (payload: MobileComposerSendPayload) => Promise<boolean>;
  onStop?: () => void;
  onInstruct?: (target: Task, payload: MobileComposerInstructPayload) => Promise<boolean>;
  settle: SettleGuard;
  isSettlingExtra?: () => boolean;
}) {
  const theme = useTheme();
  const [text, setText] = useState('');
  const [refs, setRefs] = useState<ChatRefs>({});
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [refSheetMode, setRefSheetMode] = useState<'menu' | 'project' | 'skill' | null>(null);
  const [refSheetQuery, setRefSheetQuery] = useState('');
  const [typingTrigger, setTypingTrigger] = useState<ComposerTriggerMatch | undefined>();
  const [sending, setSending] = useState(false);
  const [localError, setLocalError] = useState<string | undefined>();

  const sendingRef = useRef(false);
  const inputRef = useRef<ComponentRef<typeof TextInput>>(null);

  const setError = useCallback(
    (msg: string | undefined) => {
      setLocalError(msg);
      onExternalErrorChange?.(msg);
    },
    [onExternalErrorChange],
  );

  const ensureSkills = useCallback(() => {
    if (!client || offline) return;
    void client.skillsList().then((res) => {
      if (res.ok) setSkills(res.value);
    });
  }, [client, offline]);

  useEffect(() => {
    if (!active || !client || offline) return;
    ensureSkills();
  }, [active, client, offline, ensureSkills]);

  const visionNoteNeeded = vision === false && !instructTarget;
  const imageDraft = useMobileImageDraft({
    client,
    offline,
    disabled: sending,
  });
  const replaceDraftImages = imageDraft.replaceImages;

  useEffect(() => {
    onHasImagesChange?.(imageDraft.images.length > 0);
  }, [imageDraft.images.length, onHasImagesChange]);

  useEffect(() => {
    onHasDraftChange?.(text.length > 0 || imageDraft.images.length > 0);
  }, [text.length, imageDraft.images.length, onHasDraftChange]);

  useEffect(() => {
    if (!prefillValue) return;
    if (prefillValue.fillIfEmpty) {
      setText((current) => (current.trim() ? current : prefillValue.text));
    } else {
      setText(prefillValue.text);
    }
    setLocalError(undefined);
    if (prefillValue.refs !== undefined) {
      setRefs(prefillValue.refs ? { ...prefillValue.refs } : {});
    }
    if (prefillValue.images && prefillValue.images.length > 0) {
      replaceDraftImages(prefillValue.images);
    }
    if (prefillValue.focus) {
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [prefillValue, replaceDraftImages]);

  useEffect(() => {
    if (focusSignal === 0) return;
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [focusSignal]);

  const projects = state.settings?.projects ?? [];
  const cachedRepos = state.settings?.cachedRepos ?? [];

  const triggerProjects = useMemo(
    () =>
      typingTrigger?.kind === 'project'
        ? filterProjectCandidates(projects, cachedRepos, typingTrigger.query)
        : { projects: [] as ProjectRefCandidate[], repositories: [] as ProjectRefCandidate[] },
    [typingTrigger, projects, cachedRepos],
  );
  const triggerSkills = useMemo(
    () =>
      typingTrigger?.kind === 'skill' ? filterSkillCandidates(skills, typingTrigger.query) : [],
    [typingTrigger, skills],
  );
  const sheetProjects = useMemo(
    () =>
      refSheetMode === 'project'
        ? filterProjectCandidates(projects, cachedRepos, refSheetQuery)
        : { projects: [] as ProjectRefCandidate[], repositories: [] as ProjectRefCandidate[] },
    [refSheetMode, projects, cachedRepos, refSheetQuery],
  );
  const sheetSkills = useMemo(
    () => (refSheetMode === 'skill' ? filterSkillCandidates(skills, refSheetQuery) : []),
    [refSheetMode, skills, refSheetQuery],
  );

  const pickProjectRef = useCallback(
    (candidate: ProjectRefCandidate, fromTrigger?: ComposerTriggerMatch) => {
      setRefs((prev) => ({
        ...prev,
        project: { kind: candidate.kind, id: candidate.id, name: candidate.name },
      }));
      if (fromTrigger) {
        const stripped = stripComposerTrigger(text, fromTrigger);
        setText(stripped.text);
        setTypingTrigger(undefined);
      }
      setRefSheetMode(null);
      setRefSheetQuery('');
      void Haptics.selectionAsync().catch(() => {});
    },
    [text],
  );

  const pickSkillRef = useCallback(
    (skill: SkillSummary, fromTrigger?: ComposerTriggerMatch) => {
      setRefs((prev) => {
        const current = prev.skills ?? [];
        if (current.some((s) => s.id === skill.id)) {
          const next = current.filter((s) => s.id !== skill.id);
          return next.length > 0
            ? { ...prev, skills: next }
            : { ...(prev.project ? { project: prev.project } : {}) };
        }
        if (current.length >= MAX_COMPOSER_SKILLS) {
          setError(t('chat.refs.tooManySkills', { max: MAX_COMPOSER_SKILLS }));
          return prev;
        }
        return { ...prev, skills: [...current, { id: skill.id, name: skill.name }] };
      });
      if (fromTrigger) {
        const stripped = stripComposerTrigger(text, fromTrigger);
        setText(stripped.text);
        setTypingTrigger(undefined);
      }
      setRefSheetMode(null);
      setRefSheetQuery('');
      void Haptics.selectionAsync().catch(() => {});
    },
    [text, setError],
  );

  const canAddMore = imageDraft.canAddMore;
  const hasContent = instructTarget
    ? (text.trim().length > 0 || imageDraft.images.length > 0) && !offline
    : text.trim().length > 0 || imageDraft.images.length > 0;
  const composerAction = resolveComposerAction({
    replying,
    stopRequested,
    hasContent,
    busy: sending || imageDraft.uploading,
    offline,
    instructMode: Boolean(instructTarget),
  });
  const composerFeedback = externalError ?? localError ?? imageDraft.error;
  // 6-line cap in device font scale (Today redesign §5.4).
  const composerMaxHeight = Math.round(
    theme.text.heading.size * theme.text.heading.leading * 6 + theme.space['4'],
  );
  const composerPlaceholder =
    placeholderOverride ??
    (instructTarget
      ? t('assistant.taskCard.instructPlaceholder')
      : offline
        ? t('chat.composer.placeholderOffline')
        : composerAction.mode === 'stop'
          ? t('chat.composer.placeholderReplying')
          : t('assistant.placeholder'));

  const send = async () => {
    if (sendingRef.current || settle.settling() || isSettlingExtra?.()) return;
    const value = text.trim();

    if (instructTarget && onInstruct) {
      if (!client) return;
      const currentImages = imageDraft.images;
      if ((!value && currentImages.length === 0) || offline || imageDraft.uploading) return;
      const target = instructTarget;
      sendingRef.current = true;
      setSending(true);
      try {
        settle.moved();
        setError(undefined);
        let attachmentIds: string[] = [];
        if (currentImages.length > 0) {
          const uploaded = await imageDraft.prepareAndUploadAll();
          if (!uploaded.ok) return;
          attachmentIds = uploaded.items
            .map((item) => item.attachment?.id)
            .filter((id): id is string => typeof id === 'string');
        }
        setText('');
        const ok = await onInstruct(target, { text: value, attachmentIds });
        if (ok) {
          imageDraft.clearImages();
        } else {
          setText(value);
        }
      } finally {
        sendingRef.current = false;
        setSending(false);
      }
      return;
    }

    const currentImages = imageDraft.images;
    if ((!value && currentImages.length === 0) || imageDraft.uploading) return;

    if (offline) {
      if (!allowOfflineQueue) {
        setError(
          currentImages.length > 0
            ? t('mobile.image.offlineDraftKept')
            : t('today.composerOffline'),
        );
        return;
      }
      // While offline, keep un-uploaded draft attachments intact in the composer so nothing is lost.
      if (imageDraft.hasUnuploadedImages) {
        imageDraft.setError(t('mobile.image.offlineDraftKept'));
        return;
      }
    }

    sendingRef.current = true;
    setSending(true);
    setError(undefined);
    try {
      let readyDrafts: DraftImageAttachment[] = currentImages;
      if (!offline && currentImages.length > 0 && canUpload) {
        const uploaded = await imageDraft.prepareAndUploadAll();
        if (!uploaded.ok) return;
        readyDrafts = uploaded.items;
      }

      const sentAbout = about;
      const sentRefs = hasChatRefs(refs) ? refs : undefined;
      const sentImages = readyDrafts
        .filter(
          (img): img is DraftImageAttachment & { attachment: ChatAttachment } =>
            img.status === 'ready' && img.attachment !== undefined,
        )
        .map((img) => ({ id: img.attachment.id, uri: img.uri }));
      const attachmentIds = sentImages.map((img) => img.id);

      settle.moved();
      setText('');
      onAboutChange?.(undefined);
      setRefs({});
      setTypingTrigger(undefined);
      imageDraft.clearImages();

      const ok = await onSend({
        text: value,
        ...(sentAbout ? { about: sentAbout } : {}),
        ...(sentRefs ? { refs: sentRefs } : {}),
        readyDrafts,
        sentImages,
        attachmentIds,
      });
      if (!ok) {
        setText(value);
        onAboutChange?.(sentAbout);
        if (sentRefs) setRefs(sentRefs);
        if (readyDrafts.length > 0) imageDraft.replaceImages(readyDrafts);
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const boxBg = surface === 'card' ? theme.color['surface.card'] : theme.color['surface.sunken'];
  const chipBg = surface === 'card' ? theme.color['surface.sunken'] : theme.color['surface.card'];

  return (
    <>
      <ComposerAttachmentFeedback
        error={composerFeedback}
        permissionDenied={imageDraft.permissionDenied}
        hasFailedImages={imageDraft.hasFailedImages}
        disabled={sending || imageDraft.uploading}
        onOpenSettings={imageDraft.openSystemSettings}
        onRetryAll={() => void imageDraft.prepareAndUploadAll()}
      />

      {topContent}

      {!instructTarget && typingTrigger && (
        <View
          style={[
            theme.overlayShadow,
            {
              backgroundColor: theme.color['surface.card'],
              borderRadius: theme.radius.card,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: theme.color.line,
              maxHeight: 200,
              overflow: 'hidden',
            },
          ]}
        >
          <ScrollView keyboardShouldPersistTaps="handled" nestedScrollEnabled>
            {typingTrigger.kind === 'project' ? (
              triggerProjects.projects.length === 0 && triggerProjects.repositories.length === 0 ? (
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.muted'], padding: theme.space['3'] },
                  ]}
                >
                  {typingTrigger.query.trim()
                    ? t('chat.refs.noMatch')
                    : t('chat.refs.emptyProjects')}
                </Text>
              ) : (
                [...triggerProjects.projects, ...triggerProjects.repositories].map((item, idx) => (
                  <Pressable
                    key={`${item.kind}:${item.id}`}
                    accessibilityRole="button"
                    onPress={() => pickProjectRef(item, typingTrigger)}
                    style={{
                      minHeight: theme.size.touch,
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: theme.space['2'],
                      paddingHorizontal: theme.space['3'],
                      paddingVertical: theme.space['2'],
                      borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                      borderTopColor: theme.color.line,
                    }}
                  >
                    {item.kind === 'project' ? (
                      <Folder size={16} color={theme.color['text.secondary']} />
                    ) : (
                      <GitBranch size={16} color={theme.color['text.secondary']} />
                    )}
                    <View style={styles.flex1}>
                      <Text
                        numberOfLines={1}
                        style={[
                          textStyle(theme, 'body', 'medium'),
                          { color: theme.color['text.primary'] },
                        ]}
                      >
                        {item.name}
                      </Text>
                      <Text
                        numberOfLines={1}
                        style={[
                          textStyle(theme, 'caption', 'regular'),
                          { color: theme.color['text.muted'] },
                        ]}
                      >
                        {item.description}
                      </Text>
                    </View>
                  </Pressable>
                ))
              )
            ) : triggerSkills.length === 0 ? (
              <Text
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.muted'], padding: theme.space['3'] },
                ]}
              >
                {typingTrigger.query.trim() ? t('chat.refs.noMatch') : t('chat.refs.emptySkills')}
              </Text>
            ) : (
              triggerSkills.map((skill, idx) => (
                <Pressable
                  key={skill.id}
                  accessibilityRole="button"
                  onPress={() => pickSkillRef(skill, typingTrigger)}
                  style={{
                    minHeight: theme.size.touch,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: theme.space['2'],
                    paddingHorizontal: theme.space['3'],
                    paddingVertical: theme.space['2'],
                    borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                    borderTopColor: theme.color.line,
                  }}
                >
                  <BookOpenText size={16} color={theme.color['text.secondary']} />
                  <View style={styles.flex1}>
                    <Text
                      numberOfLines={1}
                      style={[monoStyle(theme, 'body'), { color: theme.color['text.primary'] }]}
                    >
                      {skill.name}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={[
                        textStyle(theme, 'caption', 'regular'),
                        { color: theme.color['text.muted'] },
                      ]}
                    >
                      {skill.description}
                    </Text>
                  </View>
                </Pressable>
              ))
            )}
          </ScrollView>
        </View>
      )}

      <View style={[styles.thumbRow, { gap: theme.space['2'] }]}>
        {leading}
        <View
          style={[
            styles.flex1,
            {
              minHeight: theme.size.touch + theme.space['2'],
              backgroundColor: boxBg,
              borderRadius: theme.radius.sheet,
              borderWidth: surface === 'card' ? StyleSheet.hairlineWidth : 0,
              borderColor: surface === 'card' ? theme.color.line : 'transparent',
              padding: theme.space['1'],
              gap: theme.space['1'],
            },
          ]}
        >
          {instructTarget && (
            <View
              style={[
                styles.inlineRow,
                {
                  minHeight: theme.size.touch,
                  paddingLeft: theme.space['3'],
                  gap: theme.space['2'],
                },
              ]}
            >
              <ArrowBendUpRight size={16} color={theme.color.accent} />
              <Text
                numberOfLines={1}
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  styles.flex1,
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {t('assistant.taskCard.instructMode', { title: instructTarget.title })}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('assistant.taskCard.clearInstruct')}
                onPress={settle.guard(() => {
                  settle.moved();
                  onClearInstruct?.();
                })}
                style={[styles.iconBtn, { width: theme.size.touch, height: theme.size.touch }]}
              >
                <X size={16} color={theme.color['text.secondary']} />
              </Pressable>
            </View>
          )}
          {!instructTarget && about && (
            <View
              style={[
                styles.inlineRow,
                {
                  minHeight: theme.size.touch,
                  paddingLeft: theme.space['3'],
                  gap: theme.space['2'],
                },
              ]}
            >
              {about.kind === 'message' ? (
                <ArrowBendUpLeft size={16} color={theme.color['text.secondary']} />
              ) : (
                <LinkSimple size={16} color={theme.color['text.secondary']} />
              )}
              <Text
                numberOfLines={1}
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  styles.flex1,
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {about.kind === 'message'
                  ? about.title
                  : t('assistant.about', { title: about.title })}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  about.kind === 'message' ? t('assistant.replyRemove') : t('assistant.aboutRemove')
                }
                onPress={settle.guard(() => {
                  settle.moved();
                  onAboutChange?.(undefined);
                })}
                style={[styles.iconBtn, { width: theme.size.touch, height: theme.size.touch }]}
              >
                <X size={16} color={theme.color['text.secondary']} />
              </Pressable>
            </View>
          )}
          {!instructTarget && hasChatRefs(refs) && (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: theme.space['2'],
                paddingHorizontal: theme.space['2'],
                paddingTop: theme.space['1'],
              }}
            >
              {refs.project && (
                <View
                  style={[
                    styles.inlineRow,
                    {
                      minHeight: 32,
                      backgroundColor: chipBg,
                      borderRadius: theme.radius.full,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: theme.color.line,
                      paddingLeft: theme.space['3'],
                      paddingRight: theme.space['1'],
                      gap: theme.space['1'],
                    },
                  ]}
                >
                  {refs.project.kind === 'project' ? (
                    <Folder size={14} color={theme.color['text.secondary']} />
                  ) : (
                    <GitBranch size={14} color={theme.color['text.secondary']} />
                  )}
                  <Text
                    numberOfLines={1}
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {refs.project.kind === 'project'
                      ? t('chat.refs.projectKind')
                      : t('chat.refs.repoKind')}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={[
                      textStyle(theme, 'secondary', 'regular'),
                      { color: theme.color['text.primary'], maxWidth: 160 },
                    ]}
                  >
                    {refs.project.name}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t('chat.refs.removeProject')}
                    hitSlop={6}
                    onPress={() =>
                      setRefs((prev) => (prev.skills?.length ? { skills: prev.skills } : {}))
                    }
                    style={[styles.iconBtn, { width: 28, height: 28 }]}
                  >
                    <X size={14} color={theme.color['text.muted']} />
                  </Pressable>
                </View>
              )}
              {(refs.skills ?? []).map((skill) => (
                <View
                  key={skill.id}
                  style={[
                    styles.inlineRow,
                    {
                      minHeight: 32,
                      backgroundColor: chipBg,
                      borderRadius: theme.radius.full,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: theme.color.line,
                      paddingLeft: theme.space['3'],
                      paddingRight: theme.space['1'],
                      gap: theme.space['1'],
                    },
                  ]}
                >
                  <BookOpenText size={14} color={theme.color['text.secondary']} />
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {t('chat.refs.skillKind')}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={[
                      monoStyle(theme, 'caption'),
                      { color: theme.color['text.primary'], maxWidth: 140 },
                    ]}
                  >
                    {skill.name}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t('chat.refs.removeSkill', { name: skill.name })}
                    hitSlop={6}
                    onPress={() =>
                      setRefs((prev) => {
                        const next = (prev.skills ?? []).filter((s) => s.id !== skill.id);
                        return {
                          ...(prev.project ? { project: prev.project } : {}),
                          ...(next.length > 0 ? { skills: next } : {}),
                        };
                      })
                    }
                    style={[styles.iconBtn, { width: 28, height: 28 }]}
                  >
                    <X size={14} color={theme.color['text.muted']} />
                  </Pressable>
                </View>
              ))}
            </ScrollView>
          )}
          <ComposerAttachmentStrip
            images={imageDraft.images}
            disabled={sending || imageDraft.uploading}
            onPreview={onPreviewImage ?? imageDraft.setPreviewSrc}
            onRemove={imageDraft.removeImage}
            onRetry={(key) => void imageDraft.retryImage(key)}
          />
          {visionNoteNeeded && imageDraft.images.length > 0 && (
            <Text
              style={[
                textStyle(theme, 'caption', 'regular'),
                {
                  color: theme.color['text.muted'],
                  paddingHorizontal: theme.space['3'],
                  paddingTop: theme.space['1'],
                },
              ]}
            >
              {t('assistant.visionTaskOnlyHint')}
            </Text>
          )}
          <View style={[styles.composerRow, { gap: theme.space['1'] }]}>
            {instructTarget ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('assistant.addImage')}
                disabled={!canAddMore}
                onPress={imageDraft.openPicker}
                style={[
                  styles.iconBtn,
                  {
                    width: theme.size.touch,
                    height: theme.size.touch,
                    borderRadius: theme.radius.full,
                    opacity: canAddMore ? 1 : 0.4,
                  },
                ]}
              >
                <ImageSquare size={20} color={theme.color['text.secondary']} />
              </Pressable>
            ) : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('chat.composer.plusAria')}
                disabled={sending}
                onPress={() => {
                  Keyboard.dismiss();
                  setRefSheetQuery('');
                  setRefSheetMode('menu');
                }}
                style={[
                  styles.iconBtn,
                  {
                    width: theme.size.touch,
                    height: theme.size.touch,
                    borderRadius: theme.radius.full,
                    opacity: sending ? 0.4 : 1,
                  },
                ]}
              >
                <Plus size={20} color={theme.color['text.secondary']} />
              </Pressable>
            )}
            <TextInput
              ref={inputRef}
              value={text}
              onChangeText={(nextVal) => {
                setText(nextVal);
                if (localError || externalError) setError(undefined);
                if (!instructTarget) {
                  const match = detectComposerTrigger(nextVal, nextVal.length);
                  if (match?.kind === 'skill') ensureSkills();
                  setTypingTrigger(match);
                } else if (typingTrigger) {
                  setTypingTrigger(undefined);
                }
              }}
              editable={!sending}
              multiline
              blurOnSubmit={false}
              maxLength={8000}
              placeholder={composerPlaceholder}
              placeholderTextColor={theme.color['text.muted']}
              accessibilityLabel={t('assistant.placeholder')}
              style={[
                textStyle(theme, 'heading', 'regular'),
                styles.flex1,
                {
                  minHeight: theme.size.touch,
                  maxHeight: composerMaxHeight,
                  color: theme.color['text.primary'],
                  paddingHorizontal: theme.space['2'],
                  paddingVertical: theme.space['2'],
                },
              ]}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                sending || imageDraft.uploading ? t('mobile.image.sending') : composerAction.label
              }
              accessibilityState={{
                disabled: composerAction.disabled,
                busy: sending || imageDraft.uploading,
              }}
              disabled={composerAction.disabled}
              onPress={composerAction.mode === 'stop' ? onStop : settle.guard(() => void send())}
              style={[
                styles.iconBtn,
                {
                  width: theme.size.touch,
                  height: theme.size.touch,
                  borderRadius: theme.radius.full,
                  backgroundColor:
                    composerAction.mode === 'stop'
                      ? theme.color['text.primary']
                      : composerAction.disabled
                        ? theme.color['surface.sunken']
                        : theme.color.accent,
                },
              ]}
            >
              {sending || imageDraft.uploading ? (
                <WorkingRing size={14} borderWidth={2} color={theme.color.accent} />
              ) : composerAction.icon === 'square' ? (
                <Stop size={16} weight="fill" color={theme.color['surface.card']} />
              ) : (
                <ArrowUp
                  size={20}
                  color={
                    composerAction.disabled ? theme.color['text.muted'] : theme.color['accent.on']
                  }
                />
              )}
            </Pressable>
          </View>
        </View>
      </View>

      <BottomSheet
        open={refSheetMode !== null}
        onClose={() => {
          setRefSheetMode(null);
          setRefSheetQuery('');
        }}
        title={
          refSheetMode === 'project'
            ? t('chat.refs.pickProjectTitle')
            : refSheetMode === 'skill'
              ? t('chat.refs.pickSkillTitle')
              : t('chat.composer.plusMenuLabel')
        }
        scrollable
      >
        {refSheetMode === 'menu' ? (
          <View style={{ gap: theme.space['2'] }}>
            <Pressable
              accessibilityRole="button"
              disabled={!canAddMore}
              onPress={() => {
                setRefSheetMode(null);
                imageDraft.openPicker();
              }}
              style={{
                minHeight: 52,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: theme.space['3'],
                paddingHorizontal: theme.space['3'],
                borderRadius: theme.radius.row,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: theme.color.line,
                opacity: canAddMore ? 1 : 0.45,
              }}
            >
              <View style={[styles.inlineRow, styles.flex1, { gap: theme.space['3'] }]}>
                <ImageSquare size={18} color={theme.color['text.secondary']} />
                <Text
                  style={[
                    textStyle(theme, 'body', 'medium'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('chat.composer.menuAttachPhoto')}
                </Text>
              </View>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setRefSheetQuery('');
                setRefSheetMode('project');
              }}
              style={{
                minHeight: 52,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: theme.space['3'],
                paddingHorizontal: theme.space['3'],
                borderRadius: theme.radius.row,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: theme.color.line,
              }}
            >
              <View style={[styles.inlineRow, styles.flex1, { gap: theme.space['3'] }]}>
                <Folder size={18} color={theme.color['text.secondary']} />
                <Text
                  style={[
                    textStyle(theme, 'body', 'medium'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('chat.composer.menuProject')}
                </Text>
              </View>
              <Text
                style={[
                  textStyle(theme, 'caption', 'regular'),
                  {
                    color: theme.color['text.secondary'],
                    backgroundColor: theme.color['surface.sunken'],
                    borderRadius: theme.radius.mark,
                    paddingHorizontal: theme.space['2'],
                    paddingVertical: theme.space['1'],
                  },
                ]}
              >
                {t('chat.refs.projectCountTag', { count: projects.length })}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                ensureSkills();
                setRefSheetQuery('');
                setRefSheetMode('skill');
              }}
              style={{
                minHeight: 52,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: theme.space['3'],
                paddingHorizontal: theme.space['3'],
                borderRadius: theme.radius.row,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: theme.color.line,
              }}
            >
              <View style={[styles.inlineRow, styles.flex1, { gap: theme.space['3'] }]}>
                <BookOpenText size={18} color={theme.color['text.secondary']} />
                <Text
                  style={[
                    textStyle(theme, 'body', 'medium'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('chat.composer.menuSkill')}
                </Text>
              </View>
              <Text
                style={[
                  textStyle(theme, 'caption', 'regular'),
                  {
                    color: theme.color['text.secondary'],
                    backgroundColor: theme.color['surface.sunken'],
                    borderRadius: theme.radius.mark,
                    paddingHorizontal: theme.space['2'],
                    paddingVertical: theme.space['1'],
                  },
                ]}
              >
                {t('chat.refs.skillCountTag', {
                  count: skills.filter((s) => s.enabled).length,
                })}
              </Text>
            </Pressable>
          </View>
        ) : (
          <View style={{ gap: theme.space['3'] }}>
            <TextInput
              value={refSheetQuery}
              onChangeText={setRefSheetQuery}
              placeholder={
                refSheetMode === 'project'
                  ? t('chat.refs.searchProject')
                  : t('chat.refs.searchSkill')
              }
              placeholderTextColor={theme.color['text.muted']}
              style={[
                textStyle(theme, 'body', 'regular'),
                {
                  minHeight: theme.size.touch,
                  borderRadius: theme.radius.button,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: theme.color.line,
                  backgroundColor: theme.color['surface.sunken'],
                  color: theme.color['text.primary'],
                  paddingHorizontal: theme.space['3'],
                  paddingVertical: theme.space['2'],
                },
              ]}
            />
            {refSheetMode === 'project' ? (
              sheetProjects.projects.length === 0 && sheetProjects.repositories.length === 0 ? (
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.muted'] },
                  ]}
                >
                  {refSheetQuery.trim() ? t('chat.refs.noMatch') : t('chat.refs.emptyProjects')}
                </Text>
              ) : (
                <View style={{ gap: theme.space['2'] }}>
                  {[...sheetProjects.projects, ...sheetProjects.repositories].map((item) => {
                    const selected =
                      refs.project?.kind === item.kind && refs.project.id === item.id;
                    return (
                      <Pressable
                        key={`${item.kind}:${item.id}`}
                        accessibilityRole="button"
                        onPress={() => pickProjectRef(item)}
                        style={{
                          minHeight: 52,
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: theme.space['3'],
                          paddingHorizontal: theme.space['3'],
                          paddingVertical: theme.space['2'],
                          borderRadius: theme.radius.row,
                          borderWidth: StyleSheet.hairlineWidth,
                          borderColor: theme.color.line,
                        }}
                      >
                        {item.kind === 'project' ? (
                          <Folder size={18} color={theme.color['text.secondary']} />
                        ) : (
                          <GitBranch size={18} color={theme.color['text.secondary']} />
                        )}
                        <View style={styles.flex1}>
                          <Text
                            numberOfLines={1}
                            style={[
                              textStyle(theme, 'body', 'medium'),
                              { color: theme.color['text.primary'] },
                            ]}
                          >
                            {item.name}
                          </Text>
                          <Text
                            numberOfLines={1}
                            style={[
                              textStyle(theme, 'caption', 'regular'),
                              { color: theme.color['text.muted'] },
                            ]}
                          >
                            {item.description}
                          </Text>
                        </View>
                        {selected && <Check size={16} color={theme.color.accent} />}
                      </Pressable>
                    );
                  })}
                </View>
              )
            ) : sheetSkills.length === 0 ? (
              <Text
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.muted'] },
                ]}
              >
                {refSheetQuery.trim() ? t('chat.refs.noMatch') : t('chat.refs.emptySkills')}
              </Text>
            ) : (
              <View style={{ gap: theme.space['2'] }}>
                {sheetSkills.map((skill) => {
                  const selected = Boolean(refs.skills?.some((s) => s.id === skill.id));
                  return (
                    <Pressable
                      key={skill.id}
                      accessibilityRole="button"
                      onPress={() => pickSkillRef(skill)}
                      style={{
                        minHeight: 52,
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: theme.space['3'],
                        paddingHorizontal: theme.space['3'],
                        paddingVertical: theme.space['2'],
                        borderRadius: theme.radius.row,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: theme.color.line,
                      }}
                    >
                      <BookOpenText size={18} color={theme.color['text.secondary']} />
                      <View style={styles.flex1}>
                        <Text
                          numberOfLines={1}
                          style={[monoStyle(theme, 'body'), { color: theme.color['text.primary'] }]}
                        >
                          {skill.name}
                        </Text>
                        <Text
                          numberOfLines={1}
                          style={[
                            textStyle(theme, 'caption', 'regular'),
                            { color: theme.color['text.muted'] },
                          ]}
                        >
                          {skill.description}
                        </Text>
                      </View>
                      {selected && <Check size={16} color={theme.color.accent} />}
                    </Pressable>
                  );
                })}
              </View>
            )}
          </View>
        )}
      </BottomSheet>

      <ComposerAttachmentModals
        pickerOpen={imageDraft.pickerOpen}
        onClosePicker={() => imageDraft.setPickerOpen(false)}
        onPickLibrary={() => void imageDraft.pickFromLibrary()}
        onTakePhoto={() => void imageDraft.takePhoto()}
        previewSrc={onPreviewImage ? undefined : imageDraft.previewSrc}
        onClosePreview={() => imageDraft.setPreviewSrc(undefined)}
      />
    </>
  );
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  thumbRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
  },
  composerRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
  },
  iconBtn: {
    alignItems: 'center',
    justifyContent: 'center',
  },
});
