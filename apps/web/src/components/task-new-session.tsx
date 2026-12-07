// Direct "+ 新会话" task session launcher (PRODUCT 3.2, DESIGN 2, 4):
// Lets the user pick a workspace target (standalone, local git mount, project, or GitHub repo),
// mandate, runtime/model/thinking, attach files, and launch a live single-session task directly.
import { createTask, uploadAttachment, type NeedsYouState } from '@quokka/client-core';
import type { ChatAttachment, NewTask, Task, TaskMandate } from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  ArrowUp,
  FileText,
  FolderSimple,
  GitBranch,
  LockSimple,
  Paperclip,
  Terminal,
  X,
} from '@phosphor-icons/react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ACCEPTED_CHAT_ATTACHMENTS,
  isImageChatAttachment,
  MAX_ATTACHMENTS,
  normalizeImageMime,
  prepareAttachmentForUpload,
} from '../lib/image.ts';
import { BrandMark } from './brand-mark.tsx';
import { TaskCockpitModelPicker } from './task-session-blocks.tsx';
import { Alert, BackLink, ImagePreviewDialog, WorkingRing } from './ui.tsx';

type PendingAttachment = {
  key: number;
  kind: 'image' | 'file';
  filename: string;
  previewUrl?: string;
  status: 'uploading' | 'ready' | 'error';
  attachment?: ChatAttachment;
};

const TARGET_STANDALONE = 'standalone';
const TARGET_GITHUB = 'github';

function deriveTaskTitle(prompt: string): string {
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return t('tasks.newSession');
  const cleaned = firstLine.replace(/^#{1,6}\s+/, '').trim();
  const chars = Array.from(cleaned);
  return chars.length > 60 ? `${chars.slice(0, 59).join('').trimEnd()}…` : cleaned;
}

export function NewTaskSessionView({
  state,
  inSplit = false,
  onCreated,
}: {
  state: NeedsYouState;
  inSplit?: boolean;
  onCreated: (task: Task) => void;
}) {
  const workers = state.settings?.workers;
  const availableRuntimes = useMemo(
    () => (workers?.runtimes ?? []).filter((w) => !w.unavailable),
    [workers],
  );
  const gitMounts = useMemo(
    () => (state.settings?.mounts ?? []).filter((m) => m.mode === 'git-worktree' && m.available),
    [state.settings?.mounts],
  );
  const projects = useMemo(() => state.settings?.projects ?? [], [state.settings?.projects]);

  const [target, setTarget] = useState<string>(TARGET_STANDALONE);
  const [githubRepo, setGithubRepo] = useState('');
  const [mandate, setMandate] = useState<TaskMandate>('workspace-write');
  const [runtime, setRuntime] = useState<string>(
    () => workers?.runtime ?? availableRuntimes[0]?.name ?? 'codex',
  );
  const [model, setModel] = useState<string | undefined>();
  const [thinking, setThinking] = useState<string | undefined>();
  const [prompt, setPrompt] = useState('');
  const [items, setItems] = useState<PendingAttachment[]>([]);
  const [previewSrc, setPreviewSrc] = useState<string | undefined>();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const targetId = useId();
  const githubId = useId();
  const mandateId = useId();
  const runtimeId = useId();
  const promptId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const keyCounter = useRef(0);
  const itemsRef = useRef<PendingAttachment[]>(items);
  itemsRef.current = items;

  useEffect(() => {
    if (workers?.runtime && !availableRuntimes.some((w) => w.name === runtime)) {
      setRuntime(workers.runtime);
    }
  }, [workers?.runtime, availableRuntimes, runtime]);

  useEffect(() => {
    setModel(undefined);
    setThinking(undefined);
  }, [runtime]);

  useEffect(() => {
    return () => {
      for (const item of itemsRef.current) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    };
  }, []);

  const offline = state.connection !== 'live';
  const uploading = items.some((item) => item.status === 'uploading');
  const readyItems = items.filter(
    (item): item is PendingAttachment & { attachment: ChatAttachment } =>
      item.status === 'ready' && item.attachment !== undefined,
  );
  const needsGithubInput = target === TARGET_GITHUB;
  const hasValidTarget = !needsGithubInput || /^[\w.-]+\/[\w.-]+$/.test(githubRepo.trim());
  const ready =
    !offline &&
    !submitting &&
    !uploading &&
    hasValidTarget &&
    (prompt.trim().length > 0 || readyItems.length > 0);

  const selectedRuntimeInfo = workers?.runtimes.find((w) => w.name === runtime);

  const boundaryNote =
    mandate === 'readonly-compute'
      ? t('tasks.newSessionBoundaryCompute')
      : mandate === 'readonly-inspect'
        ? t('tasks.newSessionBoundaryInspect')
        : t('tasks.newSessionBoundaryWrite');

  const addFiles = (list: FileList | File[]) => {
    if (offline || submitting) return;
    const picked = Array.from(list);
    if (picked.length === 0) return;
    const slots = MAX_ATTACHMENTS - itemsRef.current.length;
    if (slots <= 0) {
      setError(t('assistant.tooManyAttachments', { max: MAX_ATTACHMENTS }));
      return;
    }
    setError(undefined);
    for (const file of picked.slice(0, slots)) {
      const key = ++keyCounter.current;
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
            setItems((prev) =>
              prev.map((item) => (item.key === key ? { ...item, status: 'error' } : item)),
            );
            setError(uploaded.message ?? t('assistant.imageUploadFailed'));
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
        } catch {
          setItems((prev) =>
            prev.map((item) => (item.key === key ? { ...item, status: 'error' } : item)),
          );
          setError(t('assistant.imageUploadFailed'));
        }
      })();
    }
  };

  const removeItem = (key: number) => {
    setItems((prev) => {
      const targetItem = prev.find((item) => item.key === key);
      if (targetItem?.previewUrl) URL.revokeObjectURL(targetItem.previewUrl);
      return prev.filter((item) => item.key !== key);
    });
  };

  const submit = async () => {
    if (!ready) return;
    const goalText = prompt.trim();
    const attachmentIds = readyItems.map((item) => item.attachment.id);
    const effectiveGoal =
      goalText ||
      t('assistant.attachmentCount', {
        count: readyItems.length,
      });

    const payload: NewTask = {
      title: deriveTaskTitle(effectiveGoal),
      goal: effectiveGoal,
      mandate,
      ...(runtime ? { runtime } : {}),
      ...(model ? { model } : {}),
      ...(thinking ? { thinking } : {}),
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    };

    if (target.startsWith('project:')) {
      payload.project = target.slice('project:'.length);
    } else if (target.startsWith('mount:')) {
      payload.repository = target.slice('mount:'.length);
    } else if (target === TARGET_GITHUB) {
      payload.repository = githubRepo.trim();
    }

    setSubmitting(true);
    setError(undefined);
    const res = await createTask(payload);
    setSubmitting(false);
    if (!res.ok) {
      setError(
        res.status === 0
          ? t('task.instruct.offline')
          : (res.message ?? t('task.session.noAvailableTarget')),
      );
      return;
    }
    for (const item of readyItems) {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    }
    setPrompt('');
    setItems([]);
    onCreated(res.value);
  };

  const examples = [
    t('tasks.newSessionExample1'),
    t('tasks.newSessionExample2'),
    t('tasks.newSessionExample3'),
  ];

  return (
    <div className="qk-gutter flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto bg-surface-page">
      <div className="mx-auto flex w-full max-w-(--qk-reading-width) flex-1 flex-col justify-center gap-6 px-4 py-6 pb-[calc(env(safe-area-inset-bottom)+72px)] tablet:px-8 tablet:py-10">
        {!inSplit && (
          <div className="self-start">
            <BackLink from="tasks" hasHistory />
          </div>
        )}

        <header className="flex flex-col items-start gap-3">
          <BrandMark size={36} />
          <div className="flex flex-col gap-1">
            <h1 className="text-display font-semibold text-text-primary">
              {t('tasks.newSessionTitle')}
            </h1>
            <p className="text-secondary text-text-secondary">{t('tasks.newSessionSubtitle')}</p>
          </div>
        </header>

        <Alert message={error} />

        {/* Target, Mandate, and Runtime controls */}
        <section
          aria-label={t('tasks.newSessionTitle')}
          className="grid grid-cols-1 gap-3 rounded-card border border-line bg-surface-card p-4 tablet:grid-cols-3"
        >
          <div className="flex min-w-0 flex-col gap-1.5">
            <label
              htmlFor={targetId}
              className="inline-flex items-center gap-1.5 text-caption font-medium text-text-muted"
            >
              <FolderSimple aria-hidden size={14} />
              {t('tasks.newSessionTargetLabel')}
            </label>
            <select
              id={targetId}
              value={target}
              disabled={submitting}
              onChange={(event) => setTarget(event.target.value)}
              className="min-h-10 w-full rounded-row border border-line bg-surface-page px-3 text-secondary text-text-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
            >
              <option value={TARGET_STANDALONE}>{t('tasks.newSessionTargetStandalone')}</option>
              {projects.map((proj) => (
                <option key={proj.id} value={`project:${proj.name}`}>
                  {t('tasks.newSessionTargetProject', {
                    name: proj.name,
                    count: proj.repositories.length,
                  })}
                </option>
              ))}
              {gitMounts.map((mount) => (
                <option key={mount.alias} value={`mount:${mount.alias}`}>
                  {t('tasks.newSessionTargetLocalRepo', { alias: mount.alias })}
                </option>
              ))}
              <option value={TARGET_GITHUB}>{t('tasks.newSessionTargetGithubRepo')}</option>
            </select>
          </div>

          <div className="flex min-w-0 flex-col gap-1.5">
            <label
              htmlFor={mandateId}
              className="inline-flex items-center gap-1.5 text-caption font-medium text-text-muted"
            >
              <GitBranch aria-hidden size={14} />
              {t('tasks.newSessionMandateLabel')}
            </label>
            <select
              id={mandateId}
              value={mandate}
              disabled={submitting}
              onChange={(event) => setMandate(event.target.value as TaskMandate)}
              className="min-h-10 w-full rounded-row border border-line bg-surface-page px-3 text-secondary text-text-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
            >
              <option value="workspace-write">{t('tasks.newSessionMandateWrite')}</option>
              <option value="readonly-inspect">{t('tasks.newSessionMandateInspect')}</option>
              <option value="readonly-compute">{t('tasks.newSessionMandateCompute')}</option>
            </select>
          </div>

          <div className="flex min-w-0 flex-col gap-1.5">
            <label
              htmlFor={runtimeId}
              className="inline-flex items-center gap-1.5 text-caption font-medium text-text-muted"
            >
              <Terminal aria-hidden size={14} />
              {t('tasks.newSessionRuntimeLabel')}
            </label>
            <select
              id={runtimeId}
              value={runtime}
              disabled={submitting}
              onChange={(event) => setRuntime(event.target.value)}
              className="min-h-10 w-full rounded-row border border-line bg-surface-page px-3 font-mono text-secondary text-text-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
            >
              {availableRuntimes.length > 0 ? (
                availableRuntimes.map((w) => (
                  <option key={w.name} value={w.name}>
                    {w.name}
                  </option>
                ))
              ) : (
                <option value={runtime}>{runtime}</option>
              )}
            </select>
          </div>

          {needsGithubInput && (
            <div className="flex min-w-0 flex-col gap-1.5 tablet:col-span-3">
              <label htmlFor={githubId} className="text-caption font-medium text-text-muted">
                {t('tasks.newSessionTargetGithubRepo')}
              </label>
              <input
                id={githubId}
                type="text"
                value={githubRepo}
                disabled={submitting}
                onChange={(event) => setGithubRepo(event.target.value)}
                placeholder={t('tasks.newSessionGithubPlaceholder')}
                className="min-h-10 w-full rounded-row border border-line bg-surface-page px-3 font-mono text-secondary text-text-primary placeholder:text-text-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
              />
            </div>
          )}
        </section>

        {/* Direct Session Composer with Cockpit Footer */}
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
          className="flex flex-col rounded-sheet border border-line bg-surface-card p-2 transition-colors focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-accent"
        >
          {items.length > 0 && (
            <ul className="flex flex-wrap gap-2 px-2 pt-1 pb-2">
              {items.map((item) => (
                <li
                  key={item.key}
                  className={
                    'flex items-center gap-1 rounded-row border bg-surface-page p-1 ' +
                    (item.status === 'error' ? 'border-status-failed' : 'border-line')
                  }
                >
                  {item.kind === 'image' && item.previewUrl ? (
                    <button
                      type="button"
                      onClick={() => setPreviewSrc(item.previewUrl)}
                      aria-label={t('assistant.imagePreview')}
                      title={t('assistant.imagePreview')}
                      className="relative flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-mark bg-surface-sunken"
                    >
                      <img
                        src={item.previewUrl}
                        alt={t('assistant.imageAlt')}
                        className="size-full object-cover"
                      />
                    </button>
                  ) : (
                    <span className="flex min-h-9 items-center gap-2 pl-2 text-caption text-text-primary">
                      {item.status === 'uploading' ? (
                        <WorkingRing size="xs" tone="accent" />
                      ) : (
                        <FileText aria-hidden size={14} className="shrink-0 text-text-secondary" />
                      )}
                      <span className="max-w-40 truncate font-mono">{item.filename}</span>
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => removeItem(item.key)}
                    aria-label={t('assistant.removeImage')}
                    title={t('assistant.removeImage')}
                    className="flex size-9 shrink-0 items-center justify-center rounded-button text-text-muted hover:bg-surface-sunken hover:text-text-primary"
                  >
                    <X aria-hidden size={14} />
                  </button>
                </li>
              ))}
            </ul>
          )}

          <label htmlFor={promptId} className="sr-only">
            {t('tasks.newSessionPromptPlaceholder')}
          </label>
          <textarea
            ref={textareaRef}
            id={promptId}
            value={prompt}
            rows={3}
            maxLength={8000}
            disabled={submitting || offline}
            placeholder={t('tasks.newSessionPromptPlaceholder')}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                event.preventDefault();
                void submit();
              }
            }}
            className="max-h-48 min-h-20 w-full resize-none bg-transparent px-3 py-2 text-body [field-sizing:content] text-text-primary placeholder:text-text-muted focus:outline-none disabled:opacity-60"
          />

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/60 px-1 pt-2">
            <div className="flex min-w-0 flex-wrap items-center gap-1">
              <input
                ref={fileInputRef}
                type="file"
                accept={ACCEPTED_CHAT_ATTACHMENTS}
                multiple
                hidden
                onChange={(event) => {
                  if (event.target.files) addFiles(event.target.files);
                  event.target.value = '';
                }}
              />
              <button
                type="button"
                disabled={offline || submitting || items.length >= MAX_ATTACHMENTS}
                onClick={() => fileInputRef.current?.click()}
                aria-label={t('assistant.attachFile')}
                title={t('assistant.attachFileHint')}
                className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary disabled:opacity-40"
              >
                <Paperclip aria-hidden size={18} />
              </button>
              <TaskCockpitModelPicker
                task={{
                  runtime,
                  ...(selectedRuntimeInfo?.model ? { model: selectedRuntimeInfo.model } : {}),
                  ...(selectedRuntimeInfo?.thinking
                    ? { thinking: selectedRuntimeInfo.thinking }
                    : {}),
                }}
                selectedModel={model}
                selectedThinking={thinking}
                disabled={submitting}
                onChange={(next) => {
                  setModel(next.model);
                  setThinking(next.thinking);
                }}
              />
            </div>

            <div className="flex items-center gap-3">
              <span className="hidden items-center gap-1 text-caption text-text-muted tablet:inline-flex">
                <LockSimple aria-hidden size={12} />
                {boundaryNote}
              </span>
              <button
                type="submit"
                disabled={!ready}
                aria-busy={submitting || undefined}
                aria-label={submitting ? t('tasks.newSessionStarting') : t('tasks.newSessionStart')}
                className={
                  'inline-flex min-h-10 cursor-pointer items-center gap-1.5 rounded-full px-4 text-secondary font-semibold transition-colors disabled:cursor-default ' +
                  (ready
                    ? 'bg-accent text-accent-on hover:opacity-90'
                    : 'bg-surface-sunken text-text-muted')
                }
              >
                {submitting ? (
                  <WorkingRing size="xs" tone="accent" />
                ) : (
                  <ArrowUp aria-hidden size={16} />
                )}
                <span>{t(submitting ? 'tasks.newSessionStarting' : 'tasks.newSessionStart')}</span>
              </button>
            </div>
          </div>
        </form>

        {/* Quiet starter chips */}
        <div className="flex flex-wrap gap-2">
          {examples.map((ex, idx) => (
            <button
              key={idx}
              type="button"
              disabled={submitting}
              onClick={() => {
                setPrompt(ex);
                textareaRef.current?.focus();
              }}
              className="min-h-9 cursor-pointer rounded-card border border-line bg-surface-card px-3 py-1.5 text-left text-caption text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
            >
              {ex}
            </button>
          ))}
        </div>
      </div>

      <ImagePreviewDialog
        src={previewSrc}
        alt={t('assistant.imageAlt')}
        onClose={() => setPreviewSrc(undefined)}
      />
    </div>
  );
}
