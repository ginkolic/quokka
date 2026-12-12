// Tests for the chat outline navigator: hidden scrollbars, keyboard scroll path and dot cap.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, describe, test } from 'node:test';
import type { NeedsYouState } from '@quokka/client-core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadWebModule } from './ssr-loader.ts';

type ChatModule = typeof import('../src/pages/chat.tsx');

function makeChatState(turnCount = 1): NeedsYouState {
  const messages = Array.from({ length: turnCount }, (_, idx) => {
    const n = idx + 1;
    const baseMs = Date.parse('2026-12-05T08:00:00.000Z') + idx * 60_000;
    return [
      {
        id: n * 2 - 1,
        role: 'user' as const,
        text: n === 1 ? '帮我看看本地向量数据库选哪个？' : `第 ${n} 个问题`,
        at: new Date(baseMs).toISOString(),
      },
      {
        id: n * 2,
        role: 'assistant' as const,
        text: n === 1 ? '先用 sqlite-vec。' : `第 ${n} 条回复。`,
        at: new Date(baseMs + 10_000).toISOString(),
      },
    ];
  }).flat();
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
  } as unknown as NeedsYouState;
}

describe('chat outline navigation integration and CSS', () => {
  let chatMod: ChatModule;

  before(async () => {
    chatMod = await loadWebModule<ChatModule>('/src/pages/chat.tsx');
  });

  test('desktop dot navigator is vertically centered, hides hover scrollbars, caps height to 8 dots, and renders at most 32 dots', () => {
    const html = renderToStaticMarkup(
      createElement(chatMod.ChatPage, { state: makeChatState(40), active: true }),
    );

    const navMatch = html.match(/<nav[^>]*data-desktop-outline=""[^>]*>/);
    assert.ok(navMatch, 'expected desktop outline <nav> in ChatPage markup');
    const navTag = navMatch[0];
    assert.ok(
      navTag.includes('pa-no-scrollbar'),
      'desktop dot navigator should hide both vertical and horizontal scrollbars',
    );
    assert.ok(
      navTag.includes('overflow-x-hidden') && navTag.includes('overflow-y-auto'),
      'desktop dot navigator should forbid horizontal overflow while remaining vertically scrollable',
    );
    assert.ok(
      navTag.includes('top-1/2') &&
        navTag.includes('-translate-y-1/2') &&
        navTag.includes('right-6'),
      'desktop dot navigator should be vertically centered on the right edge',
    );
    assert.ok(
      navTag.includes('max-height:min(168px, calc(100% - 16px))'),
      'desktop dot navigator should cap visible height to 8 dots (168px including padding)',
    );
    assert.ok(
      navTag.includes('tabindex="0"'),
      'expected desktop outline nav to be keyboard-focusable for Arrow/PageUp/PageDown scrolling',
    );
    assert.ok(
      navTag.includes('p-1'),
      'expected 4px padding on desktop outline nav so 2px focus outline + 2px offset is not clipped',
    );

    const dots = html.match(/data-outline-dot=""/g) ?? [];
    assert.equal(dots.length, 32, 'desktop dot navigator should cap scrollable items at 32 dots');
    assert.ok(
      html.includes('第 9 / 40 条'),
      'first rendered dot should keep its true 1-based conversation index',
    );
    assert.ok(
      html.includes('第 40 / 40 条'),
      'last rendered dot should represent the latest conversation turn',
    );
  });

  test('styles.css defines hidden scrollbars (.pa-no-scrollbar)', () => {
    const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
    assert.match(css, /\.pa-no-scrollbar\s*\{[^}]*scrollbar-width:\s*none;/s);
    assert.match(css, /\.pa-no-scrollbar::-webkit-scrollbar\s*\{[^}]*display:\s*none;/s);
  });
});
