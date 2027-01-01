// Markdown for the assistant's replies and the daily brief (DESIGN 6, 10; Today redesign §5.4):
// the same on every surface, streams without reflowing finished blocks, keeps tables and code
// blocks horizontally scrollable with a fade hint, and folds code blocks longer than 12 lines.
// Raw HTML is never rendered, unsafe link protocols are stripped, and built-in Streamdown controls
// are disabled so every element uses our tokens and string catalog.
import { parseMermaidDiagram, resolveMarkdownImageUrl } from '@quokka/client-core';
import { t } from '@quokka/strings';
import { ArrowsClockwise, CaretDown, ImageBroken } from '@phosphor-icons/react';
import { cjk } from '@streamdown/cjk';
import {
  isValidElement,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Streamdown, defaultUrlTransform, type Components } from 'streamdown';
import {
  CODE_FOLD_LINES,
  countCodeLines,
  extractMarkdownSections,
  type MarkdownSection,
} from '../lib/chat-helpers.ts';
import { useMarkdownMedia } from './markdown-context.tsx';
import { MermaidBlock } from './mermaid.tsx';
import { CopyButton, WorkingRing } from './ui.tsx';

export { CODE_FOLD_LINES, countCodeLines, extractMarkdownSections, type MarkdownSection };

const SAFE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const RIGHT_FADE_MASK = 'linear-gradient(to right, currentColor calc(100% - 40px), transparent)';
const BOTTOM_FADE_MASK = 'linear-gradient(to bottom, currentColor 70%, transparent)';

function safeHref(href: string | undefined): string | undefined {
  if (!href) return undefined;
  try {
    const url = new URL(href);
    return SAFE_PROTOCOLS.has(url.protocol) ? href : undefined;
  } catch {
    return undefined;
  }
}

function extractLanguage(children: ReactNode): string {
  if (isValidElement<{ className?: string }>(children)) {
    const cls = children.props.className ?? '';
    const match = /\blanguage-([\w.+-]+)/.exec(cls);
    if (match?.[1]) return match[1];
  }
  return '';
}

function extractNodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return '';
}

/** Track whether a horizontally scrollable block has more content off to its right edge. */
function useRightEdgeOverflow(ref: React.RefObject<HTMLElement | null>, deps: unknown[]) {
  const [hasMore, setHasMore] = useState(false);

  const check = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const next = el.scrollWidth - el.clientWidth - el.scrollLeft > 4;
    setHasMore((prev) => (prev === next ? prev : next));
  }, [ref]);

  useEffect(() => {
    check();
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [check, ref, ...deps]);

  return { hasMore, check };
}

function CodeBlock({
  children,
  streaming = false,
  surface = 'default',
}: {
  children?: ReactNode;
  streaming?: boolean;
  surface?: 'default' | 'sunken';
}) {
  const preRef = useRef<HTMLPreElement>(null);
  const toggleBtnRef = useRef<HTMLButtonElement>(null);
  const collapseAnchorRef = useRef<{ scroller: HTMLElement; topOffset: number } | null>(null);
  const lang = extractLanguage(children);
  const rawText = useMemo(() => extractNodeText(children), [children]);
  const isMermaid = !streaming && lang.toLowerCase() === 'mermaid';
  const hasMermaidDiagram = useMemo(
    () => (isMermaid ? parseMermaidDiagram(rawText) !== null : false),
    [isMermaid, rawText],
  );
  const lineCount = useMemo(() => countCodeLines(rawText), [rawText]);
  const foldable = !streaming && lineCount > CODE_FOLD_LINES;
  const [expanded, setExpanded] = useState(false);
  const folded = foldable && !expanded;

  const { hasMore, check } = useRightEdgeOverflow(preRef, [rawText, expanded]);

  // Collapsing keeps the toggle button under the pointer/finger (Today redesign §5.4).
  useLayoutEffect(() => {
    const anchor = collapseAnchorRef.current;
    if (!anchor || expanded) return;
    collapseAnchorRef.current = null;
    const btn = toggleBtnRef.current;
    if (!btn) return;
    const btnTop = btn.getBoundingClientRect().top - anchor.scroller.getBoundingClientRect().top;
    anchor.scroller.scrollTop += btnTop - anchor.topOffset;
  }, [expanded]);

  if (hasMermaidDiagram) {
    return <MermaidBlock source={rawText} surface={surface} />;
  }

  const handleToggle = () => {
    const next = !expanded;
    if (!next && toggleBtnRef.current) {
      const scroller = toggleBtnRef.current.closest<HTMLElement>('[data-chat-scroller]');
      if (scroller) {
        const topOffset =
          toggleBtnRef.current.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        collapseAnchorRef.current = { scroller, topOffset };
      }
    }
    setExpanded(next);
  };

  const regionLabel = lang
    ? t('chat.code.scrollRegion', { lang })
    : t('chat.code.scrollRegionPlain');

  return (
    <div
      data-code=""
      className={
        'w-full min-w-0 max-w-full overflow-hidden rounded-card ' +
        (surface === 'sunken' ? 'border border-line bg-surface-card' : 'bg-surface-sunken')
      }
    >
      <div className="flex min-h-11 items-center justify-between gap-2 pr-1 pl-4">
        <span className="truncate font-mono text-secondary text-text-muted">{lang}</span>
        <CopyButton
          text={() => preRef.current?.textContent ?? rawText}
          label={t('assistant.copy')}
          copiedLabel={t('assistant.copied')}
          className="min-h-11 px-3 text-secondary text-text-secondary"
        />
      </div>
      <div style={folded ? { maskImage: BOTTOM_FADE_MASK } : undefined}>
        <pre
          ref={preRef}
          onScroll={check}
          tabIndex={0}
          role="region"
          aria-label={regionLabel}
          style={hasMore ? { maskImage: RIGHT_FADE_MASK } : undefined}
          className={
            'pa-no-scrollbar overflow-x-auto overscroll-x-contain px-4 pt-1 pb-4 font-mono text-secondary whitespace-pre [&_code]:bg-transparent [&_code]:p-0 ' +
            (folded ? 'max-h-72 overflow-y-hidden' : '')
          }
        >
          {children}
        </pre>
      </div>
      {foldable && (
        <button
          ref={toggleBtnRef}
          type="button"
          onClick={handleToggle}
          aria-expanded={expanded}
          className="flex min-h-13 w-full cursor-pointer items-center justify-center gap-2 border-t border-line text-body font-medium text-text-primary transition-colors hover:bg-surface-card"
        >
          <span>
            {expanded ? t('chat.code.collapse') : t('chat.code.expandAll', { count: lineCount })}
          </span>
          <CaretDown
            aria-hidden
            size={16}
            className={
              'shrink-0 transition-transform motion-reduce:transition-none ' +
              (expanded ? 'rotate-180' : '')
            }
          />
        </button>
      )}
    </div>
  );
}

function ScrollableTable({ children, reading }: { children?: ReactNode; reading: boolean }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const { hasMore, check } = useRightEdgeOverflow(scrollRef, [children]);

  return (
    <div className="w-full min-w-0 max-w-full">
      <div
        ref={scrollRef}
        data-wide="table"
        onScroll={check}
        tabIndex={0}
        role="region"
        aria-label={t('chat.table.scrollRegion')}
        style={hasMore ? { maskImage: RIGHT_FADE_MASK } : undefined}
        className="pa-no-scrollbar w-full min-w-0 max-w-full overflow-x-auto overscroll-x-contain"
      >
        <table
          className={
            'w-max min-w-full border-collapse text-left ' +
            (reading ? 'text-body' : 'text-secondary')
          }
        >
          {children}
        </table>
      </div>
    </div>
  );
}

function MarkdownImage({
  src,
  alt,
  taskId,
  onPreview,
}: {
  src?: string | undefined;
  alt?: string | undefined;
  taskId?: string | undefined;
  onPreview?: ((url: string, alt?: string) => void) | undefined;
}) {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  const isStreamingIncomplete = src === 'streamdown:incomplete-image';
  const resolved = useMemo(
    () =>
      isStreamingIncomplete ? undefined : resolveMarkdownImageUrl(src, taskId ? { taskId } : {}),
    [src, taskId, isStreamingIncomplete],
  );
  useEffect(() => {
    setFailed(false);
    setLoaded(false);
    setRetrySeq(0);
  }, [resolved?.url]);

  if (isStreamingIncomplete) {
    return (
      <span className="my-1 inline-flex items-center gap-2 rounded-mark border border-line bg-surface-sunken px-2.5 py-1 text-caption text-text-muted">
        <WorkingRing size="sm" tone="muted" />
        <span>{alt?.trim() || t('assistant.imageLoading')}</span>
      </span>
    );
  }
  if (!resolved) {
    const trimmedAlt = alt?.trim();
    return (
      <span className="my-1 inline-flex items-center gap-1.5 rounded-mark border border-line bg-surface-sunken px-2 py-0.5 text-caption text-text-muted">
        <ImageBroken aria-hidden size={14} className="shrink-0" />
        <span>
          {trimmedAlt
            ? t('assistant.imageUnavailableWithAlt', { alt: trimmedAlt })
            : t('assistant.imageUnavailable')}
        </span>
      </span>
    );
  }
  const label = alt?.trim() || t('assistant.imageAlt');
  const displayUrl =
    retrySeq > 0
      ? `${resolved.url}${resolved.url.includes('?') ? '&' : '?'}qk_retry=${retrySeq}`
      : resolved.url;
  if (failed) {
    return (
      <span className="my-1 inline-flex items-center gap-2 rounded-mark border border-line bg-surface-sunken px-2 py-0.5 text-caption text-text-muted">
        <ImageBroken aria-hidden size={14} className="shrink-0" />
        <span>{alt?.trim() || t('assistant.imageLoadFailed')}</span>
        <button
          type="button"
          onClick={() => {
            setFailed(false);
            setLoaded(false);
            setRetrySeq((n) => n + 1);
          }}
          className="inline-flex cursor-pointer items-center gap-1 rounded-mark px-1.5 py-0.5 text-caption font-medium text-text-secondary transition-colors hover:bg-surface-card hover:text-text-primary"
        >
          <ArrowsClockwise aria-hidden size={12} />
          {t('assistant.imageRetry')}
        </button>
      </span>
    );
  }
  const imgClass =
    'block max-h-96 max-w-full object-contain transition-opacity duration-150 motion-reduce:transition-none ' +
    (loaded ? 'opacity-100' : 'min-h-24 min-w-36 opacity-0');
  if (onPreview) {
    return (
      <button
        type="button"
        onClick={() => onPreview(resolved.url, alt)}
        aria-label={t('assistant.imagePreview')}
        className="my-1 inline-block max-w-full cursor-pointer overflow-hidden rounded-card border border-line bg-surface-sunken align-top transition-opacity hover:opacity-90"
      >
        <img
          key={retrySeq}
          src={displayUrl}
          alt={label}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onLoad={() => setLoaded(true)}
          onError={() => setFailed(true)}
          className={imgClass}
        />
      </button>
    );
  }
  return (
    <span className="my-1 inline-block max-w-full overflow-hidden rounded-card border border-line bg-surface-sunken align-top">
      <img
        key={retrySeq}
        src={displayUrl}
        alt={label}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onLoad={() => setLoaded(true)}
        onError={() => setFailed(true)}
        className={imgClass}
      />
    </span>
  );
}

/** A link to a file in the task's workspace opens it on the page; any other unsafe link is text. */
function WorkspaceFileLink({ href, children }: { href?: string | undefined; children: ReactNode }) {
  const { fileForLink, onOpenFile } = useMarkdownMedia();
  const path = href && onOpenFile ? fileForLink?.(href) : undefined;
  if (!path || !onOpenFile) return <span>{children}</span>;
  return (
    <button
      type="button"
      title={path}
      onClick={() => onOpenFile(path)}
      className="inline cursor-pointer text-left break-all text-accent underline"
    >
      {children}
    </button>
  );
}

function buildComponents(options: {
  reading: boolean;
  nested: boolean;
  compact: boolean;
  surface: 'default' | 'sunken';
  streaming: boolean;
  sectionPrefix?: string;
  sectionOffset?: number;
  sectionTitlesRef: { current: string[] | undefined };
  headingCounter: { current: number };
  taskIdRef: { current: string | undefined };
  onPreviewRef: { current: ((src: string, alt?: string) => void) | undefined };
}): Components {
  const {
    reading,
    nested,
    compact,
    surface,
    streaming,
    sectionPrefix,
    sectionOffset = 0,
    sectionTitlesRef,
    headingCounter,
    taskIdRef,
    onPreviewRef,
  } = options;
  const proseClass = compact ? 'text-secondary' : reading ? 'text-reading' : 'text-body';
  // Inside a block that has its own heading, a heading is never larger than the text around it.
  const nestedHeading = `${proseClass} font-semibold [overflow-wrap:anywhere] first:mt-0 last:mb-0`;

  return {
    p: ({ children }) => <p className={`[overflow-wrap:anywhere] ${proseClass}`}>{children}</p>,
    a: ({ children, href }) => {
      const target = safeHref(href);
      return target ? (
        <a
          href={target}
          target="_blank"
          rel="noreferrer"
          className="text-accent underline break-all"
        >
          {children}
        </a>
      ) : (
        <WorkspaceFileLink href={href}>{children}</WorkspaceFileLink>
      );
    },
    strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
    ul: ({ children }) => (
      <ul
        className={
          'flex list-disc flex-col [&_ol]:mt-2 [&_ol]:gap-2 [&_ul]:mt-2 [&_ul]:gap-2 ' +
          (compact ? 'gap-1.5 pl-5' : reading ? 'gap-2 pl-6' : 'gap-3 pl-5')
        }
      >
        {children}
      </ul>
    ),
    ol: ({ children }) => (
      <ol
        className={
          'flex list-decimal flex-col marker:font-medium marker:text-text-muted marker:tabular-nums [&_ol]:mt-2 [&_ol]:gap-2 [&_ul]:mt-2 [&_ul]:gap-2 ' +
          (compact ? 'gap-1.5 pl-5' : reading ? 'gap-2 pl-7' : 'gap-3 pl-5')
        }
      >
        {children}
      </ol>
    ),
    li: ({ children }) => (
      <li className={`[overflow-wrap:anywhere] ${proseClass} [&>p+p]:mt-2`}>{children}</li>
    ),
    h1: ({ children }) =>
      nested ? (
        <h3 className={`mt-4 -mb-1 ${nestedHeading}`}>{children}</h3>
      ) : (
        <h3 className="mt-5 -mb-1 text-title font-semibold [overflow-wrap:anywhere] first:mt-0 last:mb-0">
          {children}
        </h3>
      ),
    h2: ({ children }) => {
      const sectionTitles = sectionTitlesRef.current;
      const renderedTitle = extractNodeText(children).replace(/\s+/g, ' ').trim();
      let idx = sectionTitles ? sectionTitles.indexOf(renderedTitle) : -1;
      if (idx < 0) {
        idx = headingCounter.current++;
      } else if (sectionTitles && sectionTitles.indexOf(renderedTitle, idx + 1) >= 0) {
        idx = headingCounter.current++ % sectionTitles.length;
      }
      const sectionTitle = sectionTitles?.[idx] ?? renderedTitle;
      const anchorId = sectionPrefix ? `${sectionPrefix}-h-${sectionOffset + idx}` : undefined;
      return (
        <h2
          data-id={anchorId}
          data-section={anchorId ? sectionTitle : undefined}
          tabIndex={anchorId ? -1 : undefined}
          className={
            'font-semibold [overflow-wrap:anywhere] outline-none first:mt-0 last:mb-0 ' +
            (nested
              ? `mt-4 -mb-1 ${proseClass}`
              : reading
                ? 'mt-5 -mb-1 text-title'
                : 'mt-3 -mb-1 text-heading')
          }
        >
          {children}
        </h2>
      );
    },
    h3: ({ children }) =>
      nested ? (
        <h3 className={`mt-3 -mb-1 ${nestedHeading}`}>{children}</h3>
      ) : (
        <h3 className="mt-3 -mb-1 text-heading font-semibold [overflow-wrap:anywhere] first:mt-0 last:mb-0">
          {children}
        </h3>
      ),
    h4: ({ children }) => (
      <h4
        className={`mt-2 -mb-1 ${proseClass} font-semibold [overflow-wrap:anywhere] text-text-secondary first:mt-0 last:mb-0`}
      >
        {children}
      </h4>
    ),
    h5: ({ children }) => (
      <h4
        className={`mt-2 -mb-1 ${proseClass} font-semibold [overflow-wrap:anywhere] text-text-secondary first:mt-0 last:mb-0`}
      >
        {children}
      </h4>
    ),
    h6: ({ children }) => (
      <h4
        className={`mt-2 -mb-1 ${proseClass} font-semibold [overflow-wrap:anywhere] text-text-secondary first:mt-0 last:mb-0`}
      >
        {children}
      </h4>
    ),
    blockquote: ({ children }) =>
      reading ? (
        <blockquote className="min-w-0 rounded-sheet bg-surface-sunken px-4 py-3 [overflow-wrap:anywhere] text-text-secondary">
          {children}
        </blockquote>
      ) : (
        <blockquote className="min-w-0 border-l-2 border-line pl-3 [overflow-wrap:anywhere] text-text-secondary">
          {children}
        </blockquote>
      ),
    code: ({ children, className }) =>
      className ? (
        <code className={className}>{children}</code>
      ) : (
        <code
          className={
            'rounded-mark font-mono [overflow-wrap:anywhere] ' +
            (surface === 'sunken' ? 'bg-surface-card ' : 'bg-surface-sunken ') +
            (reading
              ? 'px-2 py-0.5 text-body'
              : compact
                ? 'px-1 text-caption'
                : 'px-1 text-secondary')
          }
        >
          {children}
        </code>
      ),
    pre: ({ children }) => (
      <CodeBlock streaming={streaming} surface={surface}>
        {children}
      </CodeBlock>
    ),
    table: ({ children }) => <ScrollableTable reading={reading}>{children}</ScrollableTable>,
    thead: ({ children }) => <thead>{children}</thead>,
    tbody: ({ children }) => <tbody>{children}</tbody>,
    tr: ({ children }) => <tr>{children}</tr>,
    th: ({ children, style }) => (
      <th
        style={style}
        className="border-b border-line px-3 py-3 text-left font-semibold whitespace-nowrap"
      >
        {children}
      </th>
    ),
    td: ({ children, style }) => (
      <td
        style={style}
        className="min-w-24 max-w-80 border-b border-line px-3 py-3 align-top break-normal [overflow-wrap:break-word]"
      >
        {children}
      </td>
    ),
    hr: () => <hr className="border-line" />,
    img: ({ src, alt }) => (
      <MarkdownImage
        src={typeof src === 'string' ? src : undefined}
        alt={typeof alt === 'string' ? alt : undefined}
        taskId={taskIdRef.current}
        onPreview={onPreviewRef.current}
      />
    ),
    sup: ({ children }) => <sup>{children}</sup>,
    sub: ({ children }) => <sub>{children}</sub>,
    section: ({ children }) => <section>{children}</section>,
  };
}

const plugins = { cjk };
const rehypePlugins: [] = [];
const linkSafety = { enabled: false } as const;
// Quiet Ink streaming reveal (DESIGN 11): pure opacity fadeIn, <= 150ms, CJK-aware word/char
// staggering with bounded backlog so fast models never fall behind.
const STREAM_ANIMATE = {
  animation: 'fadeIn',
  duration: 150,
  easing: 'ease-out',
  sep: 'word',
  stagger: 16,
  maxBacklogMs: 220,
} as const;

export interface MarkdownProps {
  children: string;
  streaming?: boolean;
  /** Render the inline pulsing streaming caret at the end of the active text block. */
  showCaret?: boolean;
  /** Conversation reading mode: 17px / 1.75 body prose, 20px section headings, quiet tables. */
  reading?: boolean;
  /** Inside a block with its own heading (a task's result): headings stay at body size. */
  nested?: boolean;
  /** Secondary-size prose for compact disclosures (expanded goal / handoff card). */
  compact?: boolean;
  /** Use `'sunken'` when rendered inside a `surface.sunken` container so inline code stays distinct. */
  surface?: 'default' | 'sunken';
  /** Prefix for `data-id` and `data-section` anchors on `h2` headings for the outline. */
  sectionPrefix?: string;
  /** Starting heading index when a single assistant entry renders multiple RichText segments. */
  sectionOffset?: number;
  /** Optional task id to resolve workspace-relative raster image paths in Markdown. */
  taskId?: string | undefined;
  /** Optional full-size preview callback when a Markdown image is clicked. */
  onPreviewImage?: ((src: string, alt?: string) => void) | undefined;
}

export const Markdown = memo(function Markdown({
  children,
  streaming = false,
  showCaret = false,
  reading = false,
  nested = false,
  compact = false,
  surface = 'default',
  sectionPrefix,
  sectionOffset = 0,
  taskId: taskIdProp,
  onPreviewImage: onPreviewProp,
}: MarkdownProps) {
  const mediaCtx = useMarkdownMedia();
  const effectiveTaskId = taskIdProp ?? mediaCtx.taskId;
  const effectiveOnPreview = onPreviewProp ?? mediaCtx.onPreviewImage;
  const taskIdRef = useRef<string | undefined>(effectiveTaskId);
  taskIdRef.current = effectiveTaskId;
  const onPreviewRef = useRef<((src: string, alt?: string) => void) | undefined>(
    effectiveOnPreview,
  );
  onPreviewRef.current = effectiveOnPreview;
  const sectionTitles = useMemo(
    () => (sectionPrefix ? extractMarkdownSections(children).map((s) => s.title) : undefined),
    [children, sectionPrefix],
  );
  // Keep sectionTitles in a ref so `components` stays referentially stable across streaming ticks
  // and Streamdown's block-level memoization never re-renders or remounts completed blocks.
  const sectionTitlesRef = useRef<string[] | undefined>(sectionTitles);
  sectionTitlesRef.current = sectionTitles;
  const headingCounter = useRef(0);
  headingCounter.current = 0;

  const components = useMemo(
    () =>
      buildComponents({
        reading,
        nested,
        compact,
        surface,
        streaming,
        ...(sectionPrefix ? { sectionPrefix } : {}),
        sectionOffset,
        sectionTitlesRef,
        headingCounter,
        taskIdRef,
        onPreviewRef,
      }),
    [reading, nested, compact, surface, streaming, sectionPrefix, sectionOffset, effectiveTaskId],
  );

  return (
    <Streamdown
      mode={streaming ? 'streaming' : 'static'}
      isAnimating={streaming}
      animated={streaming ? STREAM_ANIMATE : false}
      plugins={plugins}
      components={components}
      controls={false}
      linkSafety={linkSafety}
      rehypePlugins={rehypePlugins}
      urlTransform={defaultUrlTransform}
      skipHtml
      className={
        'flex w-full min-w-0 max-w-full flex-col space-y-0 ' +
        (compact ? 'gap-2' : reading ? 'gap-4' : 'gap-3') +
        (streaming && showCaret ? ' qk-stream-caret' : '')
      }
    >
      {children}
    </Streamdown>
  );
});
