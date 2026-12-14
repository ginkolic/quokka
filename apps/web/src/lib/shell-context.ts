// Shared shell context for the main scroll container, live task draft store, and the optional
// wide-screen detail panel (DESIGN 2: "an optional detail panel on the right... never holds the
// only copy of something").
import type { TaskDraftStore } from '@quokka/client-core';
import type { ChatAbout } from '@quokka/protocol';
import { createContext, useContext, type RefObject } from 'react';
import { navigateTo, PATHS, routineReportPath, taskPath, type Place } from './router.ts';

export interface ShellContextValue {
  scrollRef: RefObject<HTMLDivElement | null>;
  taskDraftStore?: TaskDraftStore | undefined;
  panelTaskId: string | undefined;
  /** True when the wide-screen right-hand panel, holding a task or a report, is visible. */
  taskPanelOpen: boolean;
  /** Monotonically incremented when the caller asks to focus the side panel's composer (#208). */
  panelFocusToken?: number | undefined;
  openTaskPanel: (taskId: string, from?: Place, options?: { focusComposer?: boolean }) => void;
  closeTaskPanel: () => void;
  /** Open a routine report beside the page on wide screens, or on its own page. */
  openReport: (routineId: string, runId: string, from?: Place) => void;
  /** Put something into the Conversation composer to ask about; nothing is sent. */
  askAbout: (about: ChatAbout, from?: Place) => void;
}

export const ShellContext = createContext<ShellContextValue>({
  scrollRef: { current: null },
  taskDraftStore: undefined,
  panelTaskId: undefined,
  taskPanelOpen: false,
  panelFocusToken: 0,
  openTaskPanel: (taskId, from) => navigateTo(taskPath(taskId), from),
  closeTaskPanel: () => {},
  openReport: (routineId, runId, from) => navigateTo(routineReportPath(routineId, runId), from),
  askAbout: (_about, from) => navigateTo(PATHS.chat, from),
});

export const useShell = () => useContext(ShellContext);
