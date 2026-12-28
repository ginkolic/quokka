// Artifacts-style inline deliverable cards and zero-modal workbench (DESIGN 2, 4, 5, 8, 9, 14):
// - Resting task pages stay single-column; workspace changes and read sources appear inside the
//   stream as quiet Inline Artifact Cards with direct-jump file/source strips.
// - Clicking an artifact card, file/source chip, or Execution Steps opens a wide split workbench
//   on desktop (zero modals) or pushes into an in-place sub-view inside the 420px side panel and
//   on phones, keeping the live composer ready for `+ 提问` line citations.
import {
  buildSplitDiffRows,
  classifyRichTextFile,
  classifyTaskFilePreview,
  defaultDiffPreviewMode,
  disambiguateFilePaths,
  formatJsonPreview,
  isProseFile,
  parseDelimitedTable,
  parseDiffLines,
  previewableSourceFilePath,
  safeSourceExternalUrl,
  selectTaskSourcesWindow,
  taskArchiveUrl,
  taskFile,
  taskFileDownloadUrl,
  taskImageUrl,
  tokenizeCodeLine,
  type CodeTokenKind,
  type DiffFile,
  type DiffLine,
  type ParsedDiff,
} from '@quokka/client-core';
import type {
  Task,
  TaskDiff,
  TaskFile,
  TaskFileContent,
  TaskResearch,
  TaskStep,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  ArrowSquareOut,
  CaretDown,
  CaretLeft,
  CaretRight,
  DownloadSimple,
  FileText,
  Files,
  FolderOpen,
  GitDiff,
  Globe,
  ListChecks,
  X,
} from '@phosphor-icons/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { desktopBridge, isLocalDesktopDaemon, useDesktopInfo } from '../lib/desktop.ts';
import { RichText } from './rich-text.tsx';
import { FoldableRegion } from './task-detail-parts.tsx';
import { formatResearchSourceMeta } from './task-parts.tsx';
import { TaskReposCard } from './task-repos-card.tsx';
import { TaskStepsList } from './task-session-blocks.tsx';
import { Alert, SegmentedControl, useHorizontalOverflow, WorkingRing } from './ui.tsx';

export type ArtifactTab = 'diff' | 'files' | 'sources' | 'steps';

export interface ArtifactWorkbenchState {
  tab: ArtifactTab;
  index: number;
}

export interface QuotedDiffLine {
  path: string;
  line: number;
  code: string;
}

type PreviewCacheEntry =
  | { state: 'loading' }
  | { state: 'ready'; file: TaskFileContent }
  | { state: 'error'; message: string };

const DIFF_CHIPS_SHOWN = 5;

export function splitFilePath(path: string): { name: string; dir: string } {
  const idx = path.lastIndexOf('/');
  if (idx < 0) return { name: path, dir: '' };
  return { name: path.slice(idx + 1), dir: path.slice(0, idx + 1) };
}

export function DiffCounts({ added, removed }: { added: number; removed: number }) {
  if (added === 0 && removed === 0) return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-caption tabular-nums">
      {added > 0 && <span className="text-diff-added">+{added}</span>}
      {removed > 0 && <span className="text-diff-removed">−{removed}</span>}
    </span>
  );
}

function isMarkdownDiffFile(file: Pick<DiffFile, 'path' | 'status'>): boolean {
  const lower = file.path.toLowerCase();
  return (lower.endsWith('.md') || lower.endsWith('.markdown')) && file.status !== 'deleted';
}

function MdModeToggle({
  previewMode,
  onTogglePreview,
}: {
  previewMode: boolean;
  onTogglePreview: (mode: boolean) => void;
}) {
  return (
    <SegmentedControl
      surface="page"
      aria-label={t('task.diffPreviewMode')}
      value={previewMode ? 'preview' : 'source'}
      onChange={(next) => onTogglePreview(next === 'preview')}
      options={[
        { value: 'source', label: t('task.diffSourceMode') },
        { value: 'preview', label: t('task.diffPreviewMode') },
      ]}
      className="shrink-0"
    />
  );
}

function DiffLayoutToggle({
  layout,
  onChange,
}: {
  layout: 'unified' | 'split';
  onChange: (next: 'unified' | 'split') => void;
}) {
  return (
    <SegmentedControl
      surface="page"
      aria-label={t('task.artifact.diffLayoutAria')}
      value={layout}
      onChange={onChange}
      options={[
        { value: 'unified', label: t('task.artifact.diffUnified') },
        { value: 'split', label: t('task.artifact.diffSplit') },
      ]}
      className="shrink-0"
    />
  );
}

/** Semantic token mapping for code tokens (DESIGN 5: tokens only, AA legible in both themes). */
function tokenClass(kind: CodeTokenKind, tone: 'context' | 'diff'): string | undefined {
  if (tone === 'diff') {
    if (kind === 'keyword') return 'font-semibold';
    if (kind === 'comment') return 'italic opacity-75';
    return undefined;
  }
  switch (kind) {
    case 'keyword':
      return 'font-medium text-accent';
    case 'string':
      return 'text-status-done';
    case 'comment':
      return 'italic text-text-muted';
    case 'number':
      return 'text-status-needs-you';
    case 'type':
      return 'font-medium text-text-primary';
    default:
      return undefined;
  }
}

function HighlightedCodeLine({
  text,
  filePath,
  tone,
}: {
  text: string;
  filePath: string;
  tone: 'context' | 'diff';
}) {
  const tokens = useMemo(() => tokenizeCodeLine(text, filePath), [text, filePath]);
  if (tokens.length === 0) return <> </>;
  if (tokens.length === 1 && tokens[0]!.kind === 'plain') return <>{tokens[0]!.text}</>;
  return (
    <>
      {tokens.map((tok, idx) => {
        const cls = tokenClass(tok.kind, tone);
        return cls ? (
          <span key={idx} className={cls}>
            {tok.text}
          </span>
        ) : (
          tok.text
        );
      })}
    </>
  );
}

function PatchBlock({
  path,
  lines,
  wrapLines = false,
  onQuoteLine,
}: {
  path: string;
  lines: string[];
  wrapLines?: boolean;
  onQuoteLine?: ((quote: QuotedDiffLine) => void) | undefined;
}) {
  const parsed = useMemo(() => parseDiffLines(lines), [lines]);
  return (
    <div
      tabIndex={0}
      data-diff-layout="unified"
      className={
        'bg-surface-card py-2 font-mono text-caption ' +
        (wrapLines ? 'overflow-x-hidden' : 'overflow-x-auto')
      }
    >
      <div className={wrapLines ? 'min-w-0' : 'min-w-max'}>
        {parsed.map((line, i) => {
          const lineNum = line.newNum ?? line.oldNum;
          const canQuote = Boolean(onQuoteLine && line.kind !== 'hunk' && lineNum);
          const rowCls =
            line.kind === 'add'
              ? 'bg-diff-added/10 text-diff-added'
              : line.kind === 'remove'
                ? 'bg-diff-removed/10 text-diff-removed'
                : line.kind === 'hunk'
                  ? 'bg-surface-sunken text-text-muted'
                  : 'text-text-primary';
          const codeText =
            line.kind === 'add' || line.kind === 'remove' || line.kind === 'context'
              ? line.text.slice(1)
              : line.text;
          const prefix =
            line.kind === 'add' || line.kind === 'remove' || line.kind === 'context'
              ? line.text.slice(0, 1)
              : '';
          return (
            <div
              key={i}
              className={`qk-diff-line group flex items-start px-3 py-0.5 text-caption ${rowCls}`}
            >
              <span
                aria-hidden
                className="w-8 shrink-0 pr-2 text-right text-text-muted/70 tabular-nums select-none"
              >
                {line.oldNum ?? ''}
              </span>
              <span
                aria-hidden
                className="w-8 shrink-0 pr-2.5 text-right text-text-muted/70 tabular-nums select-none"
              >
                {line.newNum ?? ''}
              </span>
              <span
                className={
                  (wrapLines
                    ? 'min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]'
                    : 'flex-1 whitespace-pre') + ' pr-2'
                }
              >
                {line.kind === 'hunk' ? (
                  line.text || ' '
                ) : (
                  <>
                    {prefix}
                    <HighlightedCodeLine
                      text={codeText}
                      filePath={path}
                      tone={line.kind === 'context' ? 'context' : 'diff'}
                    />
                  </>
                )}
              </span>
              {canQuote && lineNum !== undefined && (
                <button
                  type="button"
                  aria-label={t('task.artifact.quoteLineAria', { path, line: lineNum })}
                  onClick={() =>
                    onQuoteLine?.({
                      path,
                      line: lineNum,
                      code: line.text.trim(),
                    })
                  }
                  className="qk-quote-btn shrink-0 cursor-pointer rounded-mark border border-line bg-surface-card px-1.5 font-sans text-caption font-medium text-accent transition-opacity hover:bg-accent-soft motion-reduce:transition-none"
                >
                  {t('task.artifact.quoteLine')}
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function SplitDiffCell({
  side,
  line,
  path,
  onQuoteLine,
}: {
  side: 'left' | 'right';
  line: DiffLine | undefined;
  path: string;
  onQuoteLine?: ((quote: QuotedDiffLine) => void) | undefined;
}) {
  if (!line) {
    return <div aria-hidden className="min-w-0 bg-surface-sunken/50 px-2.5 py-0.5" />;
  }
  const num = side === 'left' ? line.oldNum : line.newNum;
  const canQuote = Boolean(onQuoteLine && num !== undefined);
  const cellCls =
    line.kind === 'add'
      ? 'bg-diff-added/10 text-diff-added'
      : line.kind === 'remove'
        ? 'bg-diff-removed/10 text-diff-removed'
        : 'text-text-primary';
  const prefix = line.text.slice(0, 1);
  const codeText = line.text.slice(1);
  return (
    <div className={`qk-diff-line group flex min-w-0 items-start px-2.5 py-0.5 ${cellCls}`}>
      <span
        aria-hidden
        className="w-8 shrink-0 pr-2 text-right text-text-muted/70 tabular-nums select-none"
      >
        {num ?? ''}
      </span>
      <span className="min-w-0 flex-1 pr-1.5 whitespace-pre-wrap [overflow-wrap:anywhere]">
        {prefix}
        <HighlightedCodeLine
          text={codeText}
          filePath={path}
          tone={line.kind === 'context' ? 'context' : 'diff'}
        />
      </span>
      {canQuote && num !== undefined && (
        <button
          type="button"
          aria-label={t('task.artifact.quoteLineAria', { path, line: num })}
          onClick={() =>
            onQuoteLine?.({
              path,
              line: num,
              code: line.text.trim(),
            })
          }
          className="qk-quote-btn shrink-0 cursor-pointer rounded-mark border border-line bg-surface-card px-1.5 font-sans text-caption font-medium text-accent transition-opacity hover:bg-accent-soft motion-reduce:transition-none"
        >
          {t('task.artifact.quoteLine')}
        </button>
      )}
    </div>
  );
}

function SplitPatchBlock({
  path,
  lines,
  onQuoteLine,
}: {
  path: string;
  lines: string[];
  onQuoteLine?: ((quote: QuotedDiffLine) => void) | undefined;
}) {
  const rows = useMemo(() => buildSplitDiffRows(parseDiffLines(lines)), [lines]);
  return (
    <div
      tabIndex={0}
      data-diff-layout="split"
      className="overflow-x-auto bg-surface-card py-2 font-mono text-caption"
    >
      <div className="min-w-[600px]">
        {rows.map((row, idx) =>
          row.kind === 'hunk' ? (
            <div
              key={idx}
              className="border-y border-line/60 bg-surface-sunken px-3 py-0.5 text-caption text-text-muted"
            >
              {row.text}
            </div>
          ) : (
            <div key={idx} className="grid grid-cols-2 divide-x divide-line/70">
              <SplitDiffCell side="left" line={row.left} path={path} onQuoteLine={onQuoteLine} />
              <SplitDiffCell side="right" line={row.right} path={path} onQuoteLine={onQuoteLine} />
            </div>
          ),
        )}
      </div>
    </div>
  );
}

/** Taking a task's files out of Quokka: its folder on this computer, or all of them in one download. */
function TakeFiles({ taskId, compact }: { taskId: string; compact: boolean }) {
  const openTaskFolder = desktopBridge()?.openTaskFolder;
  const local = isLocalDesktopDaemon(useDesktopInfo());
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [taskId]);
  return (
    <div
      className={'flex flex-col gap-1 border-t border-line py-1 ' + (compact ? 'px-1.5' : 'px-2')}
    >
      <div className="flex flex-wrap items-center gap-1">
        {openTaskFolder && local && (
          <button
            type="button"
            onClick={() => {
              setFailed(false);
              void openTaskFolder(taskId).then(
                (opened) => setFailed(!opened),
                () => setFailed(true),
              );
            }}
            className={takeFilesClass}
          >
            <FolderOpen aria-hidden size={16} />
            {t('task.artifact.openFolder')}
          </button>
        )}
        <a href={taskArchiveUrl(taskId)} download className={takeFilesClass}>
          <DownloadSimple aria-hidden size={16} />
          {t('task.artifact.downloadAll')}
        </a>
      </div>
      {failed && (
        <div className="px-2 pb-1">
          <Alert message={t('task.artifact.openFolderFailed')} />
        </div>
      )}
    </div>
  );
}

const takeFilesClass =
  'inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-button px-2 text-secondary font-medium text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary tablet:min-h-9';

/**
 * Scheme A Inline Artifact Cards rendered inside the reading stream directly beneath worker
 * replies (and above pending approvals / closure cards). Clicking the card or any direct-jump
 * chip opens the zero-modal workbench without a permanent right sidebar.
 */
export function TaskInlineArtifactCards({
  task,
  diff,
  parsedDiff,
  researchData,
  canPreviewWorkspace,
  hasRepository,
  workspaceFiles,
  outputFiles,
  activeWorkbench,
  changesRead = true,
  compact = false,
  quiet = false,
  onOpen,
}: {
  task: Task;
  diff: TaskDiff | undefined;
  parsedDiff: ParsedDiff | undefined;
  /** Whether the changes were read at all; false offline, while loading, or once cleaned. */
  changesRead?: boolean;
  researchData: TaskResearch | undefined;
  canPreviewWorkspace: boolean;
  hasRepository: boolean;
  workspaceFiles?: TaskFile[] | undefined;
  /** Files the task left when there is no diff to show them (`taskOutputFiles`). */
  outputFiles: readonly TaskFile[];
  activeWorkbench: ArtifactWorkbenchState | null;
  compact?: boolean;
  /** One line for the changes, while an approval below needs the attention. */
  quiet?: boolean;
  onOpen: (tab: ArtifactTab, index?: number) => void;
}) {
  const [sourcesExpanded, setSourcesExpanded] = useState(false);

  const sources = researchData?.sources ?? [];
  const sourcesWindow = useMemo(() => selectTaskSourcesWindow(sources.length), [sources.length]);
  const diffFileLabels = useMemo(
    () => disambiguateFilePaths((parsedDiff?.files ?? []).map((f) => f.path)),
    [parsedDiff],
  );
  const outputFileLabels = useMemo(
    () => disambiguateFilePaths(outputFiles.map((f) => f.path)),
    [outputFiles],
  );

  useEffect(() => {
    setSourcesExpanded(false);
  }, [task.id]);

  const hasDiffCard = Boolean(
    diff && parsedDiff && (parsedDiff.files.length > 0 || diff.stat.trim() || diff.patch.trim()),
  );
  const hasSourcesCard = sources.length > 0;
  const hasMultiRepo = Boolean(task.repositories && task.repositories.length > 1);

  const hasFilesCard = !hasDiffCard && outputFiles.length > 0;

  if (!hasDiffCard && !hasFilesCard && !hasSourcesCard && !hasMultiRepo) return null;

  const diffActive = activeWorkbench?.tab === 'diff';
  const filesActive = activeWorkbench?.tab === 'files';
  const sourcesActive = activeWorkbench?.tab === 'sources';
  const visibleSources = sourcesWindow.foldable
    ? sources.slice(0, sourcesWindow.visibleCount)
    : sources;
  const hiddenSources = sourcesWindow.foldable ? sources.slice(sourcesWindow.visibleCount) : [];

  const renderSourceChip = (src: NonNullable<TaskResearch['sources']>[number], idx: number) => {
    const externalUrl = safeSourceExternalUrl(src.url);
    const previewPath = previewableSourceFilePath(src, {
      canPreviewWorkspace,
      workspaceFiles,
      hasRepository,
    });
    const meta = formatResearchSourceMeta(src);
    const activeChip = sourcesActive && activeWorkbench?.index === idx;

    if (externalUrl) {
      return (
        <div
          key={idx}
          className={
            'inline-flex max-w-full items-center rounded-mark transition-colors ' +
            (activeChip
              ? 'bg-accent-soft text-accent'
              : 'bg-surface-sunken/70 text-text-secondary hover:bg-surface-sunken hover:text-text-primary')
          }
        >
          <button
            type="button"
            onClick={() => onOpen('sources', idx)}
            title={`${src.ref} · ${meta}`}
            className="inline-flex min-h-8 max-w-56 cursor-pointer items-center gap-1.5 rounded-l-mark px-2 font-mono text-caption"
          >
            <span className="truncate">{src.ref}</span>
          </button>
          <a
            href={externalUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={t('task.p4.sourceOpenExternal', { ref: src.ref })}
            title={`${src.ref} · ${meta}`}
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-r-mark text-text-muted transition-colors hover:text-accent"
          >
            <ArrowSquareOut aria-hidden size={13} />
          </a>
        </div>
      );
    }

    if (previewPath) {
      return (
        <button
          key={idx}
          type="button"
          aria-label={t('task.p4.sourcePreviewFile', { ref: src.ref })}
          title={`${src.ref} · ${meta}`}
          onClick={() => onOpen('sources', idx)}
          className={
            'inline-flex min-h-8 max-w-60 cursor-pointer items-center gap-1.5 rounded-mark px-2 font-mono text-caption transition-colors ' +
            (activeChip
              ? 'bg-accent-soft font-medium text-accent'
              : 'bg-surface-sunken/70 text-text-secondary hover:bg-surface-sunken hover:text-text-primary')
          }
        >
          <FileText aria-hidden size={13} className="shrink-0 text-text-muted" />
          <span className="truncate">{src.ref}</span>
        </button>
      );
    }

    return (
      <button
        key={idx}
        type="button"
        title={`${src.ref} · ${meta}`}
        onClick={() => onOpen('sources', idx)}
        className={
          'inline-flex min-h-8 max-w-60 cursor-pointer items-center gap-1.5 rounded-mark px-2 font-mono text-caption transition-colors ' +
          (activeChip
            ? 'bg-accent-soft font-medium text-accent'
            : 'bg-surface-sunken/70 text-text-secondary hover:bg-surface-sunken hover:text-text-primary')
        }
      >
        <span className="truncate">{src.ref}</span>
      </button>
    );
  };

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {hasMultiRepo && (
        <TaskReposCard task={task} files={parsedDiff?.files ?? (changesRead ? [] : undefined)} />
      )}

      {quiet && hasDiffCard && parsedDiff && (
        <button
          type="button"
          aria-expanded={diffActive}
          onClick={() => onOpen('diff', 0)}
          className="-my-2 flex min-h-11 cursor-pointer items-center gap-2 self-start text-secondary text-text-secondary transition-colors hover:text-text-primary"
        >
          <GitDiff aria-hidden size={16} className="shrink-0" />
          <span>
            {parsedDiff.files.length > 0
              ? t('task.artifact.changesTitle', { count: parsedDiff.files.length })
              : t('task.artifact.changesTitleBare')}
          </span>
          {parsedDiff.files.length > 0 && (
            <DiffCounts added={parsedDiff.added} removed={parsedDiff.removed} />
          )}
          <CaretRight aria-hidden size={14} className="shrink-0 text-text-muted" />
        </button>
      )}

      {!quiet && hasDiffCard && diff && parsedDiff && (
        <section
          aria-label={t('task.p4.changesTitle')}
          className={
            'overflow-hidden rounded-card bg-surface-card transition-colors tablet:border ' +
            (diffActive ? 'tablet:border-accent/40' : 'tablet:border-line')
          }
        >
          <button
            type="button"
            aria-expanded={diffActive}
            onClick={() => onOpen('diff', 0)}
            className={
              'group flex min-h-14 w-full cursor-pointer items-center justify-between gap-3 text-left transition-colors hover:bg-surface-sunken/60 ' +
              (compact ? 'px-3.5 py-2.5' : 'px-4 py-3')
            }
          >
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-row border border-line bg-surface-page text-text-primary">
                <GitDiff aria-hidden size={17} />
              </span>
              <div className="flex min-w-0 flex-col">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-body font-semibold text-text-primary">
                    {parsedDiff.files.length > 0
                      ? t('task.artifact.changesTitle', { count: parsedDiff.files.length })
                      : t('task.artifact.changesTitleBare')}
                  </span>
                  {parsedDiff.files.length > 0 && (
                    <DiffCounts added={parsedDiff.added} removed={parsedDiff.removed} />
                  )}
                </div>
                <span className="truncate text-caption text-text-muted">
                  {task.branch
                    ? t('task.artifact.changesSubtitleBranch', { branch: task.branch })
                    : t('task.artifact.changesSubtitleWorkspace')}
                </span>
              </div>
            </div>
            <span
              className={
                'inline-flex shrink-0 items-center gap-1 text-secondary font-medium ' +
                (diffActive
                  ? 'text-accent'
                  : 'text-text-secondary transition-colors group-hover:text-text-primary')
              }
            >
              <span>{t(diffActive ? 'task.artifact.reviewing' : 'task.artifact.reviewOpen')}</span>
              <CaretRight aria-hidden size={14} className="shrink-0" />
            </span>
          </button>

          {parsedDiff.files.length > 0 ? (
            <div
              className={
                'flex flex-wrap items-center gap-1.5 border-t border-line bg-surface-page/70 ' +
                (compact ? 'px-3 py-2' : 'px-4 py-2')
              }
            >
              {parsedDiff.files.slice(0, DIFF_CHIPS_SHOWN).map((file, idx) => {
                const label = diffFileLabels[idx] ?? splitFilePath(file.path).name;
                const activeFile = diffActive && activeWorkbench?.index === idx;
                return (
                  <button
                    key={file.path}
                    type="button"
                    title={file.path}
                    onClick={() => onOpen('diff', idx)}
                    className={
                      'inline-flex min-h-8 max-w-full cursor-pointer items-center gap-1.5 rounded-mark px-2 font-mono text-caption transition-colors ' +
                      (activeFile
                        ? 'bg-accent-soft font-medium text-accent'
                        : 'bg-surface-card text-text-secondary hover:bg-surface-sunken hover:text-text-primary')
                    }
                  >
                    <span className="max-w-52 truncate">{label}</span>
                    <DiffCounts added={file.added} removed={file.removed} />
                  </button>
                );
              })}
              {parsedDiff.files.length > DIFF_CHIPS_SHOWN && (
                <button
                  type="button"
                  onClick={() => onOpen('diff', DIFF_CHIPS_SHOWN)}
                  className="inline-flex min-h-8 cursor-pointer items-center gap-0.5 rounded-mark px-2 text-caption font-medium text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
                >
                  <span>{t('task.p4.diffShowAll', { count: parsedDiff.files.length })}</span>
                  <CaretRight aria-hidden size={12} />
                </button>
              )}
            </div>
          ) : (
            diff.stat.trim() && (
              <div className="border-t border-line bg-surface-page px-4 py-3">
                <pre
                  tabIndex={0}
                  className="overflow-x-auto font-mono text-caption whitespace-pre text-text-secondary"
                >
                  {diff.stat}
                </pre>
              </div>
            )
          )}
        </section>
      )}

      {hasFilesCard && (
        <section
          aria-label={t('task.artifact.filesTitle', { count: outputFiles.length })}
          className={
            'overflow-hidden rounded-card bg-surface-card transition-colors tablet:border ' +
            (filesActive ? 'tablet:border-accent/40' : 'tablet:border-line')
          }
        >
          <button
            type="button"
            aria-expanded={filesActive}
            onClick={() => onOpen('files', 0)}
            className={
              'group flex min-h-14 w-full cursor-pointer items-center justify-between gap-3 text-left transition-colors hover:bg-surface-sunken/60 ' +
              (compact ? 'px-3.5 py-2.5' : 'px-4 py-3')
            }
          >
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-row border border-line bg-surface-page text-text-primary">
                <Files aria-hidden size={17} />
              </span>
              <div className="flex min-w-0 flex-col">
                <span className="text-body font-semibold text-text-primary">
                  {t('task.artifact.filesTitle', { count: outputFiles.length })}
                </span>
                <span className="truncate text-caption text-text-muted">
                  {t('task.artifact.filesSubtitle')}
                </span>
              </div>
            </div>
            <span
              className={
                'inline-flex shrink-0 items-center gap-1 text-secondary font-medium ' +
                (filesActive
                  ? 'text-accent'
                  : 'text-text-secondary transition-colors group-hover:text-text-primary')
              }
            >
              <span>{t(filesActive ? 'task.artifact.reading' : 'task.artifact.filesOpen')}</span>
              <CaretRight aria-hidden size={14} className="shrink-0" />
            </span>
          </button>
          <div
            className={
              'flex flex-wrap items-center gap-1.5 border-t border-line bg-surface-page/70 ' +
              (compact ? 'px-3 py-2' : 'px-4 py-2')
            }
          >
            {outputFiles.slice(0, DIFF_CHIPS_SHOWN).map((file, idx) => (
              <button
                key={file.path}
                type="button"
                title={file.path}
                onClick={() => onOpen('files', idx)}
                className={
                  'inline-flex min-h-8 max-w-60 cursor-pointer items-center gap-1.5 rounded-mark px-2 font-mono text-caption transition-colors ' +
                  (filesActive && activeWorkbench?.index === idx
                    ? 'bg-accent-soft font-medium text-accent'
                    : 'bg-surface-card text-text-secondary hover:bg-surface-sunken hover:text-text-primary')
                }
              >
                <span className="truncate">
                  {outputFileLabels[idx] ?? splitFilePath(file.path).name}
                </span>
              </button>
            ))}
            {outputFiles.length > DIFF_CHIPS_SHOWN && (
              <button
                type="button"
                onClick={() => onOpen('files', DIFF_CHIPS_SHOWN)}
                className="inline-flex min-h-8 cursor-pointer items-center gap-0.5 rounded-mark px-2 text-caption font-medium text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
              >
                <span>{t('task.p4.diffShowAll', { count: outputFiles.length })}</span>
                <CaretRight aria-hidden size={12} />
              </button>
            )}
          </div>
          {!hasRepository && !task.repositories?.length && (
            <TakeFiles taskId={task.id} compact={compact} />
          )}
        </section>
      )}

      {hasSourcesCard && (
        <section
          aria-label={t('task.p4.sourcesTitle', { count: sources.length })}
          className={
            'overflow-hidden rounded-card bg-surface-card transition-colors tablet:border ' +
            (sourcesActive ? 'tablet:border-accent/40' : 'tablet:border-line')
          }
        >
          <button
            type="button"
            aria-expanded={sourcesActive}
            onClick={() => onOpen('sources', 0)}
            className={
              'group flex min-h-14 w-full cursor-pointer items-center justify-between gap-3 text-left transition-colors hover:bg-surface-sunken/60 ' +
              (compact ? 'px-3.5 py-2.5' : 'px-4 py-3')
            }
          >
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-row border border-line bg-surface-page text-text-primary">
                <Globe aria-hidden size={17} />
              </span>
              <div className="flex min-w-0 flex-col">
                <span className="text-body font-semibold text-text-primary">
                  {t('task.p4.sourcesTitle', { count: sources.length })}
                </span>
                <span className="truncate text-caption text-text-muted">
                  {t('task.artifact.sourcesSubtitle')}
                </span>
              </div>
            </div>
            <span
              className={
                'inline-flex shrink-0 items-center gap-1 text-secondary font-medium ' +
                (sourcesActive
                  ? 'text-accent'
                  : 'text-text-secondary transition-colors group-hover:text-text-primary')
              }
            >
              <span>
                {t(sourcesActive ? 'task.artifact.reading' : 'task.artifact.sourcesOpen')}
              </span>
              <CaretRight aria-hidden size={14} className="shrink-0" />
            </span>
          </button>

          <div
            className={
              'flex flex-col gap-2 border-t border-line bg-surface-page/70 ' +
              (compact ? 'px-3 py-2' : 'px-4 py-2')
            }
          >
            <div className="flex flex-wrap items-center gap-1.5">
              {visibleSources.map((src, idx) => renderSourceChip(src, idx))}
              {sourcesWindow.foldable && !sourcesExpanded && (
                <button
                  type="button"
                  aria-expanded={false}
                  onClick={() => setSourcesExpanded(true)}
                  className="inline-flex min-h-8 cursor-pointer items-center gap-1 rounded-mark px-2 text-caption font-medium text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
                >
                  <span>
                    {t('task.p4.sourcesExpandMore', { count: sourcesWindow.hiddenCount })}
                  </span>
                  <CaretDown aria-hidden size={12} />
                </button>
              )}
            </div>
            {sourcesWindow.foldable && (
              <FoldableRegion hidden={!sourcesExpanded} onReveal={() => setSourcesExpanded(true)}>
                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                  {hiddenSources.map((src, idx) =>
                    renderSourceChip(src, sourcesWindow.visibleCount + idx),
                  )}
                  <button
                    type="button"
                    aria-expanded
                    onClick={() => setSourcesExpanded(false)}
                    className="inline-flex min-h-8 cursor-pointer items-center gap-1 rounded-mark px-2 text-caption font-medium text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
                  >
                    <span>{t('task.p4.sectionCollapse')}</span>
                  </button>
                </div>
              </FoldableRegion>
            )}
          </div>
        </section>
      )}
    </div>
  );
}

/** Line-numbered syntax-highlighted code viewer reusing token-only Quiet Ink syntax highlighting. */
function SyntaxCodePreview({ filePath, content }: { filePath: string; content: string }) {
  const lines = useMemo(() => content.replace(/\r\n?/g, '\n').split('\n'), [content]);
  return (
    <div
      tabIndex={0}
      className="overflow-x-auto overscroll-x-contain rounded-mark border border-line bg-surface-sunken/35 font-mono text-caption leading-6 text-text-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
    >
      <div className="min-w-max py-2">
        {lines.map((line, idx) => (
          <div key={idx} className="flex items-baseline gap-3 px-3 hover:bg-surface-sunken/60">
            <span
              aria-hidden
              className="w-9 shrink-0 select-none text-right text-text-muted tabular-nums"
            >
              {idx + 1}
            </span>
            <span className="whitespace-pre">
              {line.length > 0 ? (
                <HighlightedCodeLine text={line} filePath={filePath} tone="context" />
              ) : (
                ' '
              )}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Accessible CSP-compliant data table for CSV/TSV task files (DESIGN 5, 6, 14). */
function DelimitedTablePreview({
  filePath,
  content,
  delimiter,
}: {
  filePath: string;
  content: string;
  delimiter: ',' | '\t';
}) {
  const parsed = useMemo(() => parseDelimitedTable(content, delimiter), [content, delimiter]);
  if (!parsed) {
    return <p className="text-caption text-text-muted">{t('task.artifact.tableEmpty')}</p>;
  }
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div
        tabIndex={0}
        className="max-h-128 overflow-auto overscroll-contain rounded-mark border border-line bg-surface-card focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
      >
        <table className="w-full border-collapse text-left text-caption tabular-nums">
          <caption className="sr-only">
            {t('task.artifact.tableCaption', {
              path: filePath,
              rows: parsed.totalRows,
              cols: parsed.columnCount,
            })}
          </caption>
          <thead className="sticky top-0 z-10 bg-surface-page">
            <tr className="border-b border-line">
              {parsed.headers.map((header, idx) => (
                <th
                  key={idx}
                  scope="col"
                  className="max-w-64 truncate border-r border-line/60 px-3 py-2 font-semibold text-text-primary last:border-r-0"
                  title={header}
                >
                  {header || '—'}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {parsed.rows.map((row, rowIdx) => (
              <tr key={rowIdx} className="hover:bg-surface-sunken/50">
                {row.map((cell, colIdx) => (
                  <td
                    key={colIdx}
                    className="max-w-72 border-r border-line/40 px-3 py-1.5 align-top whitespace-pre-wrap [overflow-wrap:anywhere] text-text-secondary last:border-r-0"
                  >
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {parsed.truncated && (
        <p className="text-caption text-text-muted">
          {t('task.artifact.tableTruncated', {
            shown: parsed.rows.length,
            total: parsed.totalRows,
          })}
        </p>
      )}
    </div>
  );
}

/**
 * Rich CSP-compliant preview of one workspace file (DESIGN 4, 5, 10, 14):
 * - Markdown: rendered RichText;
 * - CSV / TSV: accessible table with `表格 | 原文` toggle;
 * - JSON: pretty-printed syntax-highlighted view with `格式化 | 原文` toggle;
 * - Source code: line-numbered token-only syntax highlighting;
 * - Plain text: wrapped monospace `<pre>`.
 */
export function FilePreview({ entry }: { entry: PreviewCacheEntry | undefined }) {
  const [rawMode, setRawMode] = useState(false);
  const filePath = entry?.state === 'ready' ? entry.file.path : undefined;

  useEffect(() => {
    setRawMode(false);
  }, [filePath]);

  if (!entry || entry.state === 'loading')
    return (
      <p className="inline-flex items-center gap-2 text-caption text-text-muted">
        <WorkingRing size="xs" tone="accent" />
        {t('common.loading')}
      </p>
    );
  if (entry.state === 'error')
    return <p className="text-caption text-text-secondary">{entry.message}</p>;

  const kind = classifyRichTextFile(entry.file.path);
  const jsonPreview = kind === 'json' ? formatJsonPreview(entry.file.content) : undefined;
  const showTableToggle = kind === 'csv' || kind === 'tsv';
  const showJsonToggle = Boolean(jsonPreview?.valid && jsonPreview.changed);

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {(showTableToggle || showJsonToggle) && (
        <div className="flex items-center justify-end">
          <SegmentedControl
            surface="page"
            aria-label={t('task.artifact.previewModeAria')}
            value={rawMode ? 'raw' : 'rich'}
            onChange={(next) => setRawMode(next === 'raw')}
            options={[
              {
                value: 'rich',
                label: t(
                  showTableToggle ? 'task.artifact.previewTable' : 'task.artifact.previewFormatted',
                ),
              },
              { value: 'raw', label: t('task.artifact.previewRaw') },
            ]}
          />
        </div>
      )}

      {kind === 'markdown' ? (
        <RichText>{entry.file.content}</RichText>
      ) : showTableToggle && !rawMode ? (
        <DelimitedTablePreview
          filePath={entry.file.path}
          content={entry.file.content}
          delimiter={kind === 'tsv' ? '\t' : ','}
        />
      ) : kind === 'json' ? (
        <SyntaxCodePreview
          filePath={entry.file.path}
          content={!rawMode && jsonPreview?.valid ? jsonPreview.formatted : entry.file.content}
        />
      ) : kind === 'code' ? (
        <SyntaxCodePreview filePath={entry.file.path} content={entry.file.content} />
      ) : (
        <pre className="overflow-x-auto rounded-mark bg-surface-sunken p-3 font-mono text-caption whitespace-pre-wrap [overflow-wrap:anywhere] text-text-primary">
          {entry.file.content}
        </pre>
      )}
      {entry.file.truncated && (
        <p className="text-caption text-text-muted">{t('task.filesTruncated')}</p>
      )}
    </div>
  );
}

/**
 * Zero-modal artifact & execution-step workbench:
 * - Desktop (`desktop-split`): direct wide right split pane beside the reading stream.
 * - 420px side panel (`panel-in-place`) and Phone (`phone-in-place`): full-height in-place
 *   sub-view with `‹ 返回进展`, keeping the bottom composer live for `+ 提问` line quotes.
 */
export function TaskArtifactWorkbench({
  task,
  mode,
  workbench,
  diff,
  parsedDiff,
  researchData,
  canPreviewWorkspace,
  hasRepository,
  workspaceFiles,
  outputFiles,
  toolSteps,
  liveStepOutputs,
  stepHeadings,
  pendingApprovalsCount = 0,
  onOpenPendingApproval,
  onSelectTab,
  onSelectIndex,
  onClose,
  onQuoteLine,
}: {
  task: Task;
  mode: 'desktop-split' | 'panel-in-place' | 'phone-in-place';
  workbench: ArtifactWorkbenchState;
  diff: TaskDiff | undefined;
  parsedDiff: ParsedDiff | undefined;
  researchData: TaskResearch | undefined;
  canPreviewWorkspace: boolean;
  hasRepository: boolean;
  workspaceFiles?: TaskFile[] | undefined;
  outputFiles: readonly TaskFile[];
  toolSteps: readonly TaskStep[];
  liveStepOutputs?: Readonly<Record<number, string>> | undefined;
  stepHeadings?: ReadonlyMap<number, string> | undefined;
  /** Number of pending approvals on this task, surfaced as an in-place cue when inspecting Diff on narrow screens. */
  pendingApprovalsCount?: number | undefined;
  onOpenPendingApproval?: (() => void) | undefined;
  onSelectTab: (tab: ArtifactTab) => void;
  onSelectIndex: (index: number) => void;
  onClose: () => void;
  onQuoteLine?: ((quote: QuotedDiffLine) => void) | undefined;
}) {
  const [previewModes, setPreviewModes] = useState<Record<string, boolean>>({});
  const [diffLayout, setDiffLayout] = useState<'unified' | 'split'>('unified');
  const [previewCache, setPreviewCache] = useState<Record<string, PreviewCacheEntry>>({});
  const requestedPreviewsRef = useRef<Set<string>>(new Set());
  const bodyScrollRef = useRef<HTMLDivElement>(null);
  const fileRowRef = useRef<HTMLElement>(null);

  const files = parsedDiff?.files ?? [];
  const sources = researchData?.sources ?? [];
  const diffFileLabels = useMemo(() => disambiguateFilePaths(files.map((f) => f.path)), [files]);
  const outputFileLabels = useMemo(
    () => disambiguateFilePaths(outputFiles.map((f) => f.path)),
    [outputFiles],
  );
  const hasDiff = Boolean(
    diff && parsedDiff && (files.length > 0 || diff.stat.trim() || diff.patch.trim()),
  );
  const hasSources = sources.length > 0;
  const hasSteps = toolSteps.length > 0;
  const toolStepCount = toolSteps.filter((s) => s.kind !== 'thought' && s.kind !== 'text').length;
  const activeOutput =
    workbench.tab === 'files' && outputFiles.length > 0
      ? outputFiles[Math.min(workbench.index, outputFiles.length - 1)]
      : undefined;
  const outputIsImage = activeOutput
    ? classifyTaskFilePreview(activeOutput.path) === 'image'
    : false;

  // Reset mode preferences only when switching to a different task; keep user's view toggles sticky
  // across turn/status transitions while refreshing stale cached file contents.
  useEffect(() => {
    setPreviewModes({});
    setDiffLayout('unified');
  }, [task.id]);

  const isTerminalTask =
    task.status === 'done' || task.status === 'failed' || task.status === 'stopped';
  useEffect(() => {
    requestedPreviewsRef.current = new Set();
    setPreviewCache({});
  }, [task.id, task.turnCount, isTerminalTask]);

  useEffect(() => {
    if (!diff?.patch) return;
    const changed = new Set((parsedDiff?.files ?? []).map((f) => f.path));
    if (changed.size === 0) return;
    for (const p of changed) requestedPreviewsRef.current.delete(p);
    setPreviewCache((prev) => {
      let mutated = false;
      const next = { ...prev };
      for (const p of changed) {
        if (p in next) {
          delete next[p];
          mutated = true;
        }
      }
      return mutated ? next : prev;
    });
  }, [diff?.patch, parsedDiff]);

  const loadPreview = (path: string) => {
    if (requestedPreviewsRef.current.has(path)) return;
    requestedPreviewsRef.current.add(path);
    setPreviewCache((prev) => ({ ...prev, [path]: { state: 'loading' } }));
    void taskFile(task.id, path).then((res) => {
      setPreviewCache((prev) => ({
        ...prev,
        [path]: res.ok
          ? { state: 'ready', file: res.value }
          : { state: 'error', message: res.message ?? t('task.filesNotFound') },
      }));
    });
  };

  const activeFile =
    workbench.tab === 'diff' && files.length > 0
      ? files[Math.min(workbench.index, files.length - 1)]
      : undefined;
  const activeSource =
    workbench.tab === 'sources' && sources.length > 0
      ? sources[Math.min(workbench.index, sources.length - 1)]
      : undefined;

  const activeFilePreviewMode = activeFile
    ? (previewModes[activeFile.path] ?? defaultDiffPreviewMode(activeFile))
    : false;

  const activeSourcePreviewPath = activeSource
    ? previewableSourceFilePath(activeSource, {
        canPreviewWorkspace,
        workspaceFiles,
        hasRepository,
      })
    : undefined;
  const downloadPath =
    activeOutput?.path ?? (workbench.tab === 'sources' ? activeSourcePreviewPath : undefined);

  // Fetch Markdown diff preview automatically when active file is in preview mode.
  useEffect(() => {
    if (activeFile && isMarkdownDiffFile(activeFile) && activeFilePreviewMode) {
      loadPreview(activeFile.path);
    }
  }, [activeFile?.path, activeFilePreviewMode, task.id]);

  // Fetch workspace source file preview automatically when viewing a previewable source.
  useEffect(() => {
    if (workbench.tab === 'sources' && activeSourcePreviewPath) {
      loadPreview(activeSourcePreviewPath);
    }
  }, [workbench.tab, activeSourcePreviewPath, task.id]);

  // Text files load as soon as they are shown; images come straight from the task's image URL.
  useEffect(() => {
    if (activeOutput && !outputIsImage) loadPreview(activeOutput.path);
  }, [activeOutput?.path, outputIsImage, task.id, task.turnCount, task.status]);

  // Reset scroll smoothly (respecting reduced motion) when switching files/sources/tabs.
  useEffect(() => {
    const el = bodyScrollRef.current;
    if (!el) return;
    el.scrollTop = 0;
  }, [workbench.tab, workbench.index]);

  const { checkOverflow: checkFileRowOverflow, style: fileRowFadeStyle } = useHorizontalOverflow(
    fileRowRef,
    `${workbench.tab}:${files.length}:${outputFiles.length}:${sources.length}`,
  );

  // A file opened from a link or a card may sit past the edge of its row: bring its name into view.
  useEffect(() => {
    const row = fileRowRef.current;
    const current = row?.querySelector<HTMLElement>('[aria-current]');
    if (!row || !current) return;
    const rowBox = row.getBoundingClientRect();
    const box = current.getBoundingClientRect();
    const gap = 12;
    if (box.left < rowBox.left + gap) row.scrollLeft -= rowBox.left + gap - box.left;
    else if (box.right > rowBox.right - gap) row.scrollLeft += box.right - rowBox.right + gap;
    checkFileRowOverflow();
  }, [workbench.tab, workbench.index, activeOutput?.path, checkFileRowOverflow]);

  const availableTabs: { id: ArtifactTab; label: string }[] = [];
  if (hasDiff) {
    availableTabs.push({
      id: 'diff',
      label:
        files.length > 0
          ? `${t('task.artifact.tabDiff')} ${files.length}`
          : t('task.artifact.tabDiff'),
    });
  }
  if (!hasDiff && outputFiles.length > 0) {
    availableTabs.push({
      id: 'files',
      label: `${t('task.artifact.tabFiles')} ${outputFiles.length}`,
    });
  }
  if (hasSources) {
    availableTabs.push({
      id: 'sources',
      label: `${t('task.artifact.tabSources')} ${sources.length}`,
    });
  }
  if (hasSteps) {
    availableTabs.push({
      id: 'steps',
      label:
        toolStepCount > 0
          ? `${t('task.artifact.tabSteps')} ${toolStepCount}`
          : t('task.artifact.tabSteps'),
    });
  }

  const isInPlace = mode !== 'desktop-split';
  const showMdToggle = Boolean(activeFile && isMarkdownDiffFile(activeFile));
  const showSplitToggle = Boolean(
    mode === 'desktop-split' &&
    workbench.tab === 'diff' &&
    activeFile &&
    activeFile.lines.length > 0 &&
    !(showMdToggle && activeFilePreviewMode),
  );
  const useSplitView = showSplitToggle && diffLayout === 'split';
  const externalSourceUrl = activeSource ? safeSourceExternalUrl(activeSource.url) : undefined;
  const activeFileParts = activeFile ? splitFilePath(activeFile.path) : undefined;

  return (
    <aside
      aria-label={t('task.artifact.workbenchLabel')}
      className={
        mode === 'desktop-split'
          ? 'flex h-full min-h-0 min-w-88 shrink-0 flex-col overflow-hidden border-l border-line bg-surface-card ' +
            (useSplitView ? 'w-[58%] max-w-[920px]' : 'w-[54%] max-w-[780px]')
          : 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface-card'
      }
    >
      {/* Workbench Header Bar */}
      <div className="flex min-h-12 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface-page px-3 tablet:px-4">
        <div className="flex min-w-0 items-center gap-2">
          {isInPlace && (
            <button
              type="button"
              onClick={onClose}
              className="-ml-1 inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-1 rounded-row px-2 text-secondary font-medium text-accent transition-colors hover:bg-surface-sunken"
            >
              <CaretLeft aria-hidden size={16} />
              <span>{t('task.artifact.backToStream')}</span>
            </button>
          )}

          {availableTabs.length > 1 ? (
            <div role="tablist" className="inline-flex items-center gap-1">
              {availableTabs.map((tabItem) => {
                const selected = workbench.tab === tabItem.id;
                return (
                  <button
                    key={tabItem.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => onSelectTab(tabItem.id)}
                    className={
                      'inline-flex min-h-9 shrink-0 cursor-pointer items-center rounded-button px-2.5 text-caption font-medium transition-colors ' +
                      (selected
                        ? 'bg-surface-card text-text-primary border border-line'
                        : 'text-text-secondary hover:bg-surface-sunken hover:text-text-primary')
                    }
                  >
                    {tabItem.label}
                  </button>
                );
              })}
            </div>
          ) : (
            !isInPlace && (
              <span className="inline-flex min-w-0 items-center gap-2 text-secondary font-semibold text-text-primary">
                {workbench.tab === 'diff' ? (
                  <GitDiff aria-hidden size={16} className="shrink-0 text-text-secondary" />
                ) : workbench.tab === 'files' ? (
                  <Files aria-hidden size={16} className="shrink-0 text-text-secondary" />
                ) : workbench.tab === 'sources' ? (
                  <Globe aria-hidden size={16} className="shrink-0 text-text-secondary" />
                ) : (
                  <ListChecks aria-hidden size={16} className="shrink-0 text-text-secondary" />
                )}
                <span className="truncate">
                  {workbench.tab === 'diff'
                    ? files.length > 0
                      ? t('task.artifact.changesTitle', { count: files.length })
                      : t('task.artifact.changesTitleBare')
                    : workbench.tab === 'files'
                      ? t('task.artifact.filesTitle', { count: outputFiles.length })
                      : workbench.tab === 'sources'
                        ? t('task.p4.sourcesTitle', { count: sources.length })
                        : t('task.session.stepsDialogTitle')}
                </span>
              </span>
            )
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {showSplitToggle && <DiffLayoutToggle layout={diffLayout} onChange={setDiffLayout} />}

          {showMdToggle && activeFile && (
            <MdModeToggle
              previewMode={activeFilePreviewMode}
              onTogglePreview={(nextMode) => {
                setPreviewModes((prev) => ({ ...prev, [activeFile.path]: nextMode }));
                if (nextMode) loadPreview(activeFile.path);
              }}
            />
          )}

          {workbench.tab === 'sources' && externalSourceUrl && (
            <a
              href={externalSourceUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-9 items-center gap-1 rounded-button px-2 text-caption font-medium text-accent transition-colors hover:bg-surface-sunken"
            >
              <span>{t('task.artifact.openExternal')}</span>
              <ArrowSquareOut aria-hidden size={14} />
            </a>
          )}

          {downloadPath && (
            <a
              href={taskFileDownloadUrl(task.id, downloadPath)}
              download
              aria-label={`${t('task.downloadFile')} ${downloadPath}`}
              title={t('task.downloadFile')}
              className="flex size-9 shrink-0 items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
            >
              <DownloadSimple aria-hidden size={18} />
            </a>
          )}

          {!isInPlace && (
            <button
              type="button"
              onClick={onClose}
              aria-label={t('task.artifact.closeWorkbench')}
              title={t('task.artifact.closeWorkbench')}
              className="flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
            >
              <X aria-hidden size={18} />
            </button>
          )}
        </div>
      </div>

      {isInPlace && pendingApprovalsCount > 0 && onOpenPendingApproval && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-status-needs-you-soft px-3 py-1.5">
          <span className="inline-flex min-w-0 items-center gap-2 text-caption font-medium text-text-primary">
            <span aria-hidden className="size-2 shrink-0 rounded-full bg-status-needs-you" />
            <span className="truncate">
              {pendingApprovalsCount === 1
                ? t('task.artifact.pendingBannerOne')
                : t('task.artifact.pendingBanner', { count: pendingApprovalsCount })}
            </span>
          </span>
          <button
            type="button"
            onClick={onOpenPendingApproval}
            className="inline-flex min-h-9 shrink-0 cursor-pointer items-center gap-1 rounded-button bg-accent px-3 text-caption font-medium text-accent-on transition-opacity hover:opacity-90"
          >
            {t('task.artifact.pendingAction')}
          </button>
        </div>
      )}

      {/* Horizontal File / Source Switcher Strip */}
      {workbench.tab === 'diff' && files.length > 0 && (
        <nav
          aria-label={t('task.diffJumpToFile')}
          ref={fileRowRef}
          onScroll={checkFileRowOverflow}
          style={fileRowFadeStyle}
          className="pa-no-scrollbar flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-line bg-surface-page px-3 py-1.5"
        >
          {files.map((file, idx) => {
            const label = diffFileLabels[idx] ?? splitFilePath(file.path).name;
            const selected = idx === Math.min(workbench.index, files.length - 1);
            return (
              <button
                key={file.path}
                type="button"
                title={file.path}
                aria-current={selected || undefined}
                onClick={() => onSelectIndex(idx)}
                className={
                  'inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-button px-3 text-caption transition-colors ' +
                  (selected
                    ? 'border border-line bg-surface-card font-semibold text-text-primary'
                    : 'text-text-secondary hover:bg-surface-sunken hover:text-text-primary')
                }
              >
                <span className="max-w-56 truncate font-mono">{label}</span>
                <DiffCounts added={file.added} removed={file.removed} />
              </button>
            );
          })}
        </nav>
      )}

      {workbench.tab === 'files' && outputFiles.length > 1 && (
        <nav
          aria-label={t('task.artifact.filesTitle', { count: outputFiles.length })}
          ref={fileRowRef}
          onScroll={checkFileRowOverflow}
          style={fileRowFadeStyle}
          className="pa-no-scrollbar flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-line bg-surface-page px-3 py-1.5"
        >
          {outputFiles.map((file, idx) => {
            const selected = file.path === activeOutput?.path;
            return (
              <button
                key={file.path}
                type="button"
                title={file.path}
                aria-current={selected || undefined}
                onClick={() => onSelectIndex(idx)}
                className={
                  'inline-flex min-h-11 max-w-56 shrink-0 cursor-pointer items-center rounded-button px-3 font-mono text-caption transition-colors ' +
                  (selected
                    ? 'border border-line bg-surface-card font-semibold text-text-primary'
                    : 'text-text-secondary hover:bg-surface-sunken hover:text-text-primary')
                }
              >
                <span className="truncate">
                  {outputFileLabels[idx] ?? splitFilePath(file.path).name}
                </span>
              </button>
            );
          })}
        </nav>
      )}

      {workbench.tab === 'sources' && sources.length > 0 && (
        <nav
          aria-label={t('task.p4.sourcesTitle', { count: sources.length })}
          ref={fileRowRef}
          onScroll={checkFileRowOverflow}
          style={fileRowFadeStyle}
          className="pa-no-scrollbar flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-line bg-surface-page px-3 py-1.5"
        >
          {sources.map((src, idx) => {
            const selected = idx === Math.min(workbench.index, sources.length - 1);
            return (
              <button
                key={`${src.ref}-${idx}`}
                type="button"
                title={src.ref}
                aria-current={selected || undefined}
                onClick={() => onSelectIndex(idx)}
                className={
                  'inline-flex min-h-11 max-w-56 shrink-0 cursor-pointer items-center rounded-button px-3 font-mono text-caption transition-colors ' +
                  (selected
                    ? 'border border-line bg-surface-card font-semibold text-text-primary'
                    : 'text-text-secondary hover:bg-surface-sunken hover:text-text-primary')
                }
              >
                <span className="truncate">{src.ref}</span>
              </button>
            );
          })}
        </nav>
      )}

      {/* Scrollable Workbench Content */}
      <div
        ref={bodyScrollRef}
        className="qk-gutter min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto bg-surface-card"
      >
        {workbench.tab === 'diff' && activeFile && (
          <div className="flex min-w-0 flex-col">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-surface-page/50 px-4 py-2">
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className="min-w-0 font-mono text-caption break-all text-text-primary"
                  title={activeFile.path}
                >
                  {activeFileParts?.dir ? (
                    <>
                      <span className="text-text-muted">{activeFileParts.dir}</span>
                      <span className="font-semibold">{activeFileParts.name}</span>
                    </>
                  ) : (
                    <span className="font-semibold">{activeFile.path}</span>
                  )}
                </span>
                {activeFile.status === 'added' && (
                  <span className="shrink-0 rounded-mark bg-diff-added/10 px-1.5 py-0.5 text-caption text-diff-added">
                    {t('task.diffAddedBadge')}
                  </span>
                )}
                {activeFile.status === 'deleted' && (
                  <span className="shrink-0 rounded-mark bg-diff-removed/10 px-1.5 py-0.5 text-caption text-diff-removed">
                    {t('task.diffDeletedBadge')}
                  </span>
                )}
              </div>
              <DiffCounts added={activeFile.added} removed={activeFile.removed} />
            </div>

            {showMdToggle && activeFilePreviewMode ? (
              <div className="min-w-0 p-5">
                {(() => {
                  const entry = previewCache[activeFile.path];
                  if (!entry || entry.state === 'loading') {
                    return (
                      <p className="inline-flex items-center gap-2 text-caption text-text-muted">
                        <WorkingRing size="xs" tone="accent" />
                        {t('task.diffLoadingPreview')}
                      </p>
                    );
                  }
                  if (entry.state === 'error') {
                    return <p className="text-caption text-status-failed">{entry.message}</p>;
                  }
                  return (
                    <>
                      <RichText>{entry.file.content}</RichText>
                      {entry.file.truncated && (
                        <p className="mt-3 text-caption text-text-muted">
                          {t('task.filesTruncated')}
                        </p>
                      )}
                    </>
                  );
                })()}
              </div>
            ) : activeFile.lines.length > 0 ? (
              <>
                {useSplitView ? (
                  <SplitPatchBlock
                    path={activeFile.path}
                    lines={activeFile.lines}
                    onQuoteLine={onQuoteLine}
                  />
                ) : (
                  <PatchBlock
                    path={activeFile.path}
                    lines={activeFile.lines}
                    wrapLines={isProseFile(activeFile.path)}
                    onQuoteLine={onQuoteLine}
                  />
                )}
                {onQuoteLine && (
                  <p className="hidden border-t border-line bg-surface-page px-4 py-2 text-caption text-text-muted desktop:block">
                    {t('task.artifact.quoteLineHint')}
                  </p>
                )}
              </>
            ) : (
              diff?.stat && (
                <div className="p-4">
                  <pre
                    tabIndex={0}
                    className="overflow-x-auto rounded-mark bg-surface-sunken p-3 font-mono text-caption whitespace-pre text-text-secondary"
                  >
                    {diff.stat}
                  </pre>
                </div>
              )
            )}

            {diff?.truncated && (
              <p className="border-t border-line px-4 py-2 text-caption text-text-muted">
                {t('task.diffTruncated')}
              </p>
            )}
          </div>
        )}

        {workbench.tab === 'diff' && !activeFile && diff?.stat && (
          <div className="p-4">
            <pre
              tabIndex={0}
              className="overflow-x-auto rounded-mark bg-surface-sunken p-3 font-mono text-caption whitespace-pre text-text-secondary"
            >
              {diff.stat}
            </pre>
          </div>
        )}

        {workbench.tab === 'sources' && activeSource && (
          <div className="flex min-w-0 flex-col gap-3 p-5">
            <div className="flex flex-col gap-1 border-b border-line pb-3">
              <span className="font-mono text-body font-semibold [overflow-wrap:anywhere] text-text-primary">
                {activeSource.ref}
              </span>
              <span className="text-caption text-text-secondary">
                {formatResearchSourceMeta(activeSource)}
              </span>
            </div>

            {activeSourcePreviewPath ? (
              <FilePreview entry={previewCache[activeSourcePreviewPath]} />
            ) : externalSourceUrl ? (
              <div className="flex flex-col items-start gap-3">
                <a
                  href={externalSourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex min-h-11 items-center gap-2 rounded-button border border-line bg-surface-page px-4 text-secondary font-medium text-accent transition-colors hover:bg-surface-sunken"
                >
                  <span>{t('task.artifact.openExternal')}</span>
                  <ArrowSquareOut aria-hidden size={16} />
                </a>
                <p className="font-mono text-caption [overflow-wrap:anywhere] text-text-muted">
                  {externalSourceUrl}
                </p>
              </div>
            ) : (
              <p className="text-secondary text-text-muted">
                {t('task.artifact.sourceReadOnlyNote')}
              </p>
            )}
          </div>
        )}

        {activeOutput && (
          <div className="flex min-w-0 flex-col gap-3 p-5">
            <span className="border-b border-line pb-3 font-mono text-caption font-medium break-all text-text-primary">
              {activeOutput.path}
            </span>
            {outputIsImage ? (
              <img
                src={taskImageUrl(task.id, activeOutput.path)}
                alt={activeOutput.path}
                className="max-w-full self-start rounded-card border border-line bg-surface-sunken"
              />
            ) : (
              <FilePreview entry={previewCache[activeOutput.path]} />
            )}
          </div>
        )}

        {workbench.tab === 'steps' && (
          <div className="px-4 py-3">
            <TaskStepsList
              steps={toolSteps}
              liveOutputs={liveStepOutputs}
              headings={stepHeadings}
            />
          </div>
        )}
      </div>
    </aside>
  );
}
