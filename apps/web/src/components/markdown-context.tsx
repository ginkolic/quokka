import { createContext, useContext } from 'react';
import type { ImagePreviewItem } from './ui.tsx';

export interface MarkdownMediaContextValue {
  /** Task id when rendering Markdown inside a task detail view (enables workspace image URLs). */
  taskId?: string | undefined;
  /** Open the surface's full-size image preview dialog when a Markdown or gallery image is clicked. */
  onPreviewImage?:
    | ((
        src: string,
        alt?: string,
        gallery?: { items: readonly ImagePreviewItem[]; index: number },
      ) => void)
    | undefined;
  /** The task file a link points at, if the page can show it. */
  fileForLink?: ((href: string) => string | undefined) | undefined;
  /** Show that file beside the stream. */
  onOpenFile?: ((path: string) => void) | undefined;
}

const MarkdownMediaContext = createContext<MarkdownMediaContextValue>({});

export const MarkdownMediaProvider = MarkdownMediaContext.Provider;

export function useMarkdownMedia(): MarkdownMediaContextValue {
  return useContext(MarkdownMediaContext);
}
