// Tests for Phase 0 shared mobile UI primitives and component contracts: button kinds, Chip,
// Switch, SegmentedControl, RowLink, and useSettle (DESIGN 5, 7, 8, 10, 14).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { theme } from '@quokka/tokens';
import {
  buttonTokens,
  chipTokens,
  createSettleGuard,
  modalAnimationType,
  motionDuration,
  rowLinkTokens,
  segmentedOptionTokens,
  segmentedTrackTokens,
  SETTLE_MS,
  shouldAnimateScroll,
  switchTokens,
  type ButtonVariant,
  type MobileTokenSource,
} from '../src/lib/ui-primitives.ts';

function palette(scheme: 'light' | 'dark'): MobileTokenSource {
  return {
    color: theme.color[scheme],
    space: theme.space,
    radius: theme.radius,
    size: theme.size,
  };
}

describe('mobile ui primitives', () => {
  for (const scheme of ['light', 'dark'] as const) {
    test(`every button kind resolves exact ${scheme} tokens with full radius and >=44pt touch target`, () => {
      const t = palette(scheme);
      const variants: ButtonVariant[] = ['primary', 'secondary', 'ghost', 'danger', 'link', 'chip'];

      for (const variant of variants) {
        const spec = buttonTokens(t, variant);
        assert.equal(
          spec.borderRadius,
          theme.radius.full,
          `${variant} must use full radius on phone`,
        );
        assert.equal(spec.minHeight, 44, `${variant} must be at least 44pt tall`);
      }

      const primary = buttonTokens(t, 'primary');
      assert.equal(primary.backgroundColor, t.color.accent);
      assert.equal(primary.color, t.color['accent.on']);
      assert.equal(primary.borderWidth, 0);

      const secondary = buttonTokens(t, 'secondary');
      assert.equal(secondary.backgroundColor, t.color['surface.card']);
      assert.equal(secondary.color, t.color['text.primary']);
      assert.equal(secondary.borderColor, t.color.line);
      assert.equal(secondary.borderWidth, 1);

      const ghost = buttonTokens(t, 'ghost');
      assert.equal(ghost.backgroundColor, 'transparent');
      assert.equal(ghost.color, t.color['text.secondary']);
      assert.equal(ghost.borderWidth, 0);

      const danger = buttonTokens(t, 'danger');
      assert.equal(danger.backgroundColor, t.color['surface.card']);
      assert.equal(danger.color, t.color['status.failed']);
      assert.equal(danger.borderColor, t.color['status.failed']);
      assert.equal(danger.borderWidth, 1);

      const link = buttonTokens(t, 'link');
      assert.equal(link.backgroundColor, 'transparent');
      assert.equal(link.color, t.color.accent);
      assert.equal(link.borderWidth, 0);
      assert.equal(link.accessibilityRole, 'link');

      const chip = buttonTokens(t, 'chip');
      assert.equal(chip.backgroundColor, t.color['surface.card']);
      assert.equal(chip.color, t.color['text.primary']);
      assert.equal(chip.borderWidth, 0);
      assert.equal(chip.paddingHorizontal, 16);

      assert.equal(chipTokens(t, 'grouped').backgroundColor, t.color['surface.card']);
      assert.equal(chipTokens(t, 'page').backgroundColor, t.color['surface.sunken']);
    });

    test(`Switch, SegmentedControl, and RowLink resolve exact ${scheme} tokens`, () => {
      const t = palette(scheme);

      const sw = switchTokens(t);
      assert.equal(sw.trackColor.true, t.color.accent);
      assert.equal(sw.trackColor.false, t.color.line);
      assert.equal(sw.ios_backgroundColor, t.color.line);
      assert.equal(sw.thumbColor.true, t.color['surface.card']);
      assert.equal(sw.thumbColor.false, t.color['text.muted']);
      assert.equal(sw.trackWidth, 44);
      assert.equal(sw.trackHeight, 26);
      assert.equal(sw.trackPadding, 4);
      assert.equal(sw.thumbSize, 20);
      assert.equal(sw.thumbTravel, 18);
      assert.equal(sw.minHeight, 44);

      const trackGrouped = segmentedTrackTokens(t, 'grouped');
      assert.equal(trackGrouped.backgroundColor, t.color.line);
      assert.equal(trackGrouped.padding, 4);
      assert.equal(trackGrouped.gap, 4);
      assert.equal(trackGrouped.borderRadius, theme.radius.full);

      const trackPage = segmentedTrackTokens(t, 'page');
      assert.equal(trackPage.backgroundColor, t.color['surface.sunken']);

      const selectedOpt = segmentedOptionTokens(t, true);
      assert.equal(selectedOpt.backgroundColor, t.color['control.selected']);
      assert.equal(selectedOpt.fontWeight, 'semibold');
      assert.equal(selectedOpt.minHeight, 44);
      assert.equal(selectedOpt.paddingHorizontal, 16);
      assert.equal(selectedOpt.borderRadius, theme.radius.full);

      const unselectedOpt = segmentedOptionTokens(t, false);
      assert.equal(unselectedOpt.backgroundColor, 'transparent');
      assert.equal(unselectedOpt.fontWeight, 'regular');

      const row = rowLinkTokens(t);
      assert.equal(row.minHeight, 44);
      assert.equal(row.paddingHorizontal, 16);
      assert.equal(row.paddingVertical, 12);
      assert.equal(row.gap, 12);
      assert.equal(row.trailingColor, t.color.accent);
    });
  }

  test('createSettleGuard ignores taps for 500ms after moved(), then resumes', () => {
    assert.equal(SETTLE_MS, 500);

    let clock = 2_000;
    const settle = createSettleGuard({ now: () => clock });
    let taps = 0;
    const onPress = settle.guard(() => {
      taps++;
    });

    onPress();
    assert.equal(taps, 1);

    settle.moved();
    onPress();
    clock += 499;
    onPress();
    assert.equal(taps, 1);
    assert.equal(settle.settling(), true);

    clock += 1;
    assert.equal(settle.settling(), false);
    onPress();
    assert.equal(taps, 2);
  });

  test('mobile ui.tsx wires Switch, SegmentedControl, RowLink, and overlay.scrim accessibility contracts', () => {
    const uiSource = readFileSync(
      fileURLToPath(new URL('../src/components/ui.tsx', import.meta.url)),
      'utf8',
    );
    assert.match(uiSource, /accessibilityRole="switch"/);
    assert.match(
      uiSource,
      /thumbColor=\{checked \? spec\.thumbColor\.true : spec\.thumbColor\.false\}/,
    );
    assert.match(uiSource, /accessibilityRole="radiogroup"/);
    assert.match(uiSource, /accessibilityRole="radio"/);
    assert.match(uiSource, /export function Chip\(/);
    assert.match(uiSource, /export function RowLink\(/);
    assert.match(uiSource, /export function useSettle\(/);
    assert.match(uiSource, /theme\.color\['overlay\.scrim'\]/);
    assert.match(uiSource, /AccessibilityInfo\.isReduceMotionEnabled/);
    assert.match(uiSource, /animationType=\{modalAnimationType\(reducedMotion\)\}/);
  });

  test('reduced motion helpers downgrade slide modals to fade and disable animated scroll (#119)', () => {
    assert.equal(modalAnimationType(false), 'slide');
    assert.equal(modalAnimationType(true), 'fade');
    assert.equal(shouldAnimateScroll(true, false), true);
    assert.equal(shouldAnimateScroll(true, true), false);
    assert.equal(shouldAnimateScroll(false, false), false);
    assert.equal(motionDuration(200, false), 200);
    assert.equal(motionDuration(200, true), 0);

    const pillSource = readFileSync(
      fileURLToPath(new URL('../src/components/event-pill.tsx', import.meta.url)),
      'utf8',
    );
    assert.match(pillSource, /usePrefersReducedMotion/);
    const assistantSource = readFileSync(
      fileURLToPath(new URL('../src/components/assistant-pane.tsx', import.meta.url)),
      'utf8',
    );
    assert.match(assistantSource, /shouldAnimateScroll\(target\.animated,\s*reducedMotion\)/);
    const taskSource = readFileSync(
      fileURLToPath(new URL('../app/tasks/[id].tsx', import.meta.url)),
      'utf8',
    );
    assert.match(taskSource, /shouldAnimateScroll\(target\.animated,\s*reducedMotion\)/);
  });

  test('ScrollToBottomButton anchors cleanly at bottom without Yoga percentage bottom: 100% overlap', () => {
    const uiSource = readFileSync(
      fileURLToPath(new URL('../src/components/ui.tsx', import.meta.url)),
      'utf8',
    );
    const fnIdx = uiSource.indexOf('export function ScrollToBottomButton(');
    assert.ok(fnIdx > 0, 'expected ScrollToBottomButton in ui.tsx');
    const fnBody = uiSource.slice(fnIdx);
    assert.doesNotMatch(
      fnBody,
      /bottom:\s*['"]100%['"]/,
      'ScrollToBottomButton must not rely on bottom: "100%" over an auto-height dock in Yoga',
    );
    assert.match(fnBody, /scrollToBottomAnchor,\s*\{\s*bottom:\s*gap\s*\}/);
    assert.match(uiSource, /splitTextWithLinks/);
  });

  test('mobile Conversation merges outline trigger into single-row LivingQuokkaHeader and uses bordered surface.card composer', () => {
    const indexSource = readFileSync(
      fileURLToPath(new URL('../app/(tabs)/index.tsx', import.meta.url)),
      'utf8',
    );
    assert.match(indexSource, /leftDeskPanOffsets\(deskOpen\)/);
    assert.match(indexSource, /\.withRef\(deskPanRef\)/);
    assert.match(indexSource, /<LivingQuokkaHeader[\s\S]*trailing=/);
    assert.match(indexSource, /<ListBullets\b/);

    const paneSource = readFileSync(
      fileURLToPath(new URL('../src/components/assistant-pane.tsx', import.meta.url)),
      'utf8',
    );
    assert.match(paneSource, /!standalone && outlineBaseGroups\.length > 0/);
    assert.match(paneSource, /surface="card"/);
    assert.match(paneSource, /formatOutlineTitle/);
    assert.match(paneSource, /linkify/);

    const composerSource = readFileSync(
      fileURLToPath(new URL('../src/components/assistant-composer.tsx', import.meta.url)),
      'utf8',
    );
    assert.match(
      composerSource,
      /borderWidth:\s*surface === 'card' \? StyleSheet\.hairlineWidth : 0/,
    );
  });
});
