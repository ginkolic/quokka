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

  before(async () => {
    chatMod = await loadWebModule<ChatModule>('/src/pages/chat.tsx');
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
});
