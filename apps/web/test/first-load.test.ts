// What keeps the first load small: icons ship only the weights the app shows, and pages the first
// screen does not need load on their own.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EXTRA_WEIGHTS, trimWeights } from '../phosphor-weights.ts';
import { loadWebModule } from './ssr-loader.ts';

const web = fileURLToPath(new URL('..', import.meta.url));
const def = (icon: string) =>
  readFileSync(join(web, `node_modules/@phosphor-icons/react/dist/defs/${icon}.es.js`), 'utf8');
/** The icon module's default export, run with a stand-in for React. */
function run(code: string): { get(weight: string): unknown } {
  const react = /^import \* as (\w+) from "react";$/m.exec(code)![1]!;
  const body = code
    .replace(/^import .*$/m, '')
    .replace(/export \{\s*(\w+) as default\s*\};?/, 'return $1;');
  const element = (...parts: unknown[]) => parts;
  return new Function(react, body)({ createElement: element });
}

test('a trimmed icon keeps its weights as they were, and falls back to regular', () => {
  for (const icon of ['X', ...Object.keys(EXTRA_WEIGHTS)]) {
    const code = def(icon);
    const trimmed = trimWeights(code, icon);
    assert.ok(trimmed, icon);
    assert.ok(trimmed.length < code.length * 0.7, icon);
    const [whole, small] = [run(code), run(trimmed)];
    for (const weight of ['regular', ...(EXTRA_WEIGHTS[icon] ?? [])]) {
      assert.ok(whole.get(weight));
      assert.deepEqual(small.get(weight), whole.get(weight), `${icon} ${weight}`);
    }
    assert.deepEqual(small.get('thin'), whole.get('regular'), icon);
  }
  assert.equal(trimWeights('export default 1;', 'X'), undefined);
});

test('every icon weight the source asks for is kept in the build', () => {
  const files = readdirSync(join(web, 'src'), { recursive: true, encoding: 'utf8' }).filter((f) =>
    f.endsWith('.tsx'),
  );
  for (const file of files) {
    const source = readFileSync(join(web, 'src', file), 'utf8');
    for (const [, icon, weight] of source.matchAll(/<(\w+)[^<>]*?\bweight="(\w+)"/g))
      assert.ok(
        weight === 'regular' || EXTRA_WEIGHTS[icon!]?.includes(weight!),
        `${file}: add ${icon} ${weight} to EXTRA_WEIGHTS`,
      );
  }
  const settings = readFileSync(join(web, 'src/pages/settings.tsx'), 'utf8');
  const meta = settings.slice(settings.indexOf('const SECTION_META'));
  const icons = [...meta.slice(0, meta.indexOf('\n};')).matchAll(/icon: ([A-Z]\w+) \},$/gm)];
  assert.ok(icons.length > 3);
  for (const [, icon] of icons)
    assert.ok(EXTRA_WEIGHTS[icon!]?.includes('duotone'), `add ${icon} duotone to EXTRA_WEIGHTS`);
});

test('the shell loads Settings, tasks, routines, and reports on their own', () => {
  const app = readFileSync(join(web, 'src/app.tsx'), 'utf8');
  for (const page of ['settings', 'task', 'routines', 'report'])
    assert.doesNotMatch(app, new RegExp(`^import .*pages/${page}\\.tsx`, 'm'));
  const settings = readFileSync(join(web, 'src/pages/settings.tsx'), 'utf8');
  assert.doesNotMatch(settings, /^import .*\.\/routines\.tsx/m);
});

test('a page shows a skeleton until its code arrives, then itself, and a failed load can be retried', async () => {
  const { lazyPage } =
    await loadWebModule<typeof import('../src/lib/lazy-page.tsx')>('/src/lib/lazy-page.tsx');
  let calls = 0;
  const Page = lazyPage<{ name: string }>(async () => {
    calls++;
    if (calls === 1) throw new Error('offline');
    return ({ name }) => createElement('p', null, name);
  });
  const html = () => renderToStaticMarkup(createElement(Page, { name: 'Settings page' }));
  const settle = () => new Promise((resolve) => setTimeout(resolve));
  Page.preload();
  await settle();
  assert.match(html(), /aria-busy="true"/);
  Page.preload();
  Page.preload();
  await settle();
  assert.equal(calls, 2);
  assert.equal(html(), '<p>Settings page</p>');
});
