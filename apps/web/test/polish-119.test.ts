// Issue #119 polish regression tests:
// 1. Narrow-width (390px) Markdown table scrolling and min-w-0 containment in Report & Chat
// 3. Keyboard accessibility, visible focus ring, icon-button accessible names, polite aria-live regions
// 4. Reduced motion (prefers-reduced-motion: reduce) CSS rules & mobile helper
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { NeedsYouState } from '@quokka/client-core';
import type { Routine } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import {
  formatPoliteAnnouncement,
  nextNeedsYouAnnouncement,
  shouldAnnounceReplyDone,
} from '../src/lib/live-announce.ts';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const readWeb = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

type MarkdownModule = typeof import('../src/components/markdown.tsx');
type ReportModule = typeof import('../src/pages/report.tsx');

function makeState(overrides: Partial<NeedsYouState> = {}): NeedsYouState {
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
      messages: [],
      replying: false,
      draft: '',
    },
    ...overrides,
  } as NeedsYouState;
}

describe('Issue #119 polish regressions', () => {
  let server: ViteDevServer | undefined;
  let markdownMod: MarkdownModule;
  let reportMod: ReportModule;

  before(async () => {
    server = await createServer({
      root: webRoot,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: 'custom',
      logLevel: 'silent',
    });
    markdownMod = (await server.ssrLoadModule('/src/components/markdown.tsx')) as MarkdownModule;
    reportMod = (await server.ssrLoadModule('/src/pages/report.tsx')) as ReportModule;
  });

  after(async () => {
    await server?.close();
  });

  test('1. Markdown tables in report and chat render inside an overflow-x-auto + min-w-0 container and shell prevents page horizontal overflow', () => {
    const tableMd = [
      '## 和昨天比，名次变了的',
      '',
      '| 项目 | 名次 | 日增 |',
      '| --- | --- | ---: |',
      '| diagram-design | 升 5 位 | 多了 208 |',
      '| app-store-compliance | 回到第 10 | −176 → 569 |',
    ].join('\n');

    // Both report (reading=false) and chat (reading=true) share Markdown's ScrollableTable.
    for (const reading of [false, true]) {
      const html = renderToStaticMarkup(
        createElement(markdownMod.Markdown, { reading, children: tableMd }),
      );
      assert.match(
        html,
        /<div class="w-full min-w-0 max-w-full"><div data-wide="table"[^>]*class="[^"]*w-full min-w-0 max-w-full overflow-x-auto overscroll-x-contain[^"]*"[^>]*><table/,
        `expected min-w-0 + overflow-x-auto table wrapper (reading=${reading})`,
      );
      assert.ok(
        html.includes(`aria-label="${t('chat.table.scrollRegion')}"`),
        'scrollable table region must have an accessible label',
      );
    }

    // ReportPage keeps min-w-0 through every flex column ancestor and sticky composer bar.
    const trend: Routine = {
      id: 'r-trend',
      title: 'GitHub 趋势',
      kind: 'check',
      schedule: { type: 'daily', time: '08:30', weekdays: false },
      when: '每天 08:30',
      text: '看趋势',
      enabled: true,
      confirmed: true,
      createdAt: '2026-11-20T08:00:00Z',
      lastRunAt: '2026-12-01T08:30:00Z',
      lastStatus: 'done',
      lastResult: `榜单没有新面孔\n\n${tableMd}`,
    };
    const reportHtml = renderToStaticMarkup(
      createElement(reportMod.ReportPage, {
        routineId: trend.id,
        runId: 'latest',
        from: 'routines',
        state: makeState({ routines: [trend] }),
      }),
    );
    assert.match(
      reportHtml,
      new RegExp(`<section aria-label="${t('routines.p5.reportDetailTitle')}"[^>]*min-w-0`),
    );
    assert.match(reportHtml, /<form[^>]*min-w-0/);

    // App shell scroll container disables horizontal page overflow.
    const appSrc = readWeb('src/app.tsx');
    assert.match(appSrc, /overflow-x-hidden overflow-y-auto/);

    // Mobile report modal and MarkdownTable also clamp width with minWidth: 0 and overflow: 'hidden'.
    const mobileMarkdown = readFileSync(
      new URL('../../mobile/src/components/markdown.tsx', import.meta.url),
      'utf8',
    );
    assert.match(mobileMarkdown, /width:\s*'100%',\s*minWidth:\s*0,\s*overflow:\s*'hidden'/);
    assert.match(mobileMarkdown, /fontSize:\s*theme\.text\.body\.size/);
  });

  test('3. Keyboard focus ring, icon-button names/tooltips, and non-token-spamming polite live regions', () => {
    // Pure live-region announcement helpers:
    // Initial hydration never announces.
    const first = nextNeedsYouAnnouncement(undefined, [{ id: 'a' }, { id: 'b' }]);
    assert.equal(first.addedCount, 0);
    assert.equal(first.nextIds?.size, 2);

    // Same snapshot or removals do not announce.
    const removed = nextNeedsYouAnnouncement(first.nextIds, [{ id: 'a' }]);
    assert.equal(removed.addedCount, 0);

    // Newly arrived items announce exact added count once.
    const addedOne = nextNeedsYouAnnouncement(removed.nextIds, [{ id: 'a' }, { id: 'c' }]);
    assert.equal(addedOne.addedCount, 1);
    const addedTwo = nextNeedsYouAnnouncement(addedOne.nextIds, [
      { id: 'a' },
      { id: 'c' },
      { id: 'd' },
      { id: 'e' },
    ]);
    assert.equal(addedTwo.addedCount, 2);

    // Streaming reply announcements fire ONLY on true -> false with a completed answer.
    assert.equal(shouldAnnounceReplyDone(false, true, false), false);
    assert.equal(shouldAnnounceReplyDone(true, true, true), false);
    assert.equal(shouldAnnounceReplyDone(true, false, false), false);
    assert.equal(shouldAnnounceReplyDone(true, false, true, true), false);
    assert.equal(shouldAnnounceReplyDone(true, false, true, false), true);

    // Consecutive identical announcements differ via invisible zero-width space so AT speaks each.
    const msg1 = formatPoliteAnnouncement(t('a11y.replyDone'), 1);
    const msg2 = formatPoliteAnnouncement(t('a11y.replyDone'), 2);
    assert.notEqual(msg1, msg2);
    assert.equal(msg1.replace(/\u200B/g, ''), t('a11y.replyDone'));
    assert.equal(msg2.replace(/\u200B/g, ''), t('a11y.replyDone'));

    // Global focus ring uses accent token; fieldClass and Settings worker radios preserve visible focus.
    const stylesCss = readWeb('src/styles.css');
    assert.match(
      stylesCss,
      /:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--qk-color-accent\)/,
    );

    const uiSrc = readWeb('src/components/ui.tsx');
    assert.doesNotMatch(uiSrc, /fieldClass\s*=[\s\S]*?focus:outline-none/);

    const settingsSrc = readWeb('src/pages/settings.tsx');
    assert.doesNotMatch(settingsSrc, /focus-within:outline-none/);
    assert.match(settingsSrc, /has-\[:focus-visible\]:outline-accent/);
    assert.match(settingsSrc, /handleSegmentedKeyDown/);

    // Streaming RichText in CardQuestion is never inside aria-live="polite".
    const cardQuestionSrc = readWeb('src/components/card-question.tsx');
    assert.match(cardQuestionSrc, /aria-live="polite" aria-atomic="true"/);
    assert.match(cardQuestionSrc, /<div aria-hidden className="min-w-0">\s*<RichText streaming>/);

    // App shell and Chat page provide polite live regions for Needs you and reply completion.
    const appSrc = readWeb('src/app.tsx');
    assert.match(appSrc, /aria-live="polite" aria-atomic="true"/);
    const chatSrc = readWeb('src/pages/chat.tsx');
    assert.match(chatSrc, /role="status" aria-live="polite" aria-atomic="true"/);

    // Every icon-only button/control in apps/web/src has both aria-label and title.
    const walkTsx = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? walkTsx(join(dir, entry.name))
          : entry.name.endsWith('.tsx')
            ? [join(dir, entry.name)]
            : [],
      );
    const missingIconNames: string[] = [];
    for (const file of walkTsx(join(webRoot, 'src'))) {
      const s = readFileSync(file, 'utf8');
      const tagRe = /<(button|Dialog\.Close|Menu\.Trigger|Popover\.Trigger)\b/g;
      let m: RegExpExecArray | null;
      while ((m = tagRe.exec(s))) {
        const tag = m[1]!;
        let i = m.index + m[0].length;
        let brace = 0;
        let quote: string | null = null;
        while (i < s.length) {
          const c = s[i]!;
          if (quote) {
            if (c === '\\') i++;
            else if (c === quote) quote = null;
          } else if (c === '"' || c === "'" || c === '`') {
            quote = c;
          } else if (c === '{') {
            brace++;
          } else if (c === '}') {
            brace--;
          } else if (c === '>' && brace === 0) {
            break;
          }
          i++;
        }
        if (s[i - 1] === '/') continue;
        const attrs = s.slice(m.index + m[0].length, i);
        const end = s.indexOf(`</${tag}>`, i + 1);
        if (end < 0) continue;
        const body = s.slice(i + 1, end);
        const hasAria = /aria-label|aria-labelledby/.test(attrs);
        const hasTitle = /\btitle=/.test(attrs);
        const stripJsxTags = (raw: string): string => {
          let out = '';
          let pos = 0;
          while (pos < raw.length) {
            const lt = raw.indexOf('<', pos);
            if (lt < 0) {
              out += raw.slice(pos);
              break;
            }
            out += raw.slice(pos, lt);
            const gt = raw.indexOf('>', lt + 1);
            if (gt < 0) break;
            pos = gt + 1;
          }
          return out;
        };
        const hasVisibleText =
          /\bt\(/.test(body) ||
          /<span[^>]*>\s*\{/.test(body) ||
          stripJsxTags(body)
            .replace(/\{[^}]*\}/g, '')
            .trim().length > 0;
        const hasIcon = /<[A-Z][A-Za-z0-9]*\b/.test(body);
        if (hasIcon && !hasVisibleText && (!hasAria || !hasTitle)) {
          const line = s.slice(0, m.index).split('\n').length;
          missingIconNames.push(`${file}:${line} <${tag}>`);
        }
      }
    }
    assert.deepEqual(missingIconNames, []);
  });

  test('4. Reduced motion downgrades movement animations to fades or none on web and mobile', () => {
    const stylesCss = readWeb('src/styles.css');
    assert.match(stylesCss, /@keyframes qk-fade-in/);
    assert.match(
      stylesCss,
      /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.qk-enter,\s*\.qk-pop\s*\{[^}]*qk-fade-in/,
    );
    assert.match(
      stylesCss,
      /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.qk-shake,\s*\.qk-badge-bump,\s*\.qk-working-ring\s*\{[^}]*animation:\s*none/,
    );

    const uiSrc = readWeb('src/components/ui.tsx');
    assert.match(
      uiSrc,
      /dialogPopupMotionClass\s*=[\s\S]*motion-reduce:transition-opacity[\s\S]*motion-reduce:data-\[starting-style\]:scale-100/,
    );
    assert.match(
      uiSrc,
      /popoverPopupMotionClass\s*=[\s\S]*motion-reduce:transition-opacity[\s\S]*motion-reduce:data-\[starting-style\]:scale-100/,
    );

    const primitivesSrc = readWeb('src/lib/ui-primitives.ts');
    assert.match(primitivesSrc, /motion-reduce:active:scale-100/);
    assert.match(primitivesSrc, /switchThumbClass\s*=[\s\S]*motion-reduce:transition-none/);

    // Every transition-transform and animate-spin across apps/web/src pairs with motion-reduce:.
    const walkTsx = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? walkTsx(join(dir, entry.name))
          : /\.(ts|tsx)$/.test(entry.name)
            ? [join(dir, entry.name)]
            : [],
      );
    const unguardedMotion: string[] = [];
    for (const file of walkTsx(join(webRoot, 'src'))) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, idx) => {
        if (/transition-transform/.test(line) && !/motion-reduce:transition-none/.test(line)) {
          unguardedMotion.push(`${file}:${idx + 1}: ${line.trim()}`);
        }
        if (/animate-spin/.test(line) && !/motion-reduce:animate-none/.test(line)) {
          unguardedMotion.push(`${file}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
    assert.deepEqual(unguardedMotion, []);

    // Task DiffView smooth scroll checks prefers-reduced-motion.
    const taskSrc = readWeb('src/pages/task.tsx');
    assert.match(
      taskSrc,
      /prefers-reduced-motion: reduce[\s\S]*behavior:\s*reduced\s*\?\s*'auto'\s*:\s*'smooth'/,
    );
  });
});
