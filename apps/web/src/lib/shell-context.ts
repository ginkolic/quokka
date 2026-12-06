// Shared shell context for the main scroll container and the optional wide-screen detail panel
// (DESIGN 2: "an optional detail panel on the right... never holds the only copy of something").
import { createContext, useContext, type RefObject } from 'react';
import { navigateTo, taskPath, type Place } from './router.ts';

export interface ShellContextValue {
  scrollRef: RefObject<HTMLDivElement | null>;
  panelTaskId: string | undefined;
  /** True when the wide-screen right-hand task detail panel is currently mounted and visible. */
  taskPanelOpen: boolean;
  /** Monotonically incremented when the caller asks to focus the side panel's composer (#208). */
  panelFocusToken?: number | undefined;
  openTaskPanel: (taskId: string, from?: Place, options?: { focusComposer?: boolean }) => void;
  closeTaskPanel: () => void;
}

export const ShellContext = createContext<ShellContextValue>({
  scrollRef: { current: null },
  panelTaskId: undefined,
  taskPanelOpen: false,
  panelFocusToken: 0,
  openTaskPanel: (taskId, from) => navigateTo(taskPath(taskId), from),
  closeTaskPanel: () => {},
});

export const useShell = () => useContext(ShellContext);
