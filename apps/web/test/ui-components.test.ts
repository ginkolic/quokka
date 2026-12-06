// Tests for Phase 0 shared web UI primitives and components: button kinds, Chip, Switch,
// SegmentedControl (ARIA & keyboard), RowLink, and useSettle (DESIGN 7, 10, 14).
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import {
  buttonClass,
  chipClass,
  createSettleGuard,
  handleSegmentedKeyDown,
  nextSegmentedIndex,
  resolveSegmentedTabIndex,
  segmentedOptionClass,
  segmentedTrackClass,
  SETTLE_MS,
  switchThumbClass,
  switchTrackClass,
  touchAreaClass,
  type ButtonVariant,
  type SegmentedOption,
} from '../src/lib/ui-primitives.ts';

const webRoot = fileURLToPath(new URL('..', import.meta.url));

type UiModule = typeof import('../src/components/ui.tsx');

describe('web ui primitives', () => {
  test('every button kind maps to its Quiet Ink token classes', () => {
    const expected: Record<ButtonVariant, { include: string[]; exclude?: string[] }> = {
      primary: {
        include: [
          'bg-accent',
          'text-accent-on',
          'rounded-button',
          'min-h-11',
          'text-secondary',
          'font-medium',
          'px-4',
        ],
      },
      secondary: {
        include: [
          'border',
          'border-line',
          'bg-surface-card',
          'text-text-primary',
          'rounded-button',
          'min-h-11',
        ],
      },
      ghost: {
        include: ['text-text-secondary', 'hover:bg-surface-sunken', 'rounded-button', 'min-h-11'],
        exclude: ['bg-accent', 'border-line', 'bg-surface-card'],
      },
      danger: {
        include: [
          'border',
          'border-status-failed',
          'bg-surface-card',
          'text-status-failed',
          'rounded-button',
          'min-h-11',
        ],
      },
      link: {
        include: ['text-accent', 'text-secondary', 'font-medium', touchAreaClass],
        exclude: ['bg-accent', 'bg-surface-card', 'bg-surface-sunken', 'border-line'],
      },
      chip: {
        include: [
          'rounded-full',
          'bg-surface-sunken',
          'text-text-primary',
          'min-h-11',
          'text-secondary',
          'font-medium',
          'px-4',
        ],
        exclude: ['rounded-button', 'border-line', 'bg-accent'],
      },
    };

    for (const [variant, rule] of Object.entries(expected) as [
      ButtonVariant,
      { include: string[]; exclude?: string[] },
    ][]) {
      const cls = buttonClass(variant);
      for (const token of rule.include) {
        assert.ok(cls.includes(token), `button(${variant}) should include "${token}", got: ${cls}`);
      }
      for (const forbidden of rule.exclude ?? []) {
        assert.ok(
          !cls.includes(forbidden),
          `button(${variant}) should not include "${forbidden}", got: ${cls}`,
        );
      }
    }

    assert.ok(chipClass('page').includes('bg-surface-sunken'));
    assert.ok(chipClass('grouped').includes('bg-surface-card'));
    assert.ok(chipClass('grouped').includes('rounded-full'));
  });

  test('Switch and SegmentedControl classes use exact token values', () => {
    assert.ok(switchTrackClass.includes('w-11'));
    assert.ok(switchTrackClass.includes('h-[26px]'));
    assert.ok(switchTrackClass.includes('p-1'));
    assert.ok(switchTrackClass.includes('bg-line'));
    assert.ok(switchTrackClass.includes('data-checked:bg-accent'));
    assert.ok(switchThumbClass.includes('size-5'));
    assert.ok(switchThumbClass.includes('bg-text-muted'));
    assert.ok(switchThumbClass.includes('data-checked:bg-surface-card'));
    assert.ok(switchThumbClass.includes('data-checked:translate-x-[18px]'));

    const onPage = segmentedTrackClass('page');
    assert.ok(onPage.includes('self-start'));
    assert.ok(onPage.includes('bg-surface-sunken'));
    assert.ok(onPage.includes('p-1'));
    assert.ok(onPage.includes('gap-1'));
    assert.ok(onPage.includes('rounded-button'));

    const onGrouped = segmentedTrackClass('grouped');
    assert.ok(onGrouped.includes('self-start'));
    assert.ok(onGrouped.includes('bg-line'));
    assert.ok(onGrouped.includes('rounded-button'));

    const selected = segmentedOptionClass(true);
    assert.ok(selected.includes('min-h-11'));
    assert.ok(selected.includes('px-4'));
    assert.ok(selected.includes('text-secondary'));
    assert.ok(selected.includes('bg-control-selected'));
    assert.ok(selected.includes('font-semibold'));

    const unselected = segmentedOptionClass(false);
    assert.ok(unselected.includes('bg-transparent'));
    assert.ok(unselected.includes('font-regular'));
  });

  test('SegmentedControl keyboard navigation follows radiogroup semantics', () => {
    const options: readonly SegmentedOption<'all' | 'active' | 'ended'>[] = [
      { value: 'all', label: 'All' },
      { value: 'active', label: 'Active' },
      { value: 'ended', label: 'Ended' },
    ];

    assert.equal(resolveSegmentedTabIndex(options, 'active'), 1);
    assert.equal(resolveSegmentedTabIndex(options, 'active', true), -1);

    // ArrowRight / ArrowDown advance and wrap.
    assert.equal(nextSegmentedIndex(options, 0, 'ArrowRight'), 1);
    assert.equal(nextSegmentedIndex(options, 2, 'ArrowRight'), 0);
    assert.equal(nextSegmentedIndex(options, 1, 'ArrowDown'), 2);

    // ArrowLeft / ArrowUp move backward and wrap.
    assert.equal(nextSegmentedIndex(options, 0, 'ArrowLeft'), 2);
    assert.equal(nextSegmentedIndex(options, 2, 'ArrowUp'), 1);

    // Home / End jump to ends; unrelated keys are ignored.
    assert.equal(nextSegmentedIndex(options, 1, 'Home'), 0);
    assert.equal(nextSegmentedIndex(options, 1, 'End'), 2);
    assert.equal(nextSegmentedIndex(options, 1, 'Tab'), undefined);

    // Disabled options are skipped.
    const withDisabled: readonly SegmentedOption<'a' | 'b' | 'c'>[] = [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'B', disabled: true },
      { value: 'c', label: 'C' },
    ];
    assert.equal(nextSegmentedIndex(withDisabled, 0, 'ArrowRight'), 2);
    assert.equal(nextSegmentedIndex(withDisabled, 2, 'ArrowLeft'), 0);

    // handleSegmentedKeyDown prevents default, moves focus, and calls onChange.
    let prevented = false;
    let focused = -1;
    let picked: string | undefined;
    const handled = handleSegmentedKeyDown({
      options,
      currentIndex: 0,
      value: 'all',
      event: {
        key: 'ArrowRight',
        preventDefault: () => {
          prevented = true;
        },
      },
      focusOption: (idx) => {
        focused = idx;
      },
      onChange: (next) => {
        picked = next;
      },
    });
    assert.equal(handled, true);
    assert.equal(prevented, true);
    assert.equal(focused, 1);
    assert.equal(picked, 'active');

    // Disabled group ignores keys.
    let disabledPrevented = false;
    assert.equal(
      handleSegmentedKeyDown({
        options,
        currentIndex: 0,
        value: 'all',
        disabled: true,
        event: {
          key: 'ArrowRight',
          preventDefault: () => {
            disabledPrevented = true;
          },
        },
        focusOption: () => {
          throw new Error('should not focus when disabled');
        },
        onChange: () => {
          throw new Error('should not change when disabled');
        },
      }),
      false,
    );
    assert.equal(disabledPrevented, false);
  });

  test('useSettle / createSettleGuard ignores clicks for 500ms after moved(), then resumes', () => {
    assert.equal(SETTLE_MS, 500);

    let clock = 1_000;
    const settle = createSettleGuard({ now: () => clock });
    let count = 0;
    const onClick = settle.guard(() => {
      count++;
    });

    // Click before any layout shift runs normally.
    onClick();
    assert.equal(count, 1);
    assert.equal(settle.settling(), false);

    // Layout moves under the pointer: clicks within 500ms are ignored.
    settle.moved();
    assert.equal(settle.settling(), true);
    onClick();
    clock += 200;
    onClick();
    clock += 299; // 499ms elapsed
    assert.equal(settle.settling(), true);
    onClick();
    assert.equal(count, 1);

    // At exactly 500ms, clicks work again.
    clock += 1; // 500ms elapsed
    assert.equal(settle.settling(), false);
    onClick();
    assert.equal(count, 2);

    // `{ moves: true }` automatically starts the 500ms settle window on the first click.
    let doubleClickCount = 0;
    const onApprove = settle.guard(
      () => {
        doubleClickCount++;
      },
      { moves: true },
    );
    onApprove();
    clock += 100;
    onApprove(); // ignored
    assert.equal(doubleClickCount, 1);
    clock += 400; // 500ms since first click
    onApprove();
    assert.equal(doubleClickCount, 2);
  });
});

describe('web ui components rendered markup', () => {
  let server: ViteDevServer;
  let ui: UiModule;

  before(async () => {
    server = await createServer({
      root: webRoot,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: 'custom',
      logLevel: 'silent',
    });
    ui = (await server.ssrLoadModule('/src/components/ui.tsx')) as UiModule;
  });

  after(async () => {
    await server?.close();
  });

  test('Button renders each variant with its token classes', () => {
    const variants: ButtonVariant[] = ['primary', 'secondary', 'ghost', 'danger', 'link', 'chip'];
    for (const variant of variants) {
      const html = renderToStaticMarkup(
        React.createElement(ui.Button, { variant }, `Action ${variant}`),
      );
      assert.match(html, /^<button\b/);
      const expectedFirstToken =
        variant === 'primary'
          ? 'bg-accent'
          : variant === 'secondary'
            ? 'border-line'
            : variant === 'ghost'
              ? 'text-text-secondary'
              : variant === 'danger'
                ? 'border-status-failed'
                : variant === 'link'
                  ? 'text-accent'
                  : 'bg-surface-sunken';
      assert.ok(
        html.includes(expectedFirstToken),
        `rendered ${variant} missing ${expectedFirstToken}`,
      );
      if (variant === 'chip') {
        assert.ok(html.includes('rounded-full'));
      } else {
        assert.ok(html.includes('rounded-button'));
      }
    }

    const chipHtml = renderToStaticMarkup(
      React.createElement(ui.Chip, { surface: 'grouped' }, 'Suggested'),
    );
    assert.ok(chipHtml.includes('bg-surface-card'));
    assert.ok(chipHtml.includes('rounded-full'));
  });

  test('Switch renders role="switch", aria-checked, aria-labelledby, and token classes', () => {
    const offHtml = renderToStaticMarkup(
      React.createElement(ui.Switch, {
        checked: false,
        onCheckedChange: () => {},
        'aria-labelledby': 'pref-title',
      }),
    );
    assert.match(offHtml, /role="switch"/);
    assert.match(offHtml, /aria-checked="false"/);
    assert.match(offHtml, /aria-labelledby="pref-title"/);
    assert.match(offHtml, /tabindex="0"/i);
    assert.ok(offHtml.includes('bg-line'));
    assert.ok(offHtml.includes('p-1'));
    assert.ok(offHtml.includes('data-checked:bg-accent'));
    assert.ok(offHtml.includes('w-11'));
    assert.ok(offHtml.includes('h-[26px]'));
    assert.ok(offHtml.includes('size-5'));
    assert.ok(offHtml.includes('bg-text-muted'));
    assert.ok(offHtml.includes('data-checked:bg-surface-card'));
    assert.ok(offHtml.includes('data-checked:translate-x-[18px]'));

    const onHtml = renderToStaticMarkup(
      React.createElement(ui.Switch, {
        checked: true,
        onCheckedChange: () => {},
        'aria-labelledby': 'pref-title',
      }),
    );
    assert.match(onHtml, /aria-checked="true"/);
    assert.match(onHtml, /data-checked=""/);

    const disabledHtml = renderToStaticMarkup(
      React.createElement(ui.Switch, {
        checked: false,
        disabled: true,
        onCheckedChange: () => {},
        'aria-label': 'Auto clean',
      }),
    );
    assert.match(disabledHtml, /aria-label="Auto clean"/);
    assert.match(disabledHtml, /aria-disabled="true"/);
    assert.match(disabledHtml, /data-disabled=""/);
    const disabledSwitchTag = disabledHtml.match(/<span\b[^>]*role="switch"[^>]*>/)?.[0] ?? '';
    assert.ok(disabledSwitchTag.length > 0);
    assert.doesNotMatch(disabledSwitchTag, /tabindex="0"/i);
  });

  test('SegmentedControl renders radiogroup ARIA, roving tabIndex, and surface track tokens', () => {
    const html = renderToStaticMarkup(
      React.createElement(ui.SegmentedControl, {
        'aria-label': 'Task filter',
        surface: 'grouped',
        value: 'active',
        onChange: () => {},
        options: [
          { value: 'all', label: 'All' },
          { value: 'active', label: 'Active' },
          { value: 'failed', label: 'Failed' },
        ],
      }),
    );

    assert.match(html, /role="radiogroup"/);
    assert.match(html, /aria-label="Task filter"/);
    assert.ok(html.includes('self-start'));
    assert.ok(html.includes('bg-line'));
    assert.ok(html.includes('rounded-button'));

    const radios = [...html.matchAll(/<button\b[^>]*role="radio"[^>]*>/g)].map((m) => m[0]);
    assert.equal(radios.length, 3);
    assert.match(radios[0]!, /aria-checked="false"/);
    assert.match(radios[0]!, /tabindex="-1"/i);
    assert.match(radios[1]!, /aria-checked="true"/);
    assert.match(radios[1]!, /tabindex="0"/i);
    assert.ok(radios[1]!.includes('bg-control-selected'));
    assert.ok(radios[1]!.includes('font-semibold'));
    assert.match(radios[2]!, /aria-checked="false"/);
    assert.match(radios[2]!, /tabindex="-1"/i);
  });

  test('RowLink renders <a> for href, <button> otherwise, with >=44px height and trailing slot', () => {
    const linkHtml = renderToStaticMarkup(
      React.createElement(ui.RowLink, {
        title: 'Audit log',
        description: '14 allowed steps today',
        href: '/settings/audit',
      }),
    );
    assert.match(linkHtml, /^<a\b[^>]*href="\/settings\/audit"/);
    assert.ok(linkHtml.includes('min-h-11'));
    assert.ok(linkHtml.includes('Audit log'));
    assert.ok(linkHtml.includes('14 allowed steps today'));
    assert.match(linkHtml, /<svg\b/);

    const buttonHtml = renderToStaticMarkup(
      React.createElement(ui.RowLink, {
        title: 'Assistant',
        trailing: 'Open',
        onClick: () => {},
      }),
    );
    assert.match(buttonHtml, /^<button\b[^>]*type="button"/);
    assert.ok(buttonHtml.includes('text-accent'));
    assert.ok(buttonHtml.includes('Open'));
  });

  test('useSettle hook exposes a working settle guard inside a React component', () => {
    let clock = 5_000;
    let captured: ReturnType<UiModule['useSettle']> | undefined;

    function Harness() {
      captured = ui.useSettle({ now: () => clock });
      return React.createElement('div', null, captured.settling() ? 'settling' : 'ready');
    }

    const html = renderToStaticMarkup(React.createElement(Harness));
    assert.equal(html, '<div>ready</div>');
    assert.ok(captured);

    let clicks = 0;
    const guarded = captured.guard(() => {
      clicks++;
    });
    captured.moved();
    guarded();
    clock += 499;
    guarded();
    assert.equal(clicks, 0);
    clock += 1;
    guarded();
    assert.equal(clicks, 1);
  });

  test('CollapsibleText clamps long text with a quiet toggle button and skips toggle for short text', () => {
    const shortHtml = renderToStaticMarkup(
      React.createElement(ui.CollapsibleText, { text: 'Short summary', maxChars: 100 }),
    );
    assert.match(shortHtml, /^<p\b/);
    assert.ok(shortHtml.includes('[overflow-wrap:anywhere]'));
    assert.doesNotMatch(shortHtml, /<button\b/);

    const longHtml = renderToStaticMarkup(
      React.createElement(ui.CollapsibleText, {
        text: 'a'.repeat(240),
        maxChars: 180,
        clampClass: 'line-clamp-3',
      }),
    );
    assert.ok(longHtml.includes('line-clamp-3'));
    assert.ok(longHtml.includes('[overflow-wrap:anywhere]'));
    assert.match(longHtml, /<button\b[^>]*aria-expanded="false"/);
  });

  test('CollapsibleMarkdown uses height cap and fade mask instead of line-clamp over flex markdown', () => {
    const longMd = Array.from({ length: 10 }, (_, i) => `Line ${i + 1} with markdown content`).join(
      '\n\n',
    );
    const html = renderToStaticMarkup(
      React.createElement(ui.CollapsibleMarkdown, {
        maxHeightClass: 'max-h-48',
        children: longMd,
      }),
    );
    assert.ok(html.includes('max-h-48'));
    assert.ok(html.includes('overflow-hidden'));
    assert.ok(
      html.includes('mask-image:linear-gradient(to bottom, currentColor 72%, transparent)'),
    );
    assert.doesNotMatch(html, /line-clamp-/);
    assert.match(html, /<button\b[^>]*aria-expanded="false"/);
  });

  test('Button and Chip loading state disables control, sets aria-busy, and renders WorkingRing', () => {
    const btnHtml = renderToStaticMarkup(
      React.createElement(
        ui.Button,
        { variant: 'primary', loading: true, loadingLabel: 'Saving...' },
        'Save',
      ),
    );
    assert.match(btnHtml, /disabled=""/);
    assert.match(btnHtml, /aria-busy="true"/);
    assert.ok(btnHtml.includes('qk-working-ring'));
    assert.ok(btnHtml.includes('Saving...'));
    assert.ok(!btnHtml.includes('>Save<'));

    const chipHtml = renderToStaticMarkup(
      React.createElement(ui.Chip, { loading: true }, 'Run now'),
    );
    assert.match(chipHtml, /disabled=""/);
    assert.match(chipHtml, /aria-busy="true"/);
    assert.ok(chipHtml.includes('qk-working-ring'));
    assert.ok(chipHtml.includes('Run now'));

    const barHtml = renderToStaticMarkup(
      React.createElement(ui.IndeterminateProgressBar, { label: 'Updating' }),
    );
    assert.match(barHtml, /role="progressbar"/);
    assert.match(barHtml, /aria-label="Updating"/);
    assert.ok(barHtml.includes('qk-indeterminate-bar'));
  });
});
