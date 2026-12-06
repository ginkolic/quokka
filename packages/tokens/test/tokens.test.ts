import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { generate, readTokens } from '../scripts/generate.ts';

const tokens = readTokens();

test('the committed generated files match tokens.json', () => {
  for (const [path, content] of Object.entries(generate()))
    assert.equal(
      readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n'),
      content,
      `${path} is out of date: run pnpm --filter @quokka/tokens generate`,
    );
});

const HEX_COLOR = /^#[0-9A-F]{6}$/;
const RGBA_COLOR = /^rgba\(\d{1,3},\s*\d{1,3},\s*\d{1,3},\s*(?:0(?:\.\d+)?|1(?:\.0+)?)\)$/;

test('every color has a light and a dark value and a role, and names are semantic', () => {
  for (const [name, value] of Object.entries(tokens.color)) {
    const format = name.startsWith('overlay.') ? RGBA_COLOR : HEX_COLOR;
    assert.match(value.light, format, name);
    assert.match(value.dark, format, name);
    assert.ok(value.role.length > 0, name);
    assert.doesNotMatch(name, /\d|gray|grey|blue|red|green|orange/i, name);
  }
  for (const [name, value] of Object.entries(tokens.shadow)) {
    assert.ok(value.light.length > 0, name);
    assert.ok(value.dark.length > 0, name);
    assert.ok(value.role.length > 0, name);
  }
});

test('spacing and radii sit on the 4px grid, and motion stays under 300ms', () => {
  for (const [name, px] of Object.entries(tokens.space)) assert.equal(px % 4, 0, name);
  for (const [name, ms] of Object.entries(tokens.motion)) assert.ok(ms <= 300, name);
  for (const [name, curve] of Object.entries(tokens.easing)) {
    assert.match(curve.css, /^cubic-bezier\(/, name);
    assert.ok(
      curve.spring.damping > 0 && curve.spring.stiffness > 0 && curve.spring.mass > 0,
      name,
    );
    assert.ok(curve.role.length > 0, name);
  }
  assert.ok(tokens.text.body!.size >= 14);
  assert.ok(tokens.text.body!.leading >= 1.6);
  assert.equal(tokens.text.reading!.size, 16);
  assert.equal(tokens.text.reading!.leading, 1.75);
  assert.ok(tokens.size.touch! >= 44);
  assert.ok(tokens.size.readingWidthWide! > tokens.size.readingWidth!);
  const allLevels = Object.keys(tokens.text);
  for (const level of allLevels) {
    assert.equal(tokens.textScale.standard[level], tokens.text[level]!.size, `standard.${level}`);
    if (level === 'caption') {
      // Caption holds a 12px Chinese legibility floor in both small and standard scales.
      assert.ok(tokens.textScale.small[level]! >= 12, `small.${level} >= 12`);
      assert.ok(
        tokens.textScale.small[level]! <= tokens.textScale.standard[level]!,
        `small.${level}`,
      );
    } else {
      assert.ok(
        tokens.textScale.small[level]! < tokens.textScale.standard[level]!,
        `small.${level}`,
      );
    }
    assert.ok(tokens.textScale.standard[level]! < tokens.textScale.large[level]!, `large.${level}`);
  }
  const levels = ['caption', 'secondary', 'body', 'heading', 'title', 'display'] as const;
  for (const scale of ['small', 'standard', 'large'] as const) {
    for (let i = 1; i < levels.length; i++) {
      const prev = tokens.textScale[scale][levels[i - 1]!]!;
      const curr = tokens.textScale[scale][levels[i]!]!;
      if (levels[i - 1] === 'caption' && scale === 'small') {
        assert.ok(prev <= curr, `${scale}: ${levels[i - 1]} <= ${levels[i]}`);
      } else {
        assert.ok(prev < curr, `${scale}: ${levels[i - 1]} < ${levels[i]}`);
      }
    }
    assert.ok(
      tokens.textScale[scale].body! < tokens.textScale[scale].reading! &&
        tokens.textScale[scale].reading! < tokens.textScale[scale].title!,
      `${scale}: body < reading < title`,
    );
  }
});

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

test('text and meaningful marks meet WCAG AA in both themes', () => {
  const surfaces = ['surface.page', 'surface.card', 'surface.sunken', 'surface.grouped'];
  const text = [
    'text.primary',
    'text.secondary',
    'text.muted',
    'accent',
    'status.needsYou',
    'status.done',
    'status.failed',
    'diff.added',
    'diff.removed',
  ];
  const pairs: [string, string, number][] = [
    ...text.flatMap((fg) => surfaces.map((bg): [string, string, number] => [fg, bg, 4.5])),
    ['accent.on', 'accent', 4.5],
    ['text.primary', 'accent.soft', 4.5],
    ['text.primary', 'control.selected', 4.5],
    ['status.needsYou', 'status.needsYou.soft', 4.5],
    ['text.primary', 'status.needsYou.soft', 4.5],
    // Cameras need a strong difference; well above what text needs.
    ['qr.module', 'qr.surface', 7],
  ];
  const failures: string[] = [];
  for (const theme of ['light', 'dark'] as const)
    for (const [fg, bg, min] of pairs) {
      const ratio = contrast(tokens.color[fg]![theme], tokens.color[bg]![theme]);
      if (ratio < min) failures.push(`${theme}: ${fg} on ${bg} is ${ratio.toFixed(2)}`);
    }
  assert.deepEqual(failures, []);
});
