// SSR regression tests for explicit composer references (+ menu trigger and message RefsLine).
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { createSettleGuard, type NeedsYouState } from '@quokka/client-core';
import type { ChatMessage } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadWebModule } from './ssr-loader.ts';

type ChatModule = typeof import('../src/pages/chat.tsx');
type TodayModule = typeof import('../src/pages/today.tsx');
type TasksModule = typeof import('../src/pages/tasks.tsx');
type ComposerModule = typeof import('../src/components/composer.tsx');

function makeState(messages: ChatMessage[]): NeedsYouState {
  return {
    connection: 'live',
    items: [],
    approvals: {},
    settled: {},
    tasks: [],
    liveSteps: {},
    routines: [],
    assistant: {
      runtime: 'pi · claude-sonnet',
      messages,
      replying: false,
      draft: '',
    },
    settings: {
      assistant: {
        hasKey: true,
        keys: ['openrouter'],
        signedIn: [],
        saved: [],
        providers: [],
        subscriptions: [],
        gateways: [],
        gatewayUrls: {},
        gatewayKeys: [],
      },
      approvals: { mode: 'auto', auto: true, fullAccess: true },
      workers: {
        runtime: 'codex',
        runtimes: [{ name: 'codex' }],
      },
      cleanup: {},
      grants: [],
      devices: { devices: [], connections: [] },
      plugins: [],
      projects: [
        {
          id: 'p1',
          name: '电商前后端',
          createdAt: '2026-12-08T00:00:00Z',
          updatedAt: '2026-12-08T00:00:00Z',
          repositories: [
            {
              source: 'local',
              ref: 'shop-web',
              readonly: false,
              path: '/work/shop-web',
              mode: 'git-worktree',
              available: true,
            },
          ],
        },
      ],
    },
  };
}

describe('Web composer references (+ menu and message RefsLine)', () => {
  let chatMod: ChatModule;
  let todayMod: TodayModule;
  let tasksMod: TasksModule;
  let composerMod: ComposerModule;

  before(async () => {
    chatMod = await loadWebModule<ChatModule>('/src/pages/chat.tsx');
    todayMod = await loadWebModule<TodayModule>('/src/pages/today.tsx');
    tasksMod = await loadWebModule<TasksModule>('/src/pages/tasks.tsx');
    composerMod = await loadWebModule<ComposerModule>('/src/components/composer.tsx');
  });

  test('Composer renders the unified + trigger button with accessible label', () => {
    const html = renderToStaticMarkup(
      createElement(chatMod.Composer, {
        offline: false,
        replying: false,
        stopRequested: false,
        vision: true,
        about: undefined,
        instructTarget: undefined,
        focusSignal: 0,
        fill: undefined,
        onAboutChange: () => {},
        onClearInstruct: () => {},
        onSend: async () => true,
        onStop: () => {},
        onInstruct: async () => true,
        onError: () => {},
        onPreview: () => {},
        settle: createSettleGuard(),
        projects: [
          {
            id: 'p1',
            name: '电商前后端',
            createdAt: '2026-12-08T00:00:00Z',
            updatedAt: '2026-12-08T00:00:00Z',
            repositories: [
              { source: 'local', ref: 'shop-web', readonly: false, mode: 'git-worktree' },
            ],
          },
        ],
        cachedRepos: ['ginkolic/quokka'],
        skills: [
          {
            id: 'code-review',
            slug: 'code-review',
            name: 'code-review',
            description: 'Review code',
            origin: 'managed',
            enabled: true,
            hasScripts: false,
            scriptFiles: [],
            files: [],
          },
        ],
      }),
    );

    assert.ok(html.includes(t('chat.composer.plusAria')));
  });

  test('ChatPage renders project and skill reference pills on user messages with refs', () => {
    const at = '2026-12-08T10:00:00.000Z';
    const state = makeState([
      {
        id: 1,
        at,
        role: 'user',
        text: '帮我查一下登录接口的报错',
        refs: {
          project: { kind: 'project', id: 'p1', name: '电商前后端' },
          skills: [{ id: 'code-review', name: 'code-review' }],
        },
      },
      {
        id: 2,
        at,
        role: 'assistant',
        text: '好的，我先在电商前后端里检查。',
      },
    ]);

    const html = renderToStaticMarkup(createElement(chatMod.ChatPage, { state }));

    assert.ok(html.includes(t('chat.refs.projectLine', { name: '电商前后端' })));
    assert.ok(html.includes(t('chat.refs.skillLine', { name: 'code-review' })));
    assert.match(html, /帮我查一下登录接口的报错/);
  });

  test('TodayPage and TasksPage share the same Composer with unified + trigger and multiline textarea', () => {
    const state = makeState([]);
    const todayQuietHtml = renderToStaticMarkup(
      createElement(todayMod.TodayPage, {
        state,
        modeOverride: 'quiet',
        nowOverride: Date.parse('2026-12-08T10:00:00.000Z'),
      }),
    );
    assert.ok(todayQuietHtml.includes(t('chat.composer.plusAria')));
    assert.ok(todayQuietHtml.includes('data-composer-action="send"'));
    assert.match(todayQuietHtml, /<textarea\b/);

    const todayFirstDayHtml = renderToStaticMarkup(
      createElement(todayMod.TodayPage, {
        state,
        modeOverride: 'first-day',
        nowOverride: Date.parse('2026-12-08T10:00:00.000Z'),
      }),
    );
    assert.ok(todayFirstDayHtml.includes(t('chat.composer.plusAria')));
    assert.ok(todayFirstDayHtml.includes(t('today.firstDayPlaceholder')));
    assert.match(todayFirstDayHtml, /<textarea\b/);

    const tasksHtml = renderToStaticMarkup(createElement(tasksMod.TasksPage, { state }));
    assert.ok(tasksHtml.includes(t('chat.composer.plusAria')));
    assert.ok(tasksHtml.includes(t('tasks.p4.composerPlaceholder')));
    assert.match(tasksHtml, /<textarea\b/);
  });

  test('setAssistantPrefill preserves text, refs, and uploaded attachments across navigation', () => {
    composerMod.setAssistantPrefill('继续排查', undefined, {
      refs: {
        project: { kind: 'project', id: 'p1', name: '电商前后端' },
        skills: [{ id: 'code-review', name: 'code-review' }],
      },
      attachments: [
        {
          attachment: {
            id: 'att-1',
            mimeType: 'text/plain',
            bytes: 128,
            filename: 'error.log',
            kind: 'file',
          },
          kind: 'file',
          filename: 'error.log',
        },
      ],
    });
    const taken = composerMod.takeAssistantPrefill();
    assert.equal(taken?.text, '继续排查');
    assert.equal(taken?.refs?.project?.name, '电商前后端');
    assert.equal(taken?.refs?.skills?.[0]?.id, 'code-review');
    assert.equal(taken?.attachments?.[0]?.attachment.id, 'att-1');
    assert.equal(composerMod.takeAssistantPrefill(), undefined);
  });
});
