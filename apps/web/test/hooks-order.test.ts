// React needs every render of a component to call the same hooks in the same order. A hook placed
// after an early return (loading, signed out, not found) runs on some renders and not others, and
// React throws "Rendered more hooks than during the previous render": the page goes blank. The
// task page, the routine report and a 需要你 row did this. Server rendering draws a page only once,
// so the rendering tests cannot see it; this reads the source instead.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const roots = ['src/pages', 'src/components'];

/** Top-level hook calls that come after a top-level early return, per component. */
function hooksAfterEarlyReturn(source: string): string[] {
  const found: string[] = [];
  let component: string | undefined;
  let returned = false;
  let inIf = false;
  for (const line of source.split(/\r?\n/)) {
    const start = /^(?:export )?function ([A-Z]\w*)\(/.exec(line);
    if (start) {
      component = start[1];
      returned = false;
      inIf = false;
      continue;
    }
    if (!component) continue;
    if (line === '}') {
      component = undefined;
      continue;
    }
    // `  if (…) return …;` or a `  if (…) {` block whose body returns at the next indent.
    if (/^ {2}if \(.*\breturn\b/.test(line)) returned = true;
    if (/^ {2}if \(.*\{$/.test(line)) inIf = true;
    else if (/^ {2}\}/.test(line)) inIf = false;
    if (inIf && /^ {4}return\b/.test(line)) returned = true;
    if (
      returned &&
      /^ {2}(?:const|let) .*=\s*use[A-Z]\w*(?:<.*>)?\(|^ {2}use[A-Z]\w*(?:<.*>)?\(/.test(line)
    )
      found.push(`${component}: ${line.trim()}`);
  }
  return found;
}

test('no component calls a hook after an early return', () => {
  const problems: string[] = [];
  for (const root of roots) {
    for (const name of readdirSync(root)) {
      if (!name.endsWith('.tsx')) continue;
      const file = join(root, name);
      for (const hit of hooksAfterEarlyReturn(readFileSync(file, 'utf8')))
        problems.push(`${file} ${hit}`);
    }
  }
  assert.deepEqual(problems, []);
});

test('the check catches a hook after an early return', () => {
  const bad = [
    'export function Page() {',
    '  const a = useA();',
    '  if (!a) {',
    '    return null;',
    '  }',
    '  const b = useB();',
    '  return b;',
    '}',
  ].join('\n');
  assert.deepEqual(hooksAfterEarlyReturn(bad), ['Page: const b = useB();']);
});
