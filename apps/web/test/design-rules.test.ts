// The DESIGN.md rules a machine can check (section 18), over every source file of the web app.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const src = fileURLToPath(new URL('../src', import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

const sources = files(src)
  .filter((path) => /\.(tsx?|css)$/.test(path))
  .map((path) => ({ path: relative(src, path), text: readFileSync(path, 'utf8') }));

/** Comments may quote copy and name things freely. */
const comment = /^\s*(\/\/|\/\*|\*)/;

function offenders(pattern: RegExp, only?: RegExp): string[] {
  return sources
    .filter(({ path }) => !only || only.test(path))
    .flatMap(({ path, text }) =>
      text
        .split('\n')
        .flatMap((line, i) =>
          pattern.test(line) && !comment.test(line) ? [`${path}:${i + 1}: ${line.trim()}`] : [],
        ),
    );
}

test('no raw colors: every color is a token (DESIGN 5)', () => {
  assert.deepEqual(
    offenders(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(|\boklch\(|-\[#|\bbg-(?:black|white)\b/i),
    [],
  );
});

const RAW_SCRIM_COLOR = /\brgba?\(|\bhsla?\(|\boklch\(|\bbg-(?:black|white)\b/i;
const SCRIM_CONTEXT = /backdrop|scrim/i;
const ADHOC_SCRIM_CLASS = /\bbg-(?!overlay-scrim\b)[a-z0-9-]+\/\d+|\bcolor-mix\(/i;

function findRawScrimViolations(entries: readonly { path: string; text: string }[]): string[] {
  return entries.flatMap(({ path, text }) =>
    text.split('\n').flatMap((line, i) => {
      if (comment.test(line)) return [];
      if (RAW_SCRIM_COLOR.test(line)) return [`${path}:${i + 1}: ${line.trim()}`];
      if (SCRIM_CONTEXT.test(line) && ADHOC_SCRIM_CLASS.test(line)) {
        return [`${path}:${i + 1}: ${line.trim()}`];
      }
      return [];
    }),
  );
}

test('scrims and backdrops use the overlay.scrim token only (DESIGN 5)', () => {
  assert.deepEqual(findRawScrimViolations(sources), []);

  const uiFile = sources.find((entry) => entry.path.replaceAll('\\', '/') === 'components/ui.tsx');
  assert.ok(uiFile, 'expected components/ui.tsx in web sources');
  assert.match(uiFile.text, /backdropClass\s*=[\s\S]*bg-overlay-scrim/);

  // Verify the rule itself rejects raw rgba() and ad-hoc translucent scrims while accepting the token.
  const bad = findRawScrimViolations([
    {
      path: 'synthetic.tsx',
      text: [
        '<div className="fixed inset-0 bg-[rgba(28,28,26,0.35)]" />',
        '<div style={{ background: "RGBA(0, 0, 0, 0.5)" }} />',
        'const backdropClass = "fixed inset-0 bg-surface-page/80";',
        'const scrimClass = "fixed inset-0 bg-black/35";',
        'const okBackdrop = "fixed inset-0 bg-overlay-scrim";',
      ].join('\n'),
    },
  ]);
  assert.equal(bad.length, 4);
});

test('no font families in components, only the font tokens (DESIGN 6)', () => {
  assert.deepEqual(offenders(/font-family(?!: var\(--qk-font-)|fontFamily|font-\[/), []);
});

const ARBITRARY_LEADING = /\bleading-\[|line-height\s*:(?!\s*var\(--qk-leading-)|\blineHeight\s*:/;

function findArbitraryLeadingViolations(
  entries: readonly { path: string; text: string }[],
): string[] {
  return entries.flatMap(({ path, text }) =>
    text
      .split('\n')
      .flatMap((line, i) =>
        ARBITRARY_LEADING.test(line) && !comment.test(line)
          ? [`${path}:${i + 1}: ${line.trim()}`]
          : [],
      ),
  );
}

test('no arbitrary line-height values: use type tokens (DESIGN 6, 16)', () => {
  assert.deepEqual(findArbitraryLeadingViolations(sources), []);

  const bad = findArbitraryLeadingViolations([
    {
      path: 'synthetic.tsx',
      text: [
        '<p className="text-heading leading-[1.75]">hi</p>',
        '<p style={{ lineHeight: 1.75 }}>hi</p>',
        'p { line-height: 1.75; }',
        '<p className="text-reading">ok</p>',
        'html { line-height: var(--qk-leading-body); }',
      ].join('\n'),
    },
  ]);
  assert.equal(bad.length, 3);
});

test('no literal Chinese copy outside the string catalog (DESIGN 12)', () => {
  assert.deepEqual(offenders(/[㐀-鿿＀-￯]/, /\.tsx?$/), []);
});

test('icons only from Phosphor (DESIGN 9)', () => {
  const imports = sources.flatMap(({ path, text }) =>
    [...text.matchAll(/from '([^']*(?:icon|lucide)[^']*)'/gi)]
      .filter((m) => m[1] !== '@phosphor-icons/react')
      .map((m) => `${path}: ${m[1]}`),
  );
  assert.deepEqual(imports, []);
});

test('no shadows outside overlays and no decorative gradients (DESIGN 5, 8)', () => {
  assert.deepEqual(offenders(/\bshadow-(?!overlay\b)|\bbg-gradient|\bbg-linear|\bblur-/), []);
});

test('no undefined Tailwind breakpoints: use tablet: or desktop: (DESIGN 7)', () => {
  assert.deepEqual(offenders(/\b(?:sm|md|lg|xl|2xl):/, /\.tsx?$/), []);
});

test('no camelCase status-needsYou classes: use kebab-case token names (DESIGN 5, 16)', () => {
  assert.deepEqual(
    offenders(/\b(?:bg|text|border|ring|fill|stroke)-status-needsYou\b/, /\.tsx?$/),
    [],
  );
});

// DESIGN 2 ("One count only"): the Needs you count on Today's entry is the only count badge. Its
// signatures are the "99+" cap, the NeedsYouCount component and a filled needs-you pill sized to
// hold text; status dots (size-2) and soft backgrounds stay allowed everywhere.
const badgeHome = 'components/parts.tsx';
const shell = 'app.tsx';
/** The file of an offenders() line, with / separators on every OS. */
const fileOf = (line: string) => line.split(':')[0]!.replaceAll('\\', '/');

test('the "99+" count cap lives only in the one count badge (DESIGN 2)', () => {
  assert.deepEqual(
    offenders(/99\+/).filter((line) => fileOf(line) !== badgeHome),
    [],
  );
});

test('NeedsYouCount is used only by the shell navigation (DESIGN 2)', () => {
  assert.deepEqual(
    offenders(/<NeedsYouCount\b/).filter((line) => fileOf(line) !== shell),
    [],
  );
});

test('no other filled needs-you pill sized for a count (DESIGN 2)', () => {
  assert.deepEqual(
    offenders(
      /\bbg-status-needs-you\b(?!-)[^'"`]*\bmin-w-|\bmin-w-[^'"`]*\bbg-status-needs-you\b(?!-)/,
    ).filter((line) => fileOf(line) !== badgeHome),
    [],
  );
});

// DESIGN 14 ("One focus mark per control"): a text field marks focus with one 2px outline inside
// its edge. An outline outside the field, or an accent border on top of the global ring, reads as
// two rings, because text fields match :focus-visible on every click.
test('text fields mark focus with one inset outline (DESIGN 14)', () => {
  assert.deepEqual(offenders(/focus-within:outline-offset-|focus(?:-within)?:border-accent/), []);
});
