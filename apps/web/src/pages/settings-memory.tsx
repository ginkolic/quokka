// Settings -> Memory (DESIGN 1.1, 2, 5, 6, 7, 8, 9, 10, 12, 13, 14): view path-scoped L0/L1
// long-term memory, inspect source refs, edit inline, promote candidates, delete nodes, toggle
// automatic Dreaming, and trigger manual consolidation.
import {
  buildManualMemoryUri,
  createMemory,
  deleteMemory,
  memoryDisplayLabel,
  memoryView,
  requestChatJump,
  runMemoryDream,
  setMemoryDreamConfig,
  updateMemory,
  type ManualMemoryKind,
} from '@quokka/client-core';
import type { DreamRun, MemoryNode, MemorySourceRef, MemoryView } from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  Archive,
  ArrowCounterClockwise,
  Brain,
  CaretDown,
  Check,
  CheckCircle,
  Clock,
  PencilSimple,
  Plus,
  Sparkle,
  Trash,
  XCircle,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { SkeletonRows } from '../components/parts.tsx';
import {
  Alert,
  Button,
  cardClass,
  CollapsibleText,
  ConfirmDialog,
  fieldClass,
  LiveElapsed,
  MetaLine,
  noteClass,
  Switch,
  WorkingRing,
} from '../components/ui.tsx';
import { onLinkClick, openedFrom, settingsPath, taskPath } from '../lib/router.ts';
import { dayAndTime } from '../lib/time.ts';
import { ProactivitySection } from './settings-proactivity.tsx';

type ApiResult = { ok: true } | { ok: false; status: number; message?: string };
const errorOf = (res: ApiResult, fallback: string = t('settings.failed')) =>
  res.ok ? undefined : res.status === 0 ? t('needsYou.actOffline') : (res.message ?? fallback);

const ORIGIN_KEYS = {
  explicit: 'settings.memory.origin.explicit',
  dream: 'settings.memory.origin.dream',
  task: 'settings.memory.origin.task',
  approval: 'settings.memory.origin.approval',
} as const;

const RUN_STATUS_KEYS = {
  done: 'settings.memory.runStatus.done',
  running: 'settings.memory.runStatus.running',
  skipped: 'settings.memory.runStatus.skipped',
  failed: 'settings.memory.runStatus.failed',
} as const;

const ADD_KINDS: readonly ManualMemoryKind[] = ['user', 'repo', 'project', 'topic'];

const ADD_KIND_LABELS = {
  user: 'settings.memory.addKind.user',
  repo: 'settings.memory.addKind.repo',
  project: 'settings.memory.addKind.project',
  topic: 'settings.memory.addKind.topic',
} as const;

function SourceRefChip({ source }: { source: MemorySourceRef }) {
  const href =
    source.kind === 'task'
      ? taskPath(source.id)
      : source.kind === 'chat'
        ? '/'
        : settingsPath('audit');
  const label =
    source.kind === 'task'
      ? t('settings.memory.source.task', { id: source.id.slice(0, 8) })
      : source.kind === 'chat'
        ? t('settings.memory.source.chat', { id: source.id })
        : t('settings.memory.source.approval', { id: source.id.slice(0, 8) });
  return (
    <a
      href={href}
      onClick={(event) => {
        if (source.kind === 'chat') {
          const msgId = Number(source.id);
          if (Number.isInteger(msgId) && msgId > 0) requestChatJump(msgId);
        }
        onLinkClick(href, source.kind === 'approval' ? openedFrom() : 'settings')(event);
      }}
      className="inline-flex min-h-11 items-center rounded-mark bg-surface-sunken px-3 font-mono text-caption text-accent hover:underline"
    >
      {label}
    </a>
  );
}

function MemoryRow({
  node,
  now,
  onUpdated,
  onArchived,
  onDeleted,
}: {
  node: MemoryNode;
  now: number;
  onUpdated: (next: MemoryNode) => void;
  onArchived?: ((node: MemoryNode) => void) | undefined;
  onDeleted: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [abstract, setAbstract] = useState(node.abstract);
  const [overview, setOverview] = useState(node.overview);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const abstractId = useId();
  const overviewId = useId();

  useEffect(() => {
    setAbstract(node.abstract);
    setOverview(node.overview);
  }, [node.abstract, node.overview]);

  const runUpdate = async (change: {
    abstract?: string;
    overview?: string;
    status?: 'active' | 'archived';
  }) => {
    setBusy(true);
    setError(undefined);
    const res = await updateMemory(node.id, change);
    setBusy(false);
    if (!res.ok) {
      setError(errorOf(res));
      return false;
    }
    onUpdated(res.value);
    return true;
  };

  const handleSave = async () => {
    if (!abstract.trim()) {
      setError(t('settings.form.requiredField', { field: t('settings.memory.abstractLabel') }));
      return;
    }
    if (!overview.trim()) {
      setError(t('settings.form.requiredField', { field: t('settings.memory.overviewLabel') }));
      return;
    }
    const ok = await runUpdate({ abstract: abstract.trim(), overview: overview.trim() });
    if (ok) setEditing(false);
  };

  const handleDelete = async () => {
    setBusy(true);
    setError(undefined);
    const res = await deleteMemory(node.id);
    setBusy(false);
    if (!res.ok) {
      setError(errorOf(res));
      setConfirmDelete(false);
      return;
    }
    setConfirmDelete(false);
    onDeleted(node.id);
  };

  const isCandidate = node.status === 'candidate';
  const isArchived = node.status === 'archived';
  const isSuperseded = node.status === 'superseded';
  const displayLabel = memoryDisplayLabel(node);

  return (
    <li className="flex flex-col">
      <div className="flex items-start gap-2 px-4 py-3">
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={t(
            expanded ? 'settings.memory.collapseLabel' : 'settings.memory.expandLabel',
            { uri: displayLabel ?? node.abstract },
          )}
          onClick={() => setExpanded((open) => !open)}
          className="flex min-h-11 min-w-0 flex-1 items-start justify-between gap-3 rounded-row text-left transition-colors"
        >
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            {(displayLabel || isCandidate || isArchived || isSuperseded) && (
              <span className="flex flex-wrap items-center gap-2">
                {displayLabel && (
                  <span className="font-mono text-caption break-all text-text-muted">
                    {displayLabel}
                  </span>
                )}
                {isCandidate && (
                  <span className="inline-flex items-center gap-1 rounded-mark bg-status-needs-you-soft px-2 py-0.5 text-caption font-medium text-status-needs-you">
                    <Clock aria-hidden size={16} />
                    {t('settings.memory.status.candidate')}
                  </span>
                )}
                {(isArchived || isSuperseded) && (
                  <span className="inline-flex items-center gap-1 rounded-mark bg-surface-sunken px-2 py-0.5 text-caption text-text-muted">
                    <Archive aria-hidden size={16} />
                    {t(
                      isSuperseded
                        ? 'settings.memory.status.superseded'
                        : 'settings.memory.status.archived',
                    )}
                  </span>
                )}
              </span>
            )}
            <span className="text-body font-medium break-words text-text-primary">
              {node.abstract}
            </span>
            <MetaLine
              items={[
                t(ORIGIN_KEYS[node.origin]),
                node.evidenceCount > 1 &&
                  t('settings.memory.evidence', { count: node.evidenceCount }),
                t('settings.memory.updatedAt', { when: dayAndTime(node.updatedAt, now) }),
              ]}
            />
          </span>
          <CaretDown
            aria-hidden
            size={16}
            className={
              'mt-1 shrink-0 text-text-muted transition-transform motion-reduce:transition-none ' +
              (expanded ? 'rotate-180' : '')
            }
          />
        </button>
      </div>

      {expanded && (
        <div className="flex flex-col gap-4 border-t border-line bg-surface-page px-4 py-4">
          {editing ? (
            <form
              noValidate
              className="flex flex-col gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                void handleSave();
              }}
            >
              <div className="flex flex-col gap-1">
                <label
                  htmlFor={abstractId}
                  className="text-caption font-medium text-text-secondary"
                >
                  {t('settings.memory.abstractLabel')}
                </label>
                <input
                  id={abstractId}
                  type="text"
                  maxLength={160}
                  required
                  disabled={busy}
                  value={abstract}
                  onChange={(event) => setAbstract(event.target.value)}
                  className={fieldClass}
                />
              </div>
              <div className="flex flex-col gap-1">
                <label
                  htmlFor={overviewId}
                  className="text-caption font-medium text-text-secondary"
                >
                  {t('settings.memory.overviewLabel')}
                </label>
                <textarea
                  id={overviewId}
                  rows={4}
                  maxLength={2000}
                  required
                  disabled={busy}
                  value={overview}
                  onChange={(event) => setOverview(event.target.value)}
                  className={`${fieldClass} min-h-28 py-2.5 leading-relaxed`}
                />
              </div>
              <Alert message={error} />
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="submit"
                  variant="primary"
                  loading={busy}
                  loadingLabel={t('settings.memory.saving')}
                >
                  {t('settings.memory.save')}
                </Button>
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() => {
                    setAbstract(node.abstract);
                    setOverview(node.overview);
                    setError(undefined);
                    setEditing(false);
                  }}
                >
                  {t('settings.memory.cancel')}
                </Button>
              </div>
            </form>
          ) : (
            <>
              <p className="max-h-72 overflow-y-auto whitespace-pre-wrap text-secondary [overflow-wrap:anywhere] text-text-primary">
                {node.overview}
              </p>

              {node.sourceRefs.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-caption text-text-muted">
                    {t('settings.memory.sources')}
                  </span>
                  {node.sourceRefs.map((ref) => (
                    <SourceRefChip key={`${ref.kind}:${ref.id}`} source={ref} />
                  ))}
                </div>
              )}

              <Alert message={error} />

              <div className="flex flex-wrap items-center gap-2">
                {isCandidate && (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => void runUpdate({ status: 'active' })}
                  >
                    <Check aria-hidden size={16} />
                    {t('settings.memory.promote')}
                  </Button>
                )}
                {(isArchived || isSuperseded) && (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => {
                      if (isSuperseded) setConfirmRestore(true);
                      else void runUpdate({ status: 'active' });
                    }}
                  >
                    <ArrowCounterClockwise aria-hidden size={16} />
                    {t(
                      isSuperseded
                        ? 'settings.memory.restoreSuperseded'
                        : 'settings.memory.restore',
                    )}
                  </Button>
                )}
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() => {
                    setError(undefined);
                    setEditing(true);
                  }}
                >
                  <PencilSimple aria-hidden size={16} />
                  {t('settings.memory.edit')}
                </Button>
                {node.status === 'active' && (
                  <Button
                    variant="ghost"
                    disabled={busy}
                    onClick={() =>
                      void runUpdate({ status: 'archived' }).then((ok) => {
                        if (ok) onArchived?.(node);
                      })
                    }
                  >
                    <Archive aria-hidden size={16} />
                    {t('settings.memory.archive')}
                  </Button>
                )}
                <Button variant="danger" disabled={busy} onClick={() => setConfirmDelete(true)}>
                  <Trash aria-hidden size={16} />
                  {t('settings.memory.delete')}
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      <ConfirmDialog
        open={confirmRestore}
        onOpenChange={setConfirmRestore}
        title={t('settings.memory.restoreConfirmTitle')}
        body={t('settings.memory.restoreConfirmBody')}
        confirmLabel={t('settings.memory.restoreSuperseded')}
        busy={busy}
        onConfirm={() =>
          void runUpdate({ status: 'active' }).then((ok) => {
            if (ok) setConfirmRestore(false);
          })
        }
      />

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={t('settings.memory.deleteTitle')}
        body={t('settings.memory.deleteBody', { uri: displayLabel ?? node.abstract })}
        confirmLabel={t('settings.memory.delete')}
        busyLabel={t('common.deleting')}
        destructive
        busy={busy}
        onConfirm={() => void handleDelete()}
      />
    </li>
  );
}

function MemoryGroup({
  title,
  nodes,
  now,
  onUpdated,
  onArchived,
  onDeleted,
}: {
  title: string;
  nodes: MemoryNode[];
  now: number;
  onUpdated: (next: MemoryNode) => void;
  onArchived?: ((node: MemoryNode) => void) | undefined;
  onDeleted: (id: string) => void;
}) {
  const headingId = useId();
  if (nodes.length === 0) return null;
  return (
    <div aria-labelledby={headingId} className="flex flex-col gap-2">
      <h3 id={headingId} className="text-secondary font-semibold text-text-secondary">
        {title}
      </h3>
      <ul className={`${cardClass} divide-y divide-line overflow-hidden`}>
        {nodes.map((node) => (
          <MemoryRow
            key={node.id}
            node={node}
            now={now}
            onUpdated={onUpdated}
            onArchived={onArchived}
            onDeleted={onDeleted}
          />
        ))}
      </ul>
    </div>
  );
}

function DreamRunRow({ run, now }: { run: DreamRun; now: number }) {
  const running = run.status === 'running';
  const Icon = run.status === 'done' ? CheckCircle : run.status === 'failed' ? XCircle : Clock;
  const iconTone =
    run.status === 'done'
      ? 'text-status-done'
      : run.status === 'failed'
        ? 'text-status-failed'
        : 'text-text-muted';
  return (
    <li className="flex items-start gap-3 px-4 py-3">
      {running ? (
        <span aria-hidden className="mt-1 flex size-4 shrink-0 items-center justify-center">
          <WorkingRing size="sm" tone="accent" />
        </span>
      ) : (
        <Icon aria-hidden size={16} className={`mt-1 shrink-0 ${iconTone}`} />
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <CollapsibleText
          text={run.summary ?? run.error ?? t(RUN_STATUS_KEYS[run.status])}
          maxChars={180}
          maxLines={3}
          clampClass="line-clamp-3"
          textClassName="text-secondary text-text-primary"
        />
        <MetaLine
          items={[
            t(
              run.trigger === 'manual'
                ? 'settings.memory.runTrigger.manual'
                : 'settings.memory.runTrigger.auto',
            ),
            t(RUN_STATUS_KEYS[run.status]),
            running ? (
              <LiveElapsed since={run.startedAt} thresholdSec={1} />
            ) : (
              dayAndTime(run.finishedAt ?? run.startedAt, now)
            ),
          ]}
        />
      </div>
    </li>
  );
}

function AddMemoryForm({
  formId,
  onCreated,
  onCancel,
}: {
  formId: string;
  onCreated: () => Promise<void>;
  onCancel: () => void;
}) {
  const [kind, setKind] = useState<ManualMemoryKind>('user');
  const [target, setTarget] = useState('');
  const [abstract, setAbstract] = useState('');
  const [overview, setOverview] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [targetError, setTargetError] = useState<string | undefined>();
  const [abstractError, setAbstractError] = useState<string | undefined>();
  const [overviewError, setOverviewError] = useState<string | undefined>();

  const headingId = useId();
  const targetId = useId();
  const targetErrorId = useId();
  const abstractId = useId();
  const abstractErrorId = useId();
  const overviewId = useId();
  const overviewErrorId = useId();

  const targetRef = useRef<HTMLInputElement>(null);
  const abstractRef = useRef<HTMLInputElement>(null);
  const overviewRef = useRef<HTMLTextAreaElement>(null);

  const validateTarget = (k: ManualMemoryKind, raw: string): string | undefined => {
    const built = buildManualMemoryUri(k, raw);
    return built.ok ? undefined : t(built.errorKey);
  };

  const handleSubmit = async () => {
    setError(undefined);
    const built = buildManualMemoryUri(kind, target);
    const nextTargetErr = built.ok ? undefined : t(built.errorKey);
    const trimmedAbstract = abstract.trim();
    const trimmedOverview = overview.trim();
    const nextAbstractErr = trimmedAbstract ? undefined : t('memory.badContent');
    const nextOverviewErr = trimmedOverview ? undefined : t('memory.badContent');

    setTargetError(nextTargetErr);
    setAbstractError(nextAbstractErr);
    setOverviewError(nextOverviewErr);

    if (nextTargetErr) {
      targetRef.current?.focus();
      return;
    }
    if (nextAbstractErr) {
      abstractRef.current?.focus();
      return;
    }
    if (nextOverviewErr) {
      overviewRef.current?.focus();
      return;
    }
    if (!built.ok) return;

    setBusy(true);
    const res = await createMemory({
      uri: built.uri,
      abstract: trimmedAbstract,
      overview: trimmedOverview,
    });
    setBusy(false);
    if (!res.ok) {
      setError(errorOf(res));
      return;
    }
    await onCreated();
  };

  const targetLabel =
    kind === 'repo'
      ? t('settings.memory.addTargetRepoLabel')
      : kind === 'project'
        ? t('settings.memory.addTargetProjectLabel')
        : t('settings.memory.addTargetTopicLabel');
  const targetPlaceholder =
    kind === 'repo'
      ? t('settings.memory.addTargetRepoPlaceholder')
      : kind === 'project'
        ? t('settings.memory.addTargetProjectPlaceholder')
        : t('settings.memory.addTargetTopicPlaceholder');

  return (
    <form
      id={formId}
      aria-labelledby={headingId}
      noValidate
      className={`${cardClass} flex flex-col gap-4 p-4 tablet:p-6`}
      onSubmit={(event) => {
        event.preventDefault();
        void handleSubmit();
      }}
    >
      <h3 id={headingId} className="text-body font-semibold text-text-primary">
        {t('settings.memory.addTitle')}
      </h3>

      <fieldset className="flex flex-col gap-2">
        <legend className="text-caption font-medium text-text-secondary">
          {t('settings.memory.addKindLabel')}
        </legend>
        <div className="flex flex-wrap gap-2 pt-1">
          {ADD_KINDS.map((option) => {
            const checked = kind === option;
            return (
              <label
                key={option}
                className={
                  'inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-button border px-3 text-secondary font-medium transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent ' +
                  (checked
                    ? 'border-accent bg-accent-soft text-accent'
                    : 'border-line bg-surface-page text-text-secondary hover:bg-surface-sunken hover:text-text-primary')
                }
              >
                <input
                  type="radio"
                  name="memoryKind"
                  value={option}
                  checked={checked}
                  disabled={busy}
                  onChange={() => {
                    setKind(option);
                    setTarget('');
                    setTargetError(undefined);
                    setError(undefined);
                  }}
                  className="sr-only"
                />
                {checked && <Check aria-hidden size={14} />}
                <span>{t(ADD_KIND_LABELS[option])}</span>
              </label>
            );
          })}
        </div>
      </fieldset>

      {kind === 'user' ? (
        <p className={noteClass}>{t('settings.memory.addUserHint')}</p>
      ) : (
        <div className="flex flex-col gap-1">
          <label htmlFor={targetId} className="text-caption font-medium text-text-secondary">
            {targetLabel}
          </label>
          <input
            ref={targetRef}
            id={targetId}
            name="memoryTarget"
            type="text"
            required
            disabled={busy}
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            enterKeyHint="next"
            placeholder={targetPlaceholder}
            value={target}
            aria-invalid={targetError ? 'true' : 'false'}
            aria-describedby={targetError ? targetErrorId : undefined}
            onBlur={() => {
              if (target.trim()) setTargetError(validateTarget(kind, target));
            }}
            onChange={(event) => {
              setTarget(event.target.value);
              if (targetError) setTargetError(undefined);
            }}
            className={fieldClass}
          />
          {targetError && (
            <p id={targetErrorId} className="text-caption text-status-failed">
              {targetError}
            </p>
          )}
        </div>
      )}

      <div className="flex flex-col gap-1">
        <label htmlFor={abstractId} className="text-caption font-medium text-text-secondary">
          {t('settings.memory.abstractLabel')}
        </label>
        <input
          ref={abstractRef}
          id={abstractId}
          name="memoryAbstract"
          type="text"
          maxLength={160}
          required
          disabled={busy}
          enterKeyHint="next"
          placeholder={t('settings.memory.addAbstractPlaceholder')}
          value={abstract}
          aria-invalid={abstractError ? 'true' : 'false'}
          aria-describedby={abstractError ? abstractErrorId : undefined}
          onChange={(event) => {
            setAbstract(event.target.value);
            if (abstractError) setAbstractError(undefined);
          }}
          className={fieldClass}
        />
        {abstractError && (
          <p id={abstractErrorId} className="text-caption text-status-failed">
            {abstractError}
          </p>
        )}
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor={overviewId} className="text-caption font-medium text-text-secondary">
          {t('settings.memory.overviewLabel')}
        </label>
        <textarea
          ref={overviewRef}
          id={overviewId}
          name="memoryOverview"
          rows={4}
          maxLength={2000}
          required
          disabled={busy}
          placeholder={t('settings.memory.addOverviewPlaceholder')}
          value={overview}
          aria-invalid={overviewError ? 'true' : 'false'}
          aria-describedby={overviewError ? overviewErrorId : undefined}
          onChange={(event) => {
            setOverview(event.target.value);
            if (overviewError) setOverviewError(undefined);
          }}
          className={`${fieldClass} min-h-28 py-2.5 leading-relaxed`}
        />
        {overviewError && (
          <p id={overviewErrorId} className="text-caption text-status-failed">
            {overviewError}
          </p>
        )}
      </div>

      <Alert message={error} />

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          variant="primary"
          loading={busy}
          loadingLabel={t('settings.memory.saving')}
        >
          {t('settings.memory.save')}
        </Button>
        <Button type="button" variant="secondary" disabled={busy} onClick={onCancel}>
          {t('settings.memory.cancel')}
        </Button>
      </div>
    </form>
  );
}

export function MemorySection({ now, settings }: { now: number; settings?: unknown }) {
  const [view, setView] = useState<MemoryView | undefined>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | undefined>();
  const [dreaming, setDreaming] = useState(false);
  const [dreamNotice, setDreamNotice] = useState<string | undefined>();
  const [archivedUndoId, setArchivedUndoId] = useState<string | undefined>();
  const [togglingDream, setTogglingDream] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [adding, setAdding] = useState(false);
  const [proactivityTick, setProactivityTick] = useState(0);
  const autoDreamId = useId();
  const addFormId = useId();
  const reqSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++reqSeq.current;
    setError(undefined);
    const res = await memoryView();
    if (seq !== reqSeq.current) return;
    setLoading(false);
    if (!res.ok) {
      setError(errorOf(res, t('settings.loadFailed')));
      return;
    }
    setView(res.value);
  }, []);

  useEffect(() => {
    void load();
  }, [load, settings]);

  const handleToggleAuto = async (enabled: boolean) => {
    setTogglingDream(true);
    setError(undefined);
    const res = await setMemoryDreamConfig(enabled);
    setTogglingDream(false);
    if (!res.ok) {
      setError(errorOf(res));
      return;
    }
    setView(res.value);
  };

  const handleDreamNow = async () => {
    setDreaming(true);
    setDreamNotice(undefined);
    setError(undefined);
    const res = await runMemoryDream();
    setDreaming(false);
    if (!res.ok) {
      setError(errorOf(res));
      return;
    }
    if (res.value.summary) {
      setDreamNotice(t('settings.memory.dreamDoneHint', { summary: res.value.summary }));
    }
    setProactivityTick((n) => n + 1);
    await load();
  };

  const handleUpdated = (next: MemoryNode) => {
    setView((prev) =>
      prev
        ? { ...prev, nodes: prev.nodes.map((node) => (node.id === next.id ? next : node)) }
        : prev,
    );
    // Promoting or restoring to `active` may supersede an existing active node at the same URI.
    if (next.status === 'active') void load();
  };

  const handleDeleted = (id: string) => {
    setView((prev) => (prev ? { ...prev, nodes: prev.nodes.filter((n) => n.id !== id) } : prev));
  };

  if (loading && !view) {
    return (
      <div aria-busy className={`${cardClass} overflow-hidden`}>
        <p className="sr-only">{t('settings.memory.loading')}</p>
        <SkeletonRows />
      </div>
    );
  }

  if (!view) {
    return (
      <div className={`${cardClass} flex flex-col items-start gap-3 p-4`}>
        <Alert message={error ?? t('settings.loadFailed')} />
        <Button
          variant="secondary"
          onClick={() => {
            setLoading(true);
            void load();
          }}
        >
          {t('settings.memory.retry')}
        </Button>
      </div>
    );
  }

  const active = view.nodes.filter((n) => n.status === 'active');
  const userNodes = active.filter((n) => n.scope === 'user');
  const repoNodes = active.filter((n) => n.scope === 'repo');
  const topicNodes = active.filter((n) => n.scope === 'topic');
  const candidates = view.nodes.filter((n) => n.status === 'candidate');
  const archived = view.nodes.filter((n) => n.status === 'archived' || n.status === 'superseded');
  const hasVisible = active.length > 0 || candidates.length > 0;
  const isDreaming = dreaming || view.dreaming;

  return (
    <div className="flex flex-col gap-6">
      <div className={`${cardClass} flex flex-col px-4 py-1 tablet:px-6`}>
        <div className="flex min-h-14 items-center gap-3 py-3">
          <span id={autoDreamId} className="flex min-w-0 flex-1 flex-col">
            <span className="font-medium text-text-primary">{t('settings.memory.autoDream')}</span>
            <span className="text-secondary text-text-secondary">
              {t('settings.memory.autoDreamBody')}
            </span>
          </span>
          <Switch
            checked={view.dreamEnabled}
            disabled={togglingDream}
            aria-labelledby={autoDreamId}
            onCheckedChange={(checked) => void handleToggleAuto(checked)}
          />
        </div>
        <div className="flex flex-wrap items-center gap-3 pt-1 pb-3">
          <Button
            type="button"
            variant="secondary"
            loading={isDreaming}
            loadingLabel={t('settings.memory.dreaming')}
            onClick={() => void handleDreamNow()}
          >
            <Sparkle aria-hidden size={16} />
            {t('settings.memory.dreamNow')}
          </Button>
          <Button
            type="button"
            variant="secondary"
            aria-expanded={adding}
            aria-controls={addFormId}
            onClick={() => setAdding((open) => !open)}
          >
            <Plus aria-hidden size={16} />
            {t('settings.memory.addButton')}
          </Button>
          {isDreaming && (
            <LiveElapsed
              since={view.runs.find((r) => r.status === 'running')?.startedAt}
              thresholdSec={2}
              className="font-mono text-caption text-text-muted tabular-nums"
            />
          )}
          {dreamNotice && (
            <p
              role="status"
              className="min-w-0 text-secondary break-words [overflow-wrap:anywhere] text-text-secondary"
            >
              {dreamNotice}
            </p>
          )}
        </div>
        {error && (
          <div className="pb-3">
            <Alert message={error} />
          </div>
        )}
      </div>

      {adding && (
        <AddMemoryForm
          formId={addFormId}
          onCreated={async () => {
            setAdding(false);
            await load();
          }}
          onCancel={() => setAdding(false)}
        />
      )}

      {archivedUndoId && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-line bg-surface-card px-4 py-3 text-secondary text-text-secondary"
        >
          <span>{t('settings.memory.archivedFeedback')}</span>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              const id = archivedUndoId;
              setArchivedUndoId(undefined);
              void updateMemory(id, { status: 'active' }).then((res) => {
                if (res.ok) handleUpdated(res.value);
              });
            }}
          >
            {t('settings.memory.undoArchive')}
          </Button>
        </div>
      )}

      {!hasVisible ? (
        <div className={`${cardClass} flex flex-col items-start gap-2 p-6`}>
          <Brain aria-hidden size={24} className="text-text-muted" />
          <p className="text-body font-medium text-text-primary">
            {t('settings.memory.emptyTitle')}
          </p>
          <p className={noteClass}>{t('settings.memory.emptyBody')}</p>
        </div>
      ) : (
        <div className="flex flex-col gap-5">
          <MemoryGroup
            title={t('settings.memory.group.user')}
            nodes={userNodes}
            now={now}
            onUpdated={handleUpdated}
            onArchived={(n) => setArchivedUndoId(n.id)}
            onDeleted={handleDeleted}
          />
          <MemoryGroup
            title={t('settings.memory.group.repo')}
            nodes={repoNodes}
            now={now}
            onUpdated={handleUpdated}
            onArchived={(n) => setArchivedUndoId(n.id)}
            onDeleted={handleDeleted}
          />
          <MemoryGroup
            title={t('settings.memory.group.topic')}
            nodes={topicNodes}
            now={now}
            onUpdated={handleUpdated}
            onArchived={(n) => setArchivedUndoId(n.id)}
            onDeleted={handleDeleted}
          />
          <MemoryGroup
            title={t('settings.memory.group.candidate')}
            nodes={candidates}
            now={now}
            onUpdated={handleUpdated}
            onDeleted={handleDeleted}
          />
        </div>
      )}

      {archived.length > 0 && (
        <div className="flex flex-col gap-2">
          <button
            type="button"
            aria-expanded={showArchived}
            onClick={() => setShowArchived((open) => !open)}
            className="flex min-h-11 items-center gap-2 self-start rounded-row px-2 text-secondary font-medium text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
          >
            <CaretDown
              aria-hidden
              size={16}
              className={
                'transition-transform motion-reduce:transition-none ' +
                (showArchived ? 'rotate-180' : '')
              }
            />
            <span>{t('settings.memory.archivedToggle')}</span>
          </button>
          {showArchived && (
            <ul className={`${cardClass} divide-y divide-line overflow-hidden`}>
              {archived.map((node) => (
                <MemoryRow
                  key={node.id}
                  node={node}
                  now={now}
                  onUpdated={handleUpdated}
                  onDeleted={handleDeleted}
                />
              ))}
            </ul>
          )}
        </div>
      )}

      <ProactivitySection now={now} settings={settings} refreshKey={proactivityTick} />

      <div className="flex flex-col gap-3">
        <h3 className="text-secondary font-semibold text-text-secondary">
          {t('settings.memory.runsTitle')}
        </h3>
        {view.runs.length === 0 ? (
          <p className={`px-1 ${noteClass}`}>{t('settings.memory.runsEmpty')}</p>
        ) : (
          <ul className={`${cardClass} divide-y divide-line overflow-hidden`}>
            {view.runs.slice(0, 8).map((run) => (
              <DreamRunRow key={run.id} run={run} now={now} />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
