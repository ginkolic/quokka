// Shared conversation composer across Conversation, Today, and Tasks (DESIGN 1.4, 2, 8, 10, 14).
// Supports multiline auto-grow, IME-safe Enter to send, unified + menu (images, general files,
// @ project/repo refs, / skill refs), paste/drag-and-drop attachments, and unified Send/Stop.
import { Popover } from '@base-ui/react/popover';
import {
  attachmentUrl,
  detectComposerTrigger,
  filterProjectCandidates,
  filterSkillCandidates,
  hasChatRefs,
  MAX_COMPOSER_SKILLS,
  resolveComposerAction,
  skillsList,
  stripComposerTrigger,
  uploadAttachment,
  type ComposerTriggerMatch,
  type ProjectRefCandidate,
} from '@quokka/client-core';
import type {
  ChatAbout,
  ChatAttachment,
  ChatRefs,
  Project,
  SkillSummary,
  Task,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  ArrowBendUpLeft,
  ArrowBendUpRight,
  ArrowUp,
  BookOpenText,
  Check,
  FileText,
  Folder,
  GitBranch,
  LinkSimple,
  MagnifyingGlass,
  Paperclip,
  Plus,
  Stop,
  X,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ImagePreviewDialog,
  popoverPopupMotionClass,
  WorkingRing,
  type SettleGuard,
} from './ui.tsx';
import {
  ACCEPTED_CHAT_ATTACHMENTS,
  ACCEPTED_FILE_ACCEPT,
  isImageChatAttachment,
  MAX_ATTACHMENTS,
  normalizeImageMime,
  prepareAttachmentForUpload,
} from '../lib/image.ts';

/** An image or file handed off into the conversation composer (e.g. from Today or Tasks). */
export interface ComposerPrefillAttachment {
  attachment: ChatAttachment;
  kind: 'image' | 'file';
  filename: string;
  previewUrl?: string;
}

/** A draft handed to the Conversation composer from elsewhere, with optional context, refs and attachments. */
export interface AssistantPrefill {
  /** Omitted when only attaching an `about` reference, so an unsent draft in Chat stays intact. */
  text?: string;
  about?: ChatAbout;
  refs?: ChatRefs;
  attachments?: ComposerPrefillAttachment[];
}

export interface ComposerPrefillValue {
  seq: number;
  text: string;
  refs?: ChatRefs | undefined;
  attachments?: ComposerPrefillAttachment[] | undefined;
}

/** Attachment descriptor passed to `Composer`'s `onSend` handler. */
export interface ComposerAttachment {
  id: string;
  kind: 'image' | 'file';
  previewUrl?: string;
  filename?: string;
  attachment?: ChatAttachment;
}

let prefill: AssistantPrefill | undefined;
const aboutListeners = new Set<(about: ChatAbout) => void>();

/** Hear a reference handed over while Conversation is already open, so a draft there is kept. */
export function onComposerAbout(listener: (about: ChatAbout) => void): () => void {
  aboutListeners.add(listener);
  return () => aboutListeners.delete(listener);
}

/** Hand a reference to the open Conversation composer; false when none is listening. */
export function offerComposerAbout(about: ChatAbout): boolean {
  for (const listener of aboutListeners) listener(about);
  return aboutListeners.size > 0;
}

/**
 * Queue a reference for Conversation when it is not currently active, preserving any unsent
 * draft text/refs/attachments already typed in the Conversation composer.
 */
export function setAssistantAbout(about: ChatAbout): void {
  prefill = prefill ? { ...prefill, about } : { about };
}

/**
 * Hand a draft to the Conversation composer, such as from Today or Tasks. `about`, `refs`, and
 * uploaded `attachments` travel with it so nothing prepared is lost on navigation.
 */
export function setAssistantPrefill(
  text: string,
  about?: ChatAbout,
  options?: { refs?: ChatRefs | undefined; attachments?: ComposerPrefillAttachment[] | undefined },
): void {
  const refs = options?.refs && hasChatRefs(options.refs) ? options.refs : undefined;
  const attachments =
    options?.attachments && options.attachments.length > 0 ? options.attachments : undefined;
  prefill = {
    text,
    ...(about ? { about } : {}),
    ...(refs ? { refs } : {}),
    ...(attachments ? { attachments } : {}),
  };
}

export function takeAssistantPrefill(): AssistantPrefill | undefined {
  const value = prefill;
  prefill = undefined;
  return value;
}

/** Convert sent composer attachments into persistent prefill attachments (using daemon URLs instead of blob URLs). */
export function toPrefillAttachments(
  attachments: readonly ComposerAttachment[],
): ComposerPrefillAttachment[] {
  const out: ComposerPrefillAttachment[] = [];
  for (const item of attachments) {
    if (!item.attachment) continue;
    out.push({
      attachment: item.attachment,
      kind: item.kind,
      filename:
        item.filename ??
        item.attachment.filename ??
        (item.kind === 'image' ? 'image.png' : 'file.txt'),
      ...(item.kind === 'image' ? { previewUrl: attachmentUrl(item.attachment.id) } : {}),
    });
  }
  return out;
}

/** Load and cache enabled skills on demand for the `/` composer picker. */
export function useComposerSkills(
  active: boolean,
  offline: boolean,
): {
  skills: SkillSummary[];
  ensureSkills: () => void;
} {
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const loadedRef = useRef(false);

  const ensureSkills = useCallback(() => {
    if (offline) return;
    void skillsList().then((res) => {
      if (res.ok) {
        loadedRef.current = true;
        setSkills(res.value);
      }
    });
  }, [offline]);

  useEffect(() => {
    if (!active || offline || loadedRef.current) return;
    ensureSkills();
  }, [active, offline, ensureSkills]);

  return { skills, ensureSkills };
}

/** An image or file added to the composer while uploading or ready to send. */
interface PendingAttachment {
  key: number;
  kind: 'image' | 'file';
  filename: string;
  previewUrl?: string;
  status: 'uploading' | 'ready' | 'error';
  attachment?: ChatAttachment;
  error?: string;
}

const COMPOSER_MIN_HEIGHT = 44;
const COMPOSER_MAX_HEIGHT = 164; // 6 lines at 17px × 1.5 + vertical padding
const EMPTY_PROJECTS: readonly Project[] = [];
const EMPTY_CACHED_REPOS: readonly string[] = [];
const EMPTY_SKILLS: readonly SkillSummary[] = [];

function isCoarsePointer(): boolean {
  return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)').matches);
}

function revokeIfBlob(url: string | undefined): void {
  if (url && url.startsWith('blob:')) URL.revokeObjectURL(url);
}

function toPendingAttachments(
  prefillItems: readonly ComposerPrefillAttachment[] | undefined,
  nextKey: () => number,
): PendingAttachment[] {
  if (!prefillItems || prefillItems.length === 0) return [];
  return prefillItems.map((item) => ({
    key: nextKey(),
    kind: item.kind,
    filename: item.filename,
    ...(item.previewUrl ? { previewUrl: item.previewUrl } : {}),
    status: 'ready',
    attachment: item.attachment,
  }));
}

export function Composer({
  offline,
  disabled = false,
  sending = false,
  replying = false,
  stopRequested = false,
  vision,
  placeholder: placeholderOverride,
  initialText,
  initialRefs,
  initialAttachments,
  prefillValue,
  about,
  instructTarget,
  focusSignal = 0,
  fill,
  projects = EMPTY_PROJECTS,
  cachedRepos = EMPTY_CACHED_REPOS,
  skills = EMPTY_SKILLS,
  onEnsureSkills,
  onAboutChange,
  onClearInstruct,
  onSend,
  onStop,
  onInstruct,
  onError,
  onPreview,
  settle,
  className,
}: {
  offline: boolean;
  /** Disables typing, attachments, refs, and submission (e.g. Today when no model is configured or offline). */
  disabled?: boolean;
  /** External submission in progress (e.g. Today/Tasks awaiting sendMessage before navigating). */
  sending?: boolean;
  replying?: boolean;
  stopRequested?: boolean;
  vision: boolean | undefined;
  /** Custom placeholder when the caller has page-specific resting/offline/no-model copy. */
  placeholder?: string | undefined;
  initialText?: string;
  initialRefs?: ChatRefs | undefined;
  initialAttachments?: readonly ComposerPrefillAttachment[] | undefined;
  prefillValue?: ComposerPrefillValue | undefined;
  about?: ChatAbout | undefined;
  instructTarget?: Task | undefined;
  focusSignal?: number;
  /** An example to put in an empty field each time `focusSignal` changes; never sent by itself. */
  fill?: string | undefined;
  projects?: readonly Project[];
  cachedRepos?: readonly string[];
  skills?: readonly SkillSummary[];
  onEnsureSkills?: () => void;
  onAboutChange?: (about: ChatAbout | undefined) => void;
  onClearInstruct?: () => void;
  onSend: (
    text: string,
    about: ChatAbout | undefined,
    attachments: ComposerAttachment[],
    refs?: ChatRefs | undefined,
  ) => Promise<boolean>;
  onStop?: () => void;
  onInstruct?: (task: Task, text: string, attachmentIds?: string[]) => Promise<boolean>;
  onError?: (message: string | undefined) => void;
  onPreview?: (src: string) => void;
  settle: SettleGuard;
  className?: string;
}) {
  const inputId = useId();
  const keyCounter = useRef(0);
  const nextItemKey = () => ++keyCounter.current;
  const [text, setText] = useState(initialText ?? '');
  const [refs, setRefs] = useState<ChatRefs>(() => (initialRefs ? { ...initialRefs } : {}));
  const [popoverMode, setPopoverMode] = useState<'menu' | 'project' | 'skill' | null>(null);
  const lastPopoverModeRef = useRef<'menu' | 'project' | 'skill'>('menu');
  if (popoverMode) lastPopoverModeRef.current = popoverMode;
  const renderedPopoverMode = popoverMode ?? lastPopoverModeRef.current;
  const [popoverQuery, setPopoverQuery] = useState('');
  const [popoverActive, setPopoverActive] = useState(0);
  const [typingTrigger, setTypingTrigger] = useState<ComposerTriggerMatch | undefined>();
  const [items, setItems] = useState<PendingAttachment[]>(() =>
    toPendingAttachments(initialAttachments, nextItemKey),
  );
  const [instructing, setInstructing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [fieldHeight, setFieldHeight] = useState(COMPOSER_MIN_HEIGHT);
  const [fieldOverflow, setFieldOverflow] = useState<'hidden' | 'auto'>('hidden');
  const [internalPreviewSrc, setInternalPreviewSrc] = useState<string | undefined>();
  const formRef = useRef<HTMLFormElement>(null);
  const plusBtnRef = useRef<HTMLButtonElement>(null);
  const popoverSearchRef = useRef<HTMLInputElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const lastCompositionEndRef = useRef<number | null>(null);
  const itemsRef = useRef<PendingAttachment[]>(items);
  itemsRef.current = items;

  const handlePreview = useCallback(
    (src: string) => {
      if (onPreview) onPreview(src);
      else setInternalPreviewSrc(src);
    },
    [onPreview],
  );

  const closePopover = useCallback(() => {
    setPopoverMode(null);
    setTypingTrigger(undefined);
    setPopoverQuery('');
    setPopoverActive(0);
  }, []);

  useEffect(() => {
    if (instructTarget || disabled) closePopover();
  }, [instructTarget, disabled, closePopover]);

  const projectGroups = useMemo(
    () =>
      popoverMode === 'project'
        ? filterProjectCandidates(projects, cachedRepos, popoverQuery)
        : { projects: [] as ProjectRefCandidate[], repositories: [] as ProjectRefCandidate[] },
    [popoverMode, projects, cachedRepos, popoverQuery],
  );
  const flatProjectItems = useMemo(
    () => [...projectGroups.projects, ...projectGroups.repositories],
    [projectGroups],
  );
  const skillItems = useMemo(
    () => (popoverMode === 'skill' ? filterSkillCandidates(skills, popoverQuery) : []),
    [popoverMode, skills, popoverQuery],
  );

  const openPicker = useCallback(
    (mode: 'menu' | 'project' | 'skill', trigger?: ComposerTriggerMatch) => {
      if (disabled) return;
      if (mode === 'skill') onEnsureSkills?.();
      setPopoverMode(mode);
      setPopoverActive(0);
      if (trigger) {
        setTypingTrigger(trigger);
        setPopoverQuery(trigger.query);
      } else {
        setTypingTrigger(undefined);
        setPopoverQuery('');
        if (mode !== 'menu') {
          requestAnimationFrame(() => popoverSearchRef.current?.focus());
        }
      }
    },
    [disabled, onEnsureSkills],
  );

  const applyTriggerStrip = useCallback(
    (trigger: ComposerTriggerMatch | undefined) => {
      if (!trigger) return;
      const stripped = stripComposerTrigger(text, trigger);
      setText(stripped.text);
      requestAnimationFrame(() => {
        const el = field.current;
        if (el) {
          el.focus({ preventScroll: true });
          el.setSelectionRange(stripped.caret, stripped.caret);
        }
      });
    },
    [text],
  );

  const pickProjectCandidate = useCallback(
    (candidate: ProjectRefCandidate) => {
      setRefs((prev) => ({
        ...prev,
        project: { kind: candidate.kind, id: candidate.id, name: candidate.name },
      }));
      applyTriggerStrip(typingTrigger);
      closePopover();
      field.current?.focus({ preventScroll: true });
    },
    [applyTriggerStrip, typingTrigger, closePopover],
  );

  const pickSkillCandidate = useCallback(
    (skill: SkillSummary) => {
      setRefs((prev) => {
        const current = prev.skills ?? [];
        if (current.some((s) => s.id === skill.id)) {
          const next = current.filter((s) => s.id !== skill.id);
          return next.length > 0
            ? { ...prev, skills: next }
            : { ...(prev.project ? { project: prev.project } : {}) };
        }
        if (current.length >= MAX_COMPOSER_SKILLS) {
          onError?.(t('chat.refs.tooManySkills', { max: MAX_COMPOSER_SKILLS }));
          return prev;
        }
        return { ...prev, skills: [...current, { id: skill.id, name: skill.name }] };
      });
      applyTriggerStrip(typingTrigger);
      closePopover();
      field.current?.focus({ preventScroll: true });
    },
    [applyTriggerStrip, typingTrigger, closePopover, onError],
  );

  const fitTextarea = useCallback((el: HTMLTextAreaElement | null) => {
    if (!el) return;
    if (!el.value) {
      setFieldHeight(COMPOSER_MIN_HEIGHT);
      setFieldOverflow('hidden');
      return;
    }
    const prev = el.style.height;
    el.style.height = 'auto';
    const full = el.scrollHeight;
    el.style.height = prev;
    const nextHeight = Math.max(COMPOSER_MIN_HEIGHT, Math.min(full, COMPOSER_MAX_HEIGHT));
    setFieldHeight(nextHeight);
    setFieldOverflow(full > COMPOSER_MAX_HEIGHT ? 'auto' : 'hidden');
  }, []);

  useEffect(() => {
    fitTextarea(field.current);
  }, [text, fitTextarea]);

  useEffect(() => {
    if (focusSignal === 0) return;
    if (fill !== undefined) setText((current) => (current.trim() ? current : fill));
    field.current?.focus({ preventScroll: true });
  }, [focusSignal, fill]);

  useEffect(() => {
    if (!prefillValue) return;
    setText(prefillValue.text);
    if (prefillValue.refs !== undefined) {
      setRefs(prefillValue.refs ? { ...prefillValue.refs } : {});
    }
    if (prefillValue.attachments !== undefined) {
      setItems((prev) => {
        for (const item of prev) revokeIfBlob(item.previewUrl);
        return toPendingAttachments(prefillValue.attachments, nextItemKey);
      });
    }
    field.current?.focus({ preventScroll: true });
  }, [prefillValue]);

  useEffect(() => {
    return () => {
      for (const item of itemsRef.current) {
        revokeIfBlob(item.previewUrl);
      }
    };
  }, []);

  const visionBlocked = vision === false && !instructTarget;
  const uploading = items.some((item) => item.status === 'uploading');
  const readyItems = items.filter(
    (item): item is PendingAttachment & { attachment: ChatAttachment } =>
      item.status === 'ready' && item.attachment !== undefined,
  );
  const canAddMore = !offline && !disabled && !sending && items.length < MAX_ATTACHMENTS;
  const hasContent =
    !disabled &&
    (instructTarget
      ? (text.trim().length > 0 || readyItems.length > 0) && !offline
      : text.trim().length > 0 || readyItems.length > 0);

  const addFiles = (list: FileList | File[]) => {
    if (offline || disabled || sending) return;
    const picked = Array.from(list);
    if (picked.length === 0) return;
    const valid: File[] = [];
    for (const file of picked) {
      if (normalizeImageMime(file.type)) {
        if (visionBlocked) {
          onError?.(t('assistant.visionUnsupported'));
          continue;
        }
        valid.push(file);
      } else {
        valid.push(file);
      }
    }
    if (valid.length === 0) return;
    const slots = MAX_ATTACHMENTS - itemsRef.current.length;
    if (slots <= 0) {
      onError?.(t('assistant.tooManyAttachments', { max: MAX_ATTACHMENTS }));
      return;
    }
    if (valid.length > slots)
      onError?.(t('assistant.tooManyAttachments', { max: MAX_ATTACHMENTS }));
    else onError?.(undefined);
    for (const file of valid.slice(0, slots)) {
      const key = nextItemKey();
      const isImg = normalizeImageMime(file.type) !== undefined;
      const previewUrl = isImg ? URL.createObjectURL(file) : undefined;
      const filename = file.name || (isImg ? 'image.png' : 'file.txt');
      setItems((prev) => [
        ...prev,
        {
          key,
          kind: isImg ? 'image' : 'file',
          filename,
          ...(previewUrl ? { previewUrl } : {}),
          status: 'uploading',
        },
      ]);
      void (async () => {
        try {
          const prepared = await prepareAttachmentForUpload(file);
          const uploaded = await uploadAttachment(prepared.blob, prepared.mimeType, {
            filename: prepared.filename,
          });
          if (!uploaded.ok) {
            const msg =
              uploaded.status === 0
                ? t('assistant.sendFailed')
                : (uploaded.message ?? t('assistant.imageUploadFailed'));
            setItems((prev) =>
              prev.map((item) =>
                item.key === key ? { ...item, status: 'error', error: msg } : item,
              ),
            );
            onError?.(msg);
            return;
          }
          setItems((prev) =>
            prev.map((item) =>
              item.key === key
                ? {
                    ...item,
                    kind: isImageChatAttachment(uploaded.value) ? 'image' : 'file',
                    filename: uploaded.value.filename ?? item.filename,
                    status: 'ready',
                    attachment: uploaded.value,
                  }
                : item,
            ),
          );
        } catch (err) {
          const code = err instanceof Error ? err.message : '';
          const msg =
            code === 'too_big'
              ? t('assistant.attachmentTooBig')
              : code === 'unsupported'
                ? t('assistant.badAttachment')
                : t('assistant.imageUploadFailed');
          setItems((prev) =>
            prev.map((item) =>
              item.key === key ? { ...item, status: 'error', error: msg } : item,
            ),
          );
          onError?.(msg);
        }
      })();
    }
  };

  const removeItem = (key: number) => {
    setItems((prev) => {
      const target = prev.find((item) => item.key === key);
      revokeIfBlob(target?.previewUrl);
      return prev.filter((item) => item.key !== key);
    });
  };

  const action = resolveComposerAction({
    replying,
    stopRequested,
    hasContent,
    busy: uploading || instructing || sending,
    offline,
    instructMode: Boolean(instructTarget),
  });

  const send = async () => {
    if (disabled || sending || action.mode === 'stop' || settle.settling()) return;
    const value = text.trim();
    if (instructTarget && onInstruct) {
      if (uploading || (!value && readyItems.length === 0) || offline || instructing) return;
      const target = instructTarget;
      const sentItems = readyItems;
      const keptErrorItems = items.filter((item) => item.status === 'error');
      const attachmentIds = sentItems.map((item) => item.attachment.id);
      settle.moved();
      setInstructing(true);
      setText('');
      setFieldHeight(COMPOSER_MIN_HEIGHT);
      setFieldOverflow('hidden');
      setItems(keptErrorItems);
      const ok = await onInstruct(target, value, attachmentIds);
      setInstructing(false);
      if (ok) {
        for (const item of sentItems) revokeIfBlob(item.previewUrl);
      } else {
        setText(value);
        setItems((prev) => [...sentItems, ...prev]);
      }
      field.current?.focus({ preventScroll: true });
      return;
    }
    if (uploading || (!value && readyItems.length === 0)) return;
    const sentAbout = about;
    const sentRefs = hasChatRefs(refs) ? refs : undefined;
    const sentItems = readyItems;
    const keptErrorItems = items.filter((item) => item.status === 'error');
    settle.moved();
    setText('');
    setRefs({});
    closePopover();
    setFieldHeight(COMPOSER_MIN_HEIGHT);
    setFieldOverflow('hidden');
    onAboutChange?.(undefined);
    setItems(keptErrorItems);
    const ok = await onSend(
      value,
      sentAbout,
      sentItems.map((item) => ({
        id: item.attachment.id,
        kind: item.kind,
        ...(item.previewUrl ? { previewUrl: item.previewUrl } : {}),
        filename: item.filename,
        attachment: item.attachment,
      })),
      sentRefs,
    );
    if (ok) {
      if (!replying && !offline) {
        for (const item of sentItems) revokeIfBlob(item.previewUrl);
      }
    } else {
      // On failure the text, refs and attachments come back, so nothing prepared is lost.
      setText(value);
      if (sentRefs) setRefs(sentRefs);
      onAboutChange?.(sentAbout);
      setItems((prev) => [...sentItems, ...prev]);
    }
    field.current?.focus({ preventScroll: true });
  };

  const placeholder =
    placeholderOverride ??
    (instructTarget
      ? t('assistant.taskCard.instructPlaceholder')
      : offline
        ? t('chat.composer.placeholderOffline')
        : action.mode === 'stop'
          ? t('chat.composer.placeholderReplying')
          : t('assistant.placeholder'));

  const coarse = isCoarsePointer();

  return (
    <>
      <form
        ref={formRef}
        onSubmit={(event) => {
          event.preventDefault();
          if (action.mode === 'stop') return;
          void send();
        }}
        onDragOver={(event) => {
          if (offline || disabled || sending || !event.dataTransfer.types.includes('Files')) return;
          event.preventDefault();
          if (!dragging) setDragging(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          if (event.dataTransfer.files.length > 0) addFiles(event.dataTransfer.files);
        }}
        className={
          'relative flex min-w-0 flex-1 flex-col rounded-sheet border bg-surface-card p-1 transition-colors focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-accent ' +
          (dragging ? 'border-accent' : 'border-line') +
          (className ? ` ${className}` : '')
        }
      >
        {/* Portaled above the bottom dock so .qk-gutter-match (overflow: hidden) never clips the menu or @ / pickers. */}
        <Popover.Root
          open={Boolean(popoverMode && !instructTarget && !disabled)}
          modal={false}
          onOpenChange={(nextOpen, details) => {
            if (nextOpen) return;
            if (details.reason === 'outside-press') {
              const target = details.event?.target as Node | null;
              if (
                target &&
                (plusBtnRef.current?.contains(target) ||
                  (popoverMode !== 'menu' && formRef.current?.contains(target)))
              ) {
                details.cancel();
                return;
              }
            }
            if (details.reason === 'focus-out') {
              const related = (details.event as FocusEvent | undefined)
                ?.relatedTarget as Node | null;
              if (related && formRef.current?.contains(related)) {
                details.cancel();
                return;
              }
            }
            closePopover();
          }}
        >
          <Popover.Portal>
            <Popover.Positioner
              anchor={formRef}
              side="top"
              align="start"
              sideOffset={8}
              collisionPadding={12}
              className="z-50"
            >
              <Popover.Popup
                data-composer-popover=""
                initialFocus={false}
                finalFocus={false}
                aria-label={t('chat.composer.plusMenuLabel')}
                className={`flex max-h-80 w-[min(380px,var(--anchor-width),calc(100vw-24px))] flex-col overflow-hidden rounded-card border border-line bg-surface-card text-text-primary shadow-overlay outline-none ${popoverPopupMotionClass}`}
              >
                {renderedPopoverMode !== 'menu' && !typingTrigger && (
                  <div className="flex items-center gap-2 border-b border-line px-3 py-2">
                    <MagnifyingGlass aria-hidden size={16} className="shrink-0 text-text-muted" />
                    <input
                      ref={popoverSearchRef}
                      type="text"
                      value={popoverQuery}
                      placeholder={
                        renderedPopoverMode === 'project'
                          ? t('chat.refs.searchProject')
                          : t('chat.refs.searchSkill')
                      }
                      aria-label={
                        renderedPopoverMode === 'project'
                          ? t('chat.refs.searchProject')
                          : t('chat.refs.searchSkill')
                      }
                      onChange={(event) => {
                        setPopoverQuery(event.target.value);
                        setPopoverActive(0);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                          event.preventDefault();
                          closePopover();
                          field.current?.focus({ preventScroll: true });
                          return;
                        }
                        const len =
                          renderedPopoverMode === 'project'
                            ? flatProjectItems.length
                            : skillItems.length;
                        if (event.key === 'ArrowDown' && len > 0) {
                          event.preventDefault();
                          setPopoverActive((i) => (i + 1) % len);
                        } else if (event.key === 'ArrowUp' && len > 0) {
                          event.preventDefault();
                          setPopoverActive((i) => (i - 1 + len) % len);
                        } else if (event.key === 'Enter' && len > 0) {
                          event.preventDefault();
                          const idx = Math.min(popoverActive, len - 1);
                          if (renderedPopoverMode === 'project') {
                            pickProjectCandidate(flatProjectItems[idx]!);
                          } else {
                            pickSkillCandidate(skillItems[idx]!);
                          }
                        }
                      }}
                      className="min-w-0 flex-1 bg-transparent text-secondary text-text-primary placeholder:text-text-muted focus:outline-none"
                    />
                  </div>
                )}

                <div className="flex flex-col gap-0.5 overflow-y-auto p-1.5">
                  {renderedPopoverMode === 'menu' ? (
                    <>
                      <button
                        type="button"
                        disabled={!canAddMore}
                        onClick={() => {
                          closePopover();
                          fileInput.current?.click();
                        }}
                        className="flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-row px-2.5 py-2 text-left transition-colors hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <Paperclip aria-hidden size={16} className="shrink-0 text-text-secondary" />
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-body font-medium text-text-primary">
                            {t(
                              visionBlocked
                                ? 'chat.composer.menuAttachFileOnly'
                                : 'chat.composer.menuAttach',
                            )}
                          </span>
                          <span className="truncate text-caption text-text-muted">
                            {visionBlocked
                              ? t('chat.composer.menuAttachFileOnlyDesc')
                              : t('chat.composer.menuAttachDesc')}
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => openPicker('project')}
                        className="flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-row px-2.5 py-2 text-left transition-colors hover:bg-surface-sunken"
                      >
                        <Folder aria-hidden size={16} className="shrink-0 text-text-secondary" />
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-body font-medium text-text-primary">
                            {t('chat.composer.menuProject')}
                          </span>
                          <span className="truncate text-caption text-text-muted">
                            {t('chat.composer.menuProjectDesc')}
                          </span>
                        </span>
                        <span className="shrink-0 font-mono text-caption text-text-muted">@</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => openPicker('skill')}
                        className="flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-row px-2.5 py-2 text-left transition-colors hover:bg-surface-sunken"
                      >
                        <BookOpenText
                          aria-hidden
                          size={16}
                          className="shrink-0 text-text-secondary"
                        />
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-body font-medium text-text-primary">
                            {t('chat.composer.menuSkill')}
                          </span>
                          <span className="truncate text-caption text-text-muted">
                            {t('chat.composer.menuSkillDesc')}
                          </span>
                        </span>
                        <span className="shrink-0 font-mono text-caption text-text-muted">/</span>
                      </button>
                    </>
                  ) : renderedPopoverMode === 'project' ? (
                    flatProjectItems.length === 0 ? (
                      <p className="px-3 py-3 text-secondary text-text-muted">
                        {popoverQuery.trim()
                          ? t('chat.refs.noMatch')
                          : t('chat.refs.emptyProjects')}
                      </p>
                    ) : (
                      <>
                        {projectGroups.projects.length > 0 && (
                          <span className="px-2.5 pt-1.5 pb-0.5 text-caption font-medium text-text-muted">
                            {t('chat.refs.groupProjects')}
                          </span>
                        )}
                        {projectGroups.projects.map((item, idx) => {
                          const selected =
                            refs.project?.kind === item.kind && refs.project.id === item.id;
                          const active =
                            idx === Math.min(popoverActive, flatProjectItems.length - 1);
                          return (
                            <button
                              key={`${item.kind}:${item.id}`}
                              type="button"
                              onMouseDown={(event) => event.preventDefault()}
                              onMouseEnter={() => setPopoverActive(idx)}
                              onClick={() => pickProjectCandidate(item)}
                              className={
                                'flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-row px-2.5 py-2 text-left transition-colors ' +
                                (active ? 'bg-surface-sunken' : 'hover:bg-surface-sunken')
                              }
                            >
                              <Folder
                                aria-hidden
                                size={16}
                                className="shrink-0 text-text-secondary"
                              />
                              <span className="flex min-w-0 flex-1 flex-col">
                                <span className="truncate text-body font-medium text-text-primary">
                                  {item.name}
                                </span>
                                <span className="truncate text-caption text-text-muted">
                                  {item.description}
                                </span>
                              </span>
                              {selected && (
                                <Check aria-hidden size={16} className="shrink-0 text-accent" />
                              )}
                            </button>
                          );
                        })}
                        {projectGroups.repositories.length > 0 && (
                          <span className="px-2.5 pt-2 pb-0.5 text-caption font-medium text-text-muted">
                            {t('chat.refs.groupCachedRepos')}
                          </span>
                        )}
                        {projectGroups.repositories.map((item, rIdx) => {
                          const idx = projectGroups.projects.length + rIdx;
                          const selected =
                            refs.project?.kind === item.kind && refs.project.id === item.id;
                          const active =
                            idx === Math.min(popoverActive, flatProjectItems.length - 1);
                          return (
                            <button
                              key={`${item.kind}:${item.id}`}
                              type="button"
                              onMouseDown={(event) => event.preventDefault()}
                              onMouseEnter={() => setPopoverActive(idx)}
                              onClick={() => pickProjectCandidate(item)}
                              className={
                                'flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-row px-2.5 py-2 text-left transition-colors ' +
                                (active ? 'bg-surface-sunken' : 'hover:bg-surface-sunken')
                              }
                            >
                              <GitBranch
                                aria-hidden
                                size={16}
                                className="shrink-0 text-text-secondary"
                              />
                              <span className="flex min-w-0 flex-1 flex-col">
                                <span className="truncate font-mono text-body font-medium text-text-primary">
                                  {item.name}
                                </span>
                                <span className="truncate text-caption text-text-muted">
                                  {item.description}
                                </span>
                              </span>
                              {selected && (
                                <Check aria-hidden size={16} className="shrink-0 text-accent" />
                              )}
                            </button>
                          );
                        })}
                      </>
                    )
                  ) : skillItems.length === 0 ? (
                    <p className="px-3 py-3 text-secondary text-text-muted">
                      {popoverQuery.trim() ? t('chat.refs.noMatch') : t('chat.refs.emptySkills')}
                    </p>
                  ) : (
                    <>
                      <span className="px-2.5 pt-1.5 pb-0.5 text-caption font-medium text-text-muted">
                        {t('chat.refs.groupSkills')}
                      </span>
                      {skillItems.map((skill, idx) => {
                        const selected = Boolean(refs.skills?.some((s) => s.id === skill.id));
                        const active = idx === Math.min(popoverActive, skillItems.length - 1);
                        return (
                          <button
                            key={skill.id}
                            type="button"
                            onMouseDown={(event) => event.preventDefault()}
                            onMouseEnter={() => setPopoverActive(idx)}
                            onClick={() => pickSkillCandidate(skill)}
                            className={
                              'flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-row px-2.5 py-2 text-left transition-colors ' +
                              (active ? 'bg-surface-sunken' : 'hover:bg-surface-sunken')
                            }
                          >
                            <BookOpenText
                              aria-hidden
                              size={16}
                              className="shrink-0 text-text-secondary"
                            />
                            <span className="flex min-w-0 flex-1 flex-col">
                              <span className="truncate font-mono text-body font-medium text-text-primary">
                                {skill.name}
                              </span>
                              <span className="truncate text-caption text-text-muted">
                                {skill.description}
                              </span>
                            </span>
                            {skill.hasScripts && (
                              <span className="shrink-0 rounded-mark bg-surface-sunken px-1.5 py-0.5 text-caption text-text-secondary">
                                {t('chat.refs.skillScriptTag')}
                              </span>
                            )}
                            {selected && (
                              <Check aria-hidden size={16} className="shrink-0 text-accent" />
                            )}
                          </button>
                        );
                      })}
                    </>
                  )}
                </div>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
        {dragging && (
          <p className="px-3 pt-1 text-caption text-accent">{t('assistant.dropImages')}</p>
        )}
        {instructTarget && (
          <div className="flex min-h-11 min-w-0 items-center gap-2 pl-3 text-secondary text-text-secondary">
            <ArrowBendUpRight aria-hidden size={16} className="shrink-0 text-accent" />
            <span className="min-w-0 flex-1 truncate">
              {t('assistant.taskCard.instructMode', { title: instructTarget.title })}
            </span>
            <button
              type="button"
              onClick={settle.guard(() => {
                settle.moved();
                onClearInstruct?.();
              })}
              aria-label={t('assistant.taskCard.clearInstruct')}
              title={t('assistant.taskCard.clearInstruct')}
              className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-card hover:text-text-primary"
            >
              <X aria-hidden size={16} />
            </button>
          </div>
        )}
        {!instructTarget && about && (
          <div className="flex min-h-11 min-w-0 items-center gap-2 pl-3 text-secondary text-text-secondary">
            {about.kind === 'message' ? (
              <ArrowBendUpLeft aria-hidden size={16} className="shrink-0" />
            ) : (
              <LinkSimple aria-hidden size={16} className="shrink-0" />
            )}
            <span className="min-w-0 flex-1 truncate">
              {about.kind === 'message'
                ? about.title
                : t('assistant.about', { title: about.title })}
            </span>
            <button
              type="button"
              onClick={settle.guard(() => {
                settle.moved();
                onAboutChange?.(undefined);
              })}
              aria-label={
                about.kind === 'message' ? t('assistant.replyRemove') : t('assistant.aboutRemove')
              }
              title={
                about.kind === 'message' ? t('assistant.replyRemove') : t('assistant.aboutRemove')
              }
              className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
            >
              <X aria-hidden size={16} />
            </button>
          </div>
        )}
        {!instructTarget && hasChatRefs(refs) && (
          <div
            aria-label={t('chat.refs.label')}
            className="flex flex-wrap items-center gap-1.5 px-2 pt-1.5 pb-1"
          >
            {refs.project && (
              <span className="inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-full border border-line bg-surface-sunken pr-1 pl-2.5 text-secondary text-text-primary">
                {refs.project.kind === 'project' ? (
                  <Folder aria-hidden size={14} className="shrink-0 text-text-secondary" />
                ) : (
                  <GitBranch aria-hidden size={14} className="shrink-0 text-text-secondary" />
                )}
                <span className="shrink-0 text-caption text-text-muted">
                  {refs.project.kind === 'project'
                    ? t('chat.refs.projectKind')
                    : t('chat.refs.repoKind')}
                </span>
                <span className="min-w-0 truncate">{refs.project.name}</span>
                <button
                  type="button"
                  onClick={() =>
                    setRefs((prev) => (prev.skills?.length ? { skills: prev.skills } : {}))
                  }
                  aria-label={t('chat.refs.removeProject')}
                  title={t('chat.refs.removeProject')}
                  className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-text-muted transition-colors hover:bg-line hover:text-text-primary"
                >
                  <X aria-hidden size={14} />
                </button>
              </span>
            )}
            {(refs.skills ?? []).map((skill) => (
              <span
                key={skill.id}
                className="inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-full border border-line bg-surface-sunken pr-1 pl-2.5 text-secondary text-text-primary"
              >
                <BookOpenText aria-hidden size={14} className="shrink-0 text-text-secondary" />
                <span className="shrink-0 text-caption text-text-muted">
                  {t('chat.refs.skillKind')}
                </span>
                <span className="min-w-0 truncate font-mono text-caption">{skill.name}</span>
                <button
                  type="button"
                  onClick={() =>
                    setRefs((prev) => {
                      const next = (prev.skills ?? []).filter((s) => s.id !== skill.id);
                      return {
                        ...(prev.project ? { project: prev.project } : {}),
                        ...(next.length > 0 ? { skills: next } : {}),
                      };
                    })
                  }
                  aria-label={t('chat.refs.removeSkill', { name: skill.name })}
                  title={t('chat.refs.removeSkill', { name: skill.name })}
                  className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-text-muted transition-colors hover:bg-line hover:text-text-primary"
                >
                  <X aria-hidden size={14} />
                </button>
              </span>
            ))}
          </div>
        )}
        {items.length > 0 && (
          <ul className="flex flex-wrap gap-2 px-2 pt-1">
            {items.map((item) => (
              <li
                key={item.key}
                className={
                  'flex items-center gap-1 rounded-row border bg-surface-card p-1 ' +
                  (item.status === 'error' ? 'border-status-failed' : 'border-line')
                }
              >
                {item.kind === 'image' && item.previewUrl ? (
                  <button
                    type="button"
                    onClick={() => handlePreview(item.previewUrl!)}
                    aria-label={
                      item.status === 'uploading'
                        ? t('assistant.imageUploading')
                        : t('assistant.imagePreview')
                    }
                    className="relative flex size-11 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-mark bg-surface-sunken"
                  >
                    <img
                      src={item.previewUrl}
                      alt={t('assistant.imageAlt')}
                      className={
                        'size-full object-cover ' +
                        (item.status === 'uploading' ? 'opacity-50' : '')
                      }
                    />
                    {item.status === 'uploading' && (
                      <span
                        aria-hidden
                        className="qk-working-ring absolute size-4 rounded-full border-2 border-accent"
                      />
                    )}
                  </button>
                ) : (
                  <span
                    aria-label={
                      item.status === 'uploading' ? t('assistant.fileUploading') : undefined
                    }
                    className="flex min-h-11 items-center gap-2 pl-2 text-secondary text-text-primary"
                  >
                    {item.status === 'uploading' ? (
                      <WorkingRing size="md" tone="accent" />
                    ) : (
                      <FileText aria-hidden size={16} className="shrink-0 text-text-secondary" />
                    )}
                    <span className="max-w-40 truncate font-mono text-caption">
                      {item.filename}
                    </span>
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => removeItem(item.key)}
                  aria-label={t('assistant.removeImage')}
                  title={t('assistant.removeImage')}
                  className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-button text-text-muted transition-colors hover:bg-surface-sunken hover:text-text-primary"
                >
                  <X aria-hidden size={16} />
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="flex items-end">
          <input
            ref={fileInput}
            type="file"
            accept={visionBlocked ? ACCEPTED_FILE_ACCEPT : ACCEPTED_CHAT_ATTACHMENTS}
            multiple
            hidden
            onChange={(event) => {
              if (event.target.files) addFiles(event.target.files);
              event.target.value = '';
            }}
          />
          {instructTarget ? (
            <button
              type="button"
              disabled={!canAddMore}
              onClick={() => fileInput.current?.click()}
              aria-label={visionBlocked ? t('assistant.attachFileOnly') : t('assistant.attachFile')}
              title={
                visionBlocked ? t('assistant.attachFileOnlyHint') : t('assistant.attachFileHint')
              }
              className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Paperclip aria-hidden size={20} />
            </button>
          ) : (
            <button
              ref={plusBtnRef}
              type="button"
              disabled={disabled || sending}
              aria-expanded={popoverMode !== null}
              aria-label={t('chat.composer.plusAria')}
              title={t('chat.composer.plusAria')}
              onClick={() => {
                if (popoverMode) closePopover();
                else openPicker('menu');
              }}
              className={
                'flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-40 ' +
                (popoverMode
                  ? 'bg-surface-sunken text-text-primary'
                  : 'text-text-secondary hover:bg-surface-sunken hover:text-text-primary')
              }
            >
              <Plus aria-hidden size={20} />
            </button>
          )}
          <label htmlFor={inputId} className="sr-only">
            {placeholder}
          </label>
          <textarea
            id={inputId}
            ref={field}
            value={text}
            disabled={disabled || sending}
            rows={1}
            maxLength={8000}
            enterKeyHint={coarse ? 'enter' : 'send'}
            placeholder={placeholder}
            style={{ height: `${fieldHeight}px`, overflowY: fieldOverflow }}
            onChange={(event) => {
              const nextVal = event.target.value;
              setText(nextVal);
              fitTextarea(event.target);
              if (!instructTarget && !disabled) {
                const pos = event.target.selectionStart ?? nextVal.length;
                const trigger = detectComposerTrigger(nextVal, pos);
                if (trigger) {
                  openPicker(trigger.kind, trigger);
                } else if (typingTrigger) {
                  closePopover();
                }
              }
            }}
            onCompositionEnd={(event) => {
              lastCompositionEndRef.current = event.timeStamp;
            }}
            onPaste={(event) => {
              if (disabled || sending) return;
              const pasted = Array.from(event.clipboardData.items)
                .filter((item) => item.kind === 'file')
                .map((item) => item.getAsFile())
                .filter((file): file is File => file !== null);
              if (pasted.length > 0) {
                event.preventDefault();
                addFiles(pasted);
              }
            }}
            onKeyDown={(event) => {
              if (popoverMode && popoverMode !== 'menu' && !event.nativeEvent.isComposing) {
                const len = popoverMode === 'project' ? flatProjectItems.length : skillItems.length;
                if (event.key === 'Escape') {
                  event.preventDefault();
                  closePopover();
                  return;
                }
                if (event.key === 'ArrowDown' && len > 0) {
                  event.preventDefault();
                  setPopoverActive((i) => (i + 1) % len);
                  return;
                }
                if (event.key === 'ArrowUp' && len > 0) {
                  event.preventDefault();
                  setPopoverActive((i) => (i - 1 + len) % len);
                  return;
                }
                if ((event.key === 'Enter' || event.key === 'Tab') && len > 0) {
                  event.preventDefault();
                  const idx = Math.min(popoverActive, len - 1);
                  if (popoverMode === 'project') pickProjectCandidate(flatProjectItems[idx]!);
                  else pickSkillCandidate(skillItems[idx]!);
                  return;
                }
              }
              if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                if (popoverMode) {
                  event.preventDefault();
                  closePopover();
                  return;
                }
                if (instructTarget) {
                  event.preventDefault();
                  onClearInstruct?.();
                  return;
                }
                if (about) {
                  event.preventDefault();
                  onAboutChange?.(undefined);
                  return;
                }
              }
              if (event.key !== 'Enter' || event.shiftKey) return;
              // While generating, keep Enter for draft newlines so the single button stays unambiguous Stop.
              if (action.mode === 'stop') return;
              // On touch/phone keyboards, Enter inserts a newline (Today redesign §5.4).
              if (isCoarsePointer()) return;
              // IME-safe Enter-to-submit across Chrome, Firefox and Safari.
              if (
                event.nativeEvent.isComposing ||
                event.keyCode === 229 ||
                (lastCompositionEndRef.current !== null &&
                  Math.abs(event.timeStamp - lastCompositionEndRef.current) < 50)
              ) {
                return;
              }
              event.preventDefault();
              void send();
            }}
            className={
              'min-h-11 max-h-41 min-w-0 flex-1 resize-none rounded-card bg-transparent px-3 pt-2.5 pb-2 text-heading leading-normal text-text-primary placeholder:text-text-muted focus:outline-none disabled:opacity-60 ' +
              (text.length === 0
                ? 'overflow-hidden whitespace-nowrap text-ellipsis'
                : '[field-sizing:content]')
            }
          />
          <button
            type={action.mode === 'stop' ? 'button' : 'submit'}
            disabled={action.disabled}
            onClick={action.mode === 'stop' ? onStop : undefined}
            data-composer-action={action.mode}
            data-composer-icon={action.icon}
            aria-busy={instructing || sending || undefined}
            aria-label={action.label}
            title={action.label}
            className={
              'flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors disabled:cursor-default ' +
              (action.mode === 'stop'
                ? 'bg-text-primary text-surface-card hover:opacity-90'
                : !action.disabled
                  ? 'bg-accent text-accent-on hover:opacity-90'
                  : 'bg-transparent text-text-muted')
            }
          >
            {instructing || sending ? (
              <WorkingRing size="sm" tone="accent" />
            ) : action.icon === 'square' ? (
              <Stop weight="fill" aria-hidden size={16} />
            ) : (
              <ArrowUp aria-hidden size={20} />
            )}
          </button>
        </div>
      </form>
      {!onPreview && (
        <ImagePreviewDialog
          src={internalPreviewSrc}
          alt={t('assistant.imageAlt')}
          onClose={() => setInternalPreviewSrc(undefined)}
        />
      )}
    </>
  );
}
