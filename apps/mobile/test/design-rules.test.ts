// The DESIGN.md rules a machine can check (section 18), over every source file of the mobile app.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const dirs = ['app', 'src'].map((d) => join(root, d)).filter((d) => existsSync(d));

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

const sources = dirs
  .flatMap((dir) => files(dir))
  .filter((path) => /\.tsx?$/.test(path))
  .map((path) => ({
    path: relative(root, path).replaceAll('\\', '/'),
    text: readFileSync(path, 'utf8'),
  }));

/** Comments may quote copy and name things freely. */
const comment = /^\s*(\/\/|\/\*|\*)/;

function offenders(pattern: RegExp, filter?: (path: string) => boolean): string[] {
  return sources
    .filter(({ path }) => !filter || filter(path))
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
    offenders(
      /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(|\boklch\(|(?:backgroundColor|borderColor|color)\s*:\s*['"](?:black|white)['"]/i,
    ),
    [],
  );
});

const RAW_MOBILE_SCRIM =
  /\brgba?\(|\bhsla?\(|\boklch\(|(?:backgroundColor)\s*:\s*['"](?:black|white)['"]/i;
const SCRIM_LINE = /backdrop|scrim/i;
const NON_TOKEN_SCRIM_BG = /theme\.color\[['"](?!overlay\.scrim['"])[^\]]+['"]\]/;

function findMobileScrimViolations(entries: readonly { path: string; text: string }[]): string[] {
  return entries.flatMap(({ path, text }) =>
    text.split('\n').flatMap((line, i) => {
      if (comment.test(line)) return [];
      if (RAW_MOBILE_SCRIM.test(line)) return [`${path}:${i + 1}: ${line.trim()}`];
      // Reject scrims built by tinting a text token instead of using overlay.scrim.
      if (SCRIM_LINE.test(line) && /text\.primary/.test(line) && NON_TOKEN_SCRIM_BG.test(line)) {
        return [`${path}:${i + 1}: ${line.trim()}`];
      }
      return [];
    }),
  );
}

test("scrims and backdrops use theme.color['overlay.scrim'] token only (DESIGN 5)", () => {
  assert.deepEqual(findMobileScrimViolations(sources), []);

  const uiFile = sources.find((entry) => entry.path === 'src/components/ui.tsx');
  assert.ok(uiFile, 'expected src/components/ui.tsx in mobile sources');
  assert.match(uiFile.text, /theme\.color\['overlay\.scrim'\]/);

  // Verify the rule itself rejects raw rgba() / named scrims while accepting overlay.scrim.
  const bad = findMobileScrimViolations([
    {
      path: 'synthetic.tsx',
      text: [
        "const scrim = { backgroundColor: 'rgba(28, 28, 26, 0.35)' };",
        'const darkScrim = { backgroundColor: "RGBA(0,0,0,0.5)" };',
        "const rawBlack = { backgroundColor: 'black' };",
        "const hackBackdrop = { backgroundColor: theme.color['text.primary'] };",
        "const okBackdrop = { backgroundColor: theme.color['overlay.scrim'] };",
      ].join('\n'),
    },
  ]);
  assert.equal(bad.length, 4);
});

test('no raw font families outside src/theme (DESIGN 6)', () => {
  assert.deepEqual(
    offenders(/\bfontFamily\s*:/, (path) => !path.startsWith('src/theme/')),
    [],
  );
});

const ARBITRARY_MOBILE_LEADING =
  /\bleading-\[|\blineHeight\s*:|theme\.text\.[a-z]+\.size\s*\*\s*\d/i;

function findArbitraryLeadingViolations(
  entries: readonly { path: string; text: string }[],
): string[] {
  return entries
    .filter(({ path }) => !path.startsWith('src/theme/'))
    .flatMap(({ path, text }) =>
      text
        .split('\n')
        .flatMap((line, i) =>
          ARBITRARY_MOBILE_LEADING.test(line) && !comment.test(line)
            ? [`${path}:${i + 1}: ${line.trim()}`]
            : [],
        ),
    );
}

test('no arbitrary line-height or leading values outside src/theme (DESIGN 6, 16)', () => {
  assert.deepEqual(findArbitraryLeadingViolations(sources), []);

  const bad = findArbitraryLeadingViolations([
    {
      path: 'src/components/synthetic.tsx',
      text: [
        'const cls = "text-heading leading-[1.75]";',
        'const badStyle = { fontSize: theme.text.heading.size, lineHeight: 30 };',
        'const badCalc = Math.round(theme.text.heading.size * 1.75);',
        'const okStyle = textStyle(theme, "reading", "regular");',
        'const okCalc = Math.round(theme.text.reading.size * theme.text.reading.leading);',
      ].join('\n'),
    },
  ]);
  assert.equal(bad.length, 3);
});

test('no literal Chinese copy outside the string catalog (DESIGN 12)', () => {
  assert.deepEqual(offenders(/[㐀-鿿＀-￯]/), []);
});

test('icons only from phosphor-react-native (DESIGN 9)', () => {
  const imports = sources.flatMap(({ path, text }) =>
    [...text.matchAll(/from '([^']*(?:icon|lucide)[^']*)'/gi)]
      .filter((m) => m[1] !== 'phosphor-react-native')
      .map((m) => `${path}: ${m[1]}`),
  );
  assert.deepEqual(imports, []);
});

test('no shadows or elevation outside src/theme and no decorative gradients (DESIGN 5, 8)', () => {
  assert.deepEqual(
    offenders(
      /\b(shadowColor|shadowOffset|shadowOpacity|shadowRadius|elevation)\s*:|LinearGradient/,
      (path) => !path.startsWith('src/theme/'),
    ),
    [],
  );
});

// DESIGN 2 ("One count only"): the Needs you count on Today's entry is the only count badge. Its
// signatures on the phone are the "99+" cap and the orbBadge / tileBadge styles of the thumb nav;
// status dots stay allowed everywhere.
const badgeHome = 'src/components/thumb-nav.tsx';

test('the "99+" count cap lives only in the thumb nav badge (DESIGN 2)', () => {
  assert.deepEqual(
    offenders(/99\+/, (path) => path !== badgeHome),
    [],
  );
});

test('count badge styles are used only by the thumb nav (DESIGN 2)', () => {
  assert.deepEqual(
    offenders(/\b(orbBadge|tileBadge)\b/, (path) => path !== badgeHome),
    [],
  );
});
