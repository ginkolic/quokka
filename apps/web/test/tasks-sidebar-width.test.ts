import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import type { NeedsYouState } from '@quokka/client-core';
import type { Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadWebModule } from './ssr-loader.ts';
import {
  clampTasksSidebarWidth,
  loadTasksSidebarWidth,
  maxTasksSidebarWidth,
  nextTasksSidebarWidthForKey,
  parseTasksSidebarWidth,
  resetTasksSidebarWidth,
  saveTasksSidebarWidth,
  setTasksSidebarWidth,
  TASKS_DETAIL_MIN_WIDTH,
  TASKS_SIDEBAR_DEFAULT_WIDTH,
  TASKS_SIDEBAR_KEY_STEP,
  TASKS_SIDEBAR_KEY_STEP_LARGE,
  TASKS_SIDEBAR_MAX_WIDTH,
  TASKS_SIDEBAR_MIN_WIDTH,
  TASKS_SIDEBAR_STORAGE_KEY,
} from '../src/lib/tasks-sidebar-width.ts';

type AppModule = typeof import('../src/app.tsx');
type TasksModule = typeof import('../src/pages/tasks.tsx');

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Task ${id}`,
    goal: `Goal for ${id}`,
    status: 'running',
    runtime: 'codex',
    repository: 'acme/web',
    branch: 'fix-ci',
    createdAt: '2026-12-01T08:00:00Z',
    updatedAt: '2026-12-01T08:08:00Z',
    startedAt: '2026-12-01T08:00:00Z',
    ...overrides,
  };
}

function makeState(tasks: Task[]): NeedsYouState {
  return {
    connection: 'live',
    items: [],
    approvals: {},
    settled: {},
    tasks,
    routines: [],
    assistant: {
      runtime: 'pi · claude-sonnet',
      messages: [],
      draft: '',
      replying: false,
    },
    settings: undefined,
  };
}

describe('tasks workbench resizable sidebar width', () => {
  test('parseTasksSidebarWidth handles empty, invalid, and out-of-range values', () => {
    assert.equal(parseTasksSidebarWidth(null), TASKS_SIDEBAR_DEFAULT_WIDTH);
    assert.equal(parseTasksSidebarWidth(''), TASKS_SIDEBAR_DEFAULT_WIDTH);
    assert.equal(parseTasksSidebarWidth('   '), TASKS_SIDEBAR_DEFAULT_WIDTH);
    assert.equal(parseTasksSidebarWidth('not-a-number'), TASKS_SIDEBAR_DEFAULT_WIDTH);
    assert.equal(parseTasksSidebarWidth('Infinity'), TASKS_SIDEBAR_DEFAULT_WIDTH);
    assert.equal(parseTasksSidebarWidth('100'), TASKS_SIDEBAR_MIN_WIDTH);
    assert.equal(parseTasksSidebarWidth('999'), TASKS_SIDEBAR_MAX_WIDTH);
    assert.equal(parseTasksSidebarWidth('360.4'), 360);
  });

  test('clampTasksSidebarWidth protects minimum task detail width when container shrinks', () => {
    assert.equal(maxTasksSidebarWidth(1400), TASKS_SIDEBAR_MAX_WIDTH);
    assert.equal(maxTasksSidebarWidth(800), 800 - TASKS_DETAIL_MIN_WIDTH);
    assert.equal(maxTasksSidebarWidth(600), TASKS_SIDEBAR_MIN_WIDTH);
    assert.equal(clampTasksSidebarWidth(480, 800), 800 - TASKS_DETAIL_MIN_WIDTH);
    assert.equal(clampTasksSidebarWidth(480, 1400), 480);
    assert.equal(clampTasksSidebarWidth(Number.NaN, 1200), TASKS_SIDEBAR_DEFAULT_WIDTH);
  });

  test('nextTasksSidebarWidthForKey supports arrows, Shift+arrows, Home, End, and Enter reset', () => {
    assert.equal(
      nextTasksSidebarWidthForKey({ key: 'ArrowRight', currentWidth: 304, containerWidth: 1200 }),
      304 + TASKS_SIDEBAR_KEY_STEP,
    );
    assert.equal(
      nextTasksSidebarWidthForKey({
        key: 'ArrowRight',
        shiftKey: true,
        currentWidth: 304,
        containerWidth: 1200,
      }),
      304 + TASKS_SIDEBAR_KEY_STEP_LARGE,
    );
    assert.equal(
      nextTasksSidebarWidthForKey({ key: 'ArrowLeft', currentWidth: 304, containerWidth: 1200 }),
      304 - TASKS_SIDEBAR_KEY_STEP,
    );
    assert.equal(
      nextTasksSidebarWidthForKey({ key: 'Home', currentWidth: 360, containerWidth: 1200 }),
      TASKS_SIDEBAR_MIN_WIDTH,
    );
    assert.equal(
      nextTasksSidebarWidthForKey({ key: 'End', currentWidth: 360, containerWidth: 850 }),
      850 - TASKS_DETAIL_MIN_WIDTH,
    );
    assert.equal(
      nextTasksSidebarWidthForKey({ key: 'Enter', currentWidth: 420, containerWidth: 1200 }),
      TASKS_SIDEBAR_DEFAULT_WIDTH,
    );
    assert.equal(
      nextTasksSidebarWidthForKey({ key: 'Escape', currentWidth: 360, containerWidth: 1200 }),
      undefined,
    );
  });

  test('persists and reloads width via localStorage', () => {
    const store = new Map<string, string>();
    const prevWindow = (globalThis as Record<string, unknown>)['window'];
    (globalThis as Record<string, unknown>)['window'] = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
      addEventListener: () => {},
    };
    try {
      assert.equal(loadTasksSidebarWidth(), TASKS_SIDEBAR_DEFAULT_WIDTH);
      assert.equal(saveTasksSidebarWidth(388), 388);
      assert.equal(store.get(TASKS_SIDEBAR_STORAGE_KEY), '388');
      assert.equal(loadTasksSidebarWidth(), 388);

      setTasksSidebarWidth(412, true);
      assert.equal(store.get(TASKS_SIDEBAR_STORAGE_KEY), '412');

      resetTasksSidebarWidth();
      assert.equal(store.get(TASKS_SIDEBAR_STORAGE_KEY), String(TASKS_SIDEBAR_DEFAULT_WIDTH));
    } finally {
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>)['window'];
      else (globalThis as Record<string, unknown>)['window'] = prevWindow;
    }
  });
});

describe('TasksWorkbenchSplit and split TasksPage SSR markup', () => {
  let appMod: AppModule;
  let tasksMod: TasksModule;

  before(async () => {
    appMod = await loadWebModule<AppModule>('/src/app.tsx');
    tasksMod = await loadWebModule<TasksModule>('/src/pages/tasks.tsx');
  });

  test('TasksWorkbenchSplit renders resizable sidebar, on-demand scrollbar, and accessible separator', () => {
    const task = makeTask('t-1', { title: '调研三种本地向量数据库' });
    const html = renderToStaticMarkup(
      createElement(appMod.TasksWorkbenchSplit, {
        state: makeState([task]),
        splitTaskId: task.id,
        onSelectTask: () => {},
      }),
    );

    assert.match(html, new RegExp(`style="width:${TASKS_SIDEBAR_DEFAULT_WIDTH}px"`));
    assert.match(html, /qk-scrollbar-on-demand/);
    assert.match(html, /overscroll-contain/);
    assert.match(html, /role="separator"/);
    assert.match(html, /aria-orientation="vertical"/);
    assert.match(html, new RegExp(`aria-label="${t('tasks.sidebarResize')}"`));
    assert.match(html, new RegExp(`aria-valuenow="${TASKS_SIDEBAR_DEFAULT_WIDTH}"`));
    assert.match(html, new RegExp(`aria-valuemin="${TASKS_SIDEBAR_MIN_WIDTH}"`));
    assert.match(html, new RegExp(`aria-valuemax="${TASKS_SIDEBAR_MAX_WIDTH}"`));
  });

  test('TasksPage in split mode stretches SegmentedControl full width so filter labels never clip', () => {
    const task = makeTask('t-1', { title: '修复 #123 的 CI 失败' });
    const html = renderToStaticMarkup(
      createElement(tasksMod.TasksPage, {
        state: makeState([task]),
        split: true,
        selectedTaskId: task.id,
        onSelectTask: () => {},
      }),
    );

    assert.match(html, /role="radiogroup"[^>]*class="[^"]*w-full[^"]*\[&amp;_button\]:flex-auto/);
  });
});
