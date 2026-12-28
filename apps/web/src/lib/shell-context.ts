// Shared shell context for the main scroll container, live task draft store, and the optional
// wide-screen detail panel (DESIGN 2: "an optional detail panel on the right... never holds the
// only copy of something").
import type { LoadOlderMessagesResult, TaskDraftStore } from '@quokka/client-core';
import type { ChatAbout } from '@quokka/protocol';
import { createContext, useContext, type ReactNode, type RefObject } from 'react';
import { navigateTo, PATHS, routineReportPath, taskPath, type Place } from './router.ts';

/** Dynamic state contributed by the active main page to the single 52px QuokkaTopBar (DESIGN 2, 4). */
export interface TopBarSlot {
  /** True once the page scrolls away from the top, showing the 1px hairline border. */
  scrolled?: boolean;
  /** Compact inline title shown beside the back button once scrolled past the hero heading. */
  title?: ReactNode;
  /** Optional right-side control (desktop artifact toggle on Task, outline button on split Chat). */
  right?: ReactNode;
}

/** Dynamic state contributed by the wide-screen right detail panel to its single 52px header. */
export interface PanelHeaderState {
  scrolled?: boolean;
  title?: ReactNode;
}

export type TopBarOwner = 'chat' | 'task' | 'report';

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
  /** Register page-owned slots for the single-row top bar (keyed so keep-alive Chat never clobbers Task). */
  setTopBarSlot?: ((owner: TopBarOwner, slot: TopBarSlot | undefined) => void) | undefined;
  /** Quietly resync live state + reopen SSE when an expected event has not arrived (P1-3). */
  reconcile?: (() => void) | undefined;
  /** Load and prepend an earlier page of conversation messages before the oldest loaded id. */
  loadOlderMessages?: ((limit?: number) => Promise<LoadOlderMessagesResult>) | undefined;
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
  setTopBarSlot: undefined,
  reconcile: undefined,
  loadOlderMessages: undefined,
});

export const useShell = () => useContext(ShellContext);
