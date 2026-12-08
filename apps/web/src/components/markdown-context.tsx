import { createContext, useContext } from 'react';

export interface MarkdownMediaContextValue {
  /** Task id when rendering Markdown inside a task detail view (enables workspace image URLs). */
  taskId?: string | undefined;
  /** Open the surface's full-size image preview dialog when a Markdown image is clicked. */
  onPreviewImage?: ((src: string, alt?: string) => void) | undefined;
}

const MarkdownMediaContext = createContext<MarkdownMediaContextValue>({});

export const MarkdownMediaProvider = MarkdownMediaContext.Provider;

export function useMarkdownMedia(): MarkdownMediaContextValue {
  return useContext(MarkdownMediaContext);
}
