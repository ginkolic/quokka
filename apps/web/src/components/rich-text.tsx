// Markdown, loaded on first use so the app's first load stays small; until then the text shows
// as it is, with its line breaks. Calling `preloadMarkdown()` warms the chunk on idle or nav
// intent so switching to Conversation never stalls or flashes plain text.
import { lazy, memo, Suspense, type ComponentType } from 'react';
import type { MarkdownProps } from './markdown.tsx';

let loadedMarkdown: ComponentType<MarkdownProps> | undefined;
let markdownPromise: Promise<{ default: ComponentType<MarkdownProps> }> | undefined;

function loadMarkdown(): Promise<{ default: ComponentType<MarkdownProps> }> {
  if (!markdownPromise) {
    markdownPromise = import('./markdown.tsx').then((m) => {
      loadedMarkdown = m.Markdown;
      return { default: m.Markdown };
    });
  }
  return markdownPromise;
}

/** Warm the Markdown/Streamdown chunk ahead of entering the Conversation tab. */
export function preloadMarkdown(): void {
  void loadMarkdown();
}

const LazyMarkdown = lazy(loadMarkdown);

/** Strip noisy Markdown block/inline markers if Suspense fallback renders before markdown.tsx loads. */
export function plainMarkdownFallback(raw: string): string {
  return raw
    .split(/\r?\n/)
    .filter((line) => !/^\s*\|?[\s:|-]+\|\s*$/.test(line) && !/^\s*```/.test(line))
    .map((line) =>
      line
        .replace(/^\s{0,3}#{1,6}\s+/, '')
        .replace(/^\s*>\s?/, '')
        .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/__([^_]+)__/g, '$1')
        .replace(/`([^`]+)`/g, '$1'),
    )
    .join('\n')
    .trim();
}

export const RichText = memo(function RichText({
  children,
  streaming = false,
  showCaret = false,
  reading = false,
  nested = false,
  compact = false,
  surface = 'default',
  sectionPrefix,
  sectionOffset,
  taskId,
  onPreviewImage,
}: MarkdownProps) {
  if (loadedMarkdown) {
    const Markdown = loadedMarkdown;
    return (
      <Markdown
        streaming={streaming}
        showCaret={showCaret}
        reading={reading}
        nested={nested}
        compact={compact}
        surface={surface}
        {...(sectionPrefix ? { sectionPrefix } : {})}
        {...(sectionOffset !== undefined ? { sectionOffset } : {})}
        {...(taskId ? { taskId } : {})}
        {...(onPreviewImage ? { onPreviewImage } : {})}
      >
        {children}
      </Markdown>
    );
  }
  return (
    <Suspense
      fallback={
        <p
          className={
            'min-w-0 max-w-full break-words whitespace-pre-wrap ' +
            (compact ? 'text-secondary' : reading ? 'text-reading' : 'text-body')
          }
        >
          {plainMarkdownFallback(children)}
        </p>
      }
    >
      <LazyMarkdown
        streaming={streaming}
        showCaret={showCaret}
        reading={reading}
        nested={nested}
        compact={compact}
        surface={surface}
        {...(sectionPrefix ? { sectionPrefix } : {})}
        {...(sectionOffset !== undefined ? { sectionOffset } : {})}
        {...(taskId ? { taskId } : {})}
        {...(onPreviewImage ? { onPreviewImage } : {})}
      >
        {children}
      </LazyMarkdown>
    </Suspense>
  );
});
