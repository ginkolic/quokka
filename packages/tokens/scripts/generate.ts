// tokens.json -> CSS variables, the Tailwind theme and the Expo theme. The test checks the
// committed copies match; never edit the generated files by hand.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

export type TextScaleName = 'small' | 'standard' | 'large';

export interface Tokens {
  color: Record<string, { light: string; dark: string; role: string }>;
  font: Record<string, { value: string; role: string }>;
  text: Record<string, { size: number; leading: number }>;
  textScale: Record<TextScaleName, Record<string, number>>;
  weight: Record<string, number>;
  space: Record<string, number>;
  radius: Record<string, number>;
  motion: Record<string, number>;
  easing: Record<
    string,
    { css: string; spring: { damping: number; stiffness: number; mass: number }; role: string }
  >;
  shadow: Record<string, { light: string; dark: string; role: string }>;
  breakpoint: Record<string, number>;
  size: Record<string, number>;
}

export function readTokens(): Tokens {
  return JSON.parse(readFileSync(join(root, 'tokens.json'), 'utf8')) as Tokens;
}

/** surface.card -> surface-card; status.needsYou -> status-needs-you. */
export const cssName = (name: string) =>
  name.replaceAll('.', '-').replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

const HEADER = 'Generated from tokens.json by scripts/generate.ts. Do not edit.';

function css(tokens: Tokens): string {
  const colors = (theme: 'light' | 'dark', indent: string) =>
    Object.entries(tokens.color)
      .map(([name, value]) => `${indent}--qk-color-${cssName(name)}: ${value[theme]};`)
      .join('\n');
  const shadows = (theme: 'light' | 'dark', indent: string) =>
    Object.entries(tokens.shadow)
      .map(([name, value]) => `${indent}--qk-shadow-${cssName(name)}: ${value[theme]};`)
      .join('\n');
  const rest = [
    ...Object.entries(tokens.font).map(([n, v]) => `--qk-font-${n}: ${v.value};`),
    ...Object.entries(tokens.text).flatMap(([n, v]) => [
      `--qk-text-${n}: ${v.size}px;`,
      `--qk-leading-${n}: ${v.leading};`,
    ]),
    ...Object.entries(tokens.weight).map(([n, v]) => `--qk-weight-${n}: ${v};`),
    ...Object.entries(tokens.space).map(([n, v]) => `--qk-space-${n}: ${v}px;`),
    ...Object.entries(tokens.radius).map(([n, v]) => `--qk-radius-${n}: ${v}px;`),
    ...Object.entries(tokens.motion).map(([n, v]) => `--qk-motion-${n}: ${v}ms;`),
    ...Object.entries(tokens.easing).map(([n, v]) => `--qk-ease-${cssName(n)}: ${v.css};`),
    ...Object.entries(tokens.size).map(([n, v]) => `--qk-size-${cssName(n)}: ${v}px;`),
    '--qk-reading-width: var(--qk-size-reading-width);',
  ].map((line) => `  ${line}`);
  const scaleBlock = (name: Exclude<TextScaleName, 'standard'>) => {
    const entries = Object.entries(tokens.textScale[name])
      .map(([level, size]) => `  --qk-text-${level}: ${size}px;`)
      .join('\n');
    return `:root[data-font-size='${name}'] {\n${entries}\n}`;
  };
  return `/* ${HEADER} */
:root {
  color-scheme: light dark;
${colors('light', '  ')}
${shadows('light', '  ')}
${rest.join('\n')}
}

:root[data-theme='light'] {
  color-scheme: light;
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme='light']) {
${colors('dark', '    ')}
${shadows('dark', '    ')}
  }
}

:root[data-theme='dark'] {
  color-scheme: dark;
${colors('dark', '  ')}
${shadows('dark', '  ')}
}

${scaleBlock('small')}

${scaleBlock('large')}

:root[data-reading-width='wide'] {
  --qk-reading-width: var(--qk-size-reading-width-wide);
}
`;
}

/**
 * Tailwind's theme, made only of the tokens: its own colors, fonts, sizes, radii and shadows are
 * cleared, so a class outside the tokens does not exist.
 */
function tailwind(tokens: Tokens): string {
  const lines = [
    '--color-*: initial;',
    '--font-*: initial;',
    '--text-*: initial;',
    '--font-weight-*: initial;',
    '--radius-*: initial;',
    '--shadow-*: initial;',
    '--breakpoint-*: initial;',
    '--color-transparent: transparent;',
    '--color-current: currentColor;',
    ...Object.keys(tokens.color).map(
      (n) => `--color-${cssName(n)}: var(--qk-color-${cssName(n)});`,
    ),
    ...Object.keys(tokens.font).map((n) => `--font-${n}: var(--qk-font-${n});`),
    ...Object.keys(tokens.text).flatMap((n) => [
      `--text-${n}: var(--qk-text-${n});`,
      `--text-${n}--line-height: var(--qk-leading-${n});`,
    ]),
    ...Object.keys(tokens.weight).map((n) => `--font-weight-${n}: var(--qk-weight-${n});`),
    // The 4px grid: p-1 is 4px, p-4 is 16px.
    `--spacing: ${tokens.space['1']}px;`,
    ...Object.keys(tokens.radius).map((n) => `--radius-${n}: var(--qk-radius-${n});`),
    ...Object.keys(tokens.shadow).map(
      (n) => `--shadow-${cssName(n)}: var(--qk-shadow-${cssName(n)});`,
    ),
    ...Object.entries(tokens.breakpoint).map(([n, v]) => `--breakpoint-${n}: ${v}px;`),
    // Small state changes; panels and sheets name --qk-motion-panel themselves.
    '--default-transition-duration: var(--qk-motion-small);',
    '--default-transition-timing-function: var(--qk-ease-standard);',
    ...Object.keys(tokens.easing).map((n) => `--ease-${cssName(n)}: var(--qk-ease-${cssName(n)});`),
  ];
  return `/* ${HEADER} */
@theme inline {
${lines.map((line) => `  ${line}`).join('\n')}
}
`;
}

function parseRgbaShadow(cssValue: string): {
  shadowColor: string;
  shadowOffset: { width: number; height: number };
  shadowOpacity: number;
  shadowRadius: number;
  elevation: number;
} {
  const match = cssValue.match(
    /(-?\d+)(?:px)?\s+(-?\d+)(?:px)?\s+(\d+)(?:px)?\s+rgba\(\s*(\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\s*\)/,
  );
  if (!match) throw new Error(`Cannot parse shadow token for Expo: ${cssValue}`);
  const [, x, y, blur, r, g, b, alpha] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const hex = (n: string) => Number(n).toString(16).padStart(2, '0').toUpperCase();
  const height = Number(y);
  return {
    shadowColor: `#${hex(r)}${hex(g)}${hex(b)}`,
    shadowOffset: { width: Number(x), height },
    shadowOpacity: Number(alpha),
    shadowRadius: Number(blur),
    elevation: Math.max(1, height),
  };
}

function expo(tokens: Tokens): string {
  const theme = (mode: 'light' | 'dark') =>
    Object.fromEntries(Object.entries(tokens.color).map(([n, v]) => [n, v[mode]]));
  const shadow = Object.fromEntries(
    Object.entries(tokens.shadow).map(([n, v]) => [
      n,
      { light: parseRgbaShadow(v.light), dark: parseRgbaShadow(v.dark) },
    ]),
  );
  const font = Object.fromEntries(
    Object.entries(tokens.font).map(([n, v]) => {
      const first =
        v.value
          .split(',')[0]
          ?.trim()
          .replace(/^['"]|['"]$/g, '') ?? '';
      return [n, first.replace(/\s+Variable$/, '').replace(/\s+/g, '')];
    }),
  );
  const easing = Object.fromEntries(Object.entries(tokens.easing).map(([n, v]) => [n, v.spring]));
  const value = {
    color: { light: theme('light'), dark: theme('dark') },
    font,
    text: tokens.text,
    textScale: tokens.textScale,
    weight: tokens.weight,
    space: tokens.space,
    radius: tokens.radius,
    motion: tokens.motion,
    easing,
    shadow,
    size: tokens.size,
  };
  return `// ${HEADER}\n\nexport const theme = ${JSON.stringify(value, null, 2)} as const;\n`;
}

/** The generated files' contents, by path relative to the package. */
export function generate(tokens = readTokens()): Record<string, string> {
  return {
    'generated/tokens.css': css(tokens),
    'generated/tailwind.css': tailwind(tokens),
    'generated/theme.ts': expo(tokens),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  mkdirSync(join(root, 'generated'), { recursive: true });
  for (const [path, content] of Object.entries(generate()))
    writeFileSync(join(root, path), content);
}
