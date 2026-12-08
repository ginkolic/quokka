import { createContext, useContext } from 'react';
import type { MobileImageSource } from '../lib/images.ts';

export interface MobileMarkdownMediaContextValue {
  /** Task id when rendering Markdown inside a task detail screen (enables workspace image URLs). */
  taskId?: string | undefined;
  /** Open the screen's full-size image preview modal when a Markdown image is tapped. */
  onPreviewImage?: ((source: MobileImageSource) => void) | undefined;
}

const MobileMarkdownMediaContext = createContext<MobileMarkdownMediaContextValue>({});

export const MobileMarkdownMediaProvider = MobileMarkdownMediaContext.Provider;

export function useMobileMarkdownMedia(): MobileMarkdownMediaContextValue {
  return useContext(MobileMarkdownMediaContext);
}
