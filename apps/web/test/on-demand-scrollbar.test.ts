// Tests for on-demand scrollbar behavior, chat outline nav integration, keyboard scroll path,
// and reduced-motion CSS rules.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, describe, mock, test } from 'node:test';
import type { NeedsYouState } from '@quokka/client-core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadWebModule } from './ssr-loader.ts';
import {
  attachOnDemandScrollbar,
  ON_DEMAND_SCROLLBAR_CLASS,
  ON_DEMAND_SCROLLBAR_HIDE_DELAY_MS,
  ON_DEMAND_SCROLLBAR_THROTTLE_MS,
  ON_DEMAND_SCROLLBAR_VISIBLE_CLASS,
  type OnDemandScrollbarElement,
} from '../src/lib/use-on-demand-scrollbar.ts';

type ChatModule = typeof import('../src/pages/chat.tsx');

interface ListenerEntry {
  listener: EventListenerOrEventListenerObject;
  options: boolean | AddEventListenerOptions | undefined;
}

function createFakeScrollElement(): {
  el: OnDemandScrollbarElement;
  classes: Set<string>;
  listeners: Map<string, ListenerEntry[]>;
  dispatch: (type: string) => void;
  addCalls: number;
} {
  const classes = new Set<string>();
  const listeners = new Map<string, ListenerEntry[]>();
  let addCalls = 0;

  const el: OnDemandScrollbarElement = {
    classList: {
      add(...tokens: string[]) {
        for (const token of tokens) {
          addCalls += 1;
          classes.add(token);
        }
      },
      remove(...tokens: string[]) {
        for (const token of tokens) classes.delete(token);
      },
    },
    addEventListener(type, listener, options) {
      const list = listeners.get(type) ?? [];
      list.push({ listener, options });
      listeners.set(type, list);
    },
    removeEventListener(type, listener) {
      const list = listeners.get(type);
      if (!list) return;
      listeners.set(
        type,
        list.filter((entry) => entry.listener !== listener),
      );
    },
  };

  const dispatch = (type: string) => {
    for (const { listener } of listeners.get(type) ?? []) {
      if (typeof listener === 'function') listener({ type } as Event);
      else listener.handleEvent({ type } as Event);
    }
  };

  return {
    el,
    classes,
    listeners,
    dispatch,
    get addCalls() {
      return addCalls;
    },
  };
}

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

describe('on-demand scrollbar controller', () => {
  test('hidden at rest, shows on mouseenter and hides on mouseleave', () => {
    const fake = createFakeScrollElement();
    const detach = attachOnDemandScrollbar(fake.el);
    try {
      assert.ok(fake.classes.has(ON_DEMAND_SCROLLBAR_CLASS));
      assert.equal(fake.classes.has(ON_DEMAND_SCROLLBAR_VISIBLE_CLASS), false);

      fake.dispatch('mouseenter');
      assert.equal(fake.classes.has(ON_DEMAND_SCROLLBAR_VISIBLE_CLASS), true);

      fake.dispatch('mouseleave');
      assert.equal(fake.classes.has(ON_DEMAND_SCROLLBAR_VISIBLE_CLASS), false);
    } finally {
      detach();
    }
  });

  test('scroll shows scrollbar and fades out after hideDelayMs when not hovered', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const fake = createFakeScrollElement();
    const detach = attachOnDemandScrollbar(fake.el);
    try {
      fake.dispatch('scroll');
      assert.equal(fake.classes.has(ON_DEMAND_SCROLLBAR_VISIBLE_CLASS), true);

      // Still visible right before the hide delay completes.
      mock.timers.tick(ON_DEMAND_SCROLLBAR_HIDE_DELAY_MS - 1);
      assert.equal(fake.classes.has(ON_DEMAND_SCROLLBAR_VISIBLE_CLASS), true);

      // Fades out once the idle delay elapses.
      mock.timers.tick(1);
      assert.equal(fake.classes.has(ON_DEMAND_SCROLLBAR_VISIBLE_CLASS), false);
    } finally {
      detach();
      mock.timers.reset();
    }
  });

  test('stays visible after scrolling stops while pointer remains inside, then hides on mouseleave', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const fake = createFakeScrollElement();
    const detach = attachOnDemandScrollbar(fake.el);
    try {
      fake.dispatch('mouseenter');
      fake.dispatch('scroll');
      assert.equal(fake.classes.has(ON_DEMAND_SCROLLBAR_VISIBLE_CLASS), true);

      // Hide timer fires while hovered -> stays visible.
      mock.timers.tick(ON_DEMAND_SCROLLBAR_HIDE_DELAY_MS + ON_DEMAND_SCROLLBAR_THROTTLE_MS);
      assert.equal(fake.classes.has(ON_DEMAND_SCROLLBAR_VISIBLE_CLASS), true);

      // Pointer leaves after scrolling already stopped -> hides immediately.
      fake.dispatch('mouseleave');
      assert.equal(fake.classes.has(ON_DEMAND_SCROLLBAR_VISIBLE_CLASS), false);
    } finally {
      detach();
      mock.timers.reset();
    }
  });

  test('uses passive throttled scroll listener and never intercepts keyboard or wheel events', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const fake = createFakeScrollElement();
    const detach = attachOnDemandScrollbar(fake.el);
    try {
      // Passive scroll listener only; no keydown/wheel listeners that could block scrolling.
      const scrollEntries = fake.listeners.get('scroll') ?? [];
      assert.equal(scrollEntries.length, 1);
      assert.deepEqual(scrollEntries[0]?.options, { passive: true });
      assert.equal(fake.listeners.has('keydown'), false);
      assert.equal(fake.listeners.has('wheel'), false);

      // Burst of scroll events within throttle window extends hide timer cleanly without redundant class writes.
      fake.dispatch('scroll');
      const callsAfterFirst = fake.addCalls;
      for (let i = 0; i < 20; i++) fake.dispatch('scroll');
      assert.equal(fake.addCalls, callsAfterFirst);

      // Trailing throttle fires at throttleMs and anchors the hide timer from there.
      mock.timers.tick(ON_DEMAND_SCROLLBAR_THROTTLE_MS);
      mock.timers.tick(ON_DEMAND_SCROLLBAR_HIDE_DELAY_MS - 1);
      assert.equal(fake.classes.has(ON_DEMAND_SCROLLBAR_VISIBLE_CLASS), true);
      mock.timers.tick(1);
      assert.equal(fake.classes.has(ON_DEMAND_SCROLLBAR_VISIBLE_CLASS), false);
    } finally {
      detach();
      mock.timers.reset();
    }
  });

  test('cleanup removes all listeners and clears visible state', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const fake = createFakeScrollElement();
    const detach = attachOnDemandScrollbar(fake.el);
    try {
      fake.dispatch('scroll');
      assert.equal(fake.classes.has(ON_DEMAND_SCROLLBAR_VISIBLE_CLASS), true);

      detach();
      assert.equal(fake.classes.has(ON_DEMAND_SCROLLBAR_VISIBLE_CLASS), false);
      assert.equal((fake.listeners.get('scroll') ?? []).length, 0);
      assert.equal((fake.listeners.get('mouseenter') ?? []).length, 0);
      assert.equal((fake.listeners.get('mouseleave') ?? []).length, 0);
    } finally {
      mock.timers.reset();
    }
  });
});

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
    assert.equal(
      navTag.includes(ON_DEMAND_SCROLLBAR_CLASS),
      false,
      'desktop dot navigator must not reveal on-demand scrollbars on hover',
    );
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

    // Scope check: the main conversation scroller is not opted into on-demand scrollbars.
    const scrollerMatch = html.match(/<div[^>]*data-chat-scroller=""[^>]*>/);
    assert.ok(scrollerMatch, 'expected main chat scroller in ChatPage markup');
    assert.equal(
      scrollerMatch[0].includes(ON_DEMAND_SCROLLBAR_CLASS),
      false,
      'main conversation column should not be modified in this change',
    );
  });

  test('styles.css defines hidden scrollbars (.pa-no-scrollbar) and on-demand scrollbar rules with prefers-reduced-motion override', () => {
    const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
    assert.match(css, /\.pa-no-scrollbar\s*\{[^}]*scrollbar-width:\s*none;/s);
    assert.match(css, /\.pa-no-scrollbar::-webkit-scrollbar\s*\{[^}]*display:\s*none;/s);
    assert.match(css, /\.qk-scrollbar-on-demand\s*\{[^}]*scrollbar-gutter:\s*stable;/s);
    assert.match(css, /\.qk-scrollbar-on-demand::-webkit-scrollbar\s*\{[^}]*width:\s*6px;/s);
    assert.match(
      css,
      /\.qk-scrollbar-on-demand::-webkit-scrollbar-thumb\s*\{[^}]*border-radius:\s*var\(--qk-radius-full\);/s,
    );
    assert.match(
      css,
      /\.qk-scrollbar-on-demand\.qk-scrollbar-visible::-webkit-scrollbar-thumb:hover/,
    );
    assert.match(
      css,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*\.qk-scrollbar-on-demand\s*\{[^}]*transition:\s*none;/,
    );
  });
});
