// Screenshot tests for the key screens (DESIGN §18): Today, Tasks, a task, Chat and Settings, at
// desktop 1280 and phone 390, light and dark, from the seed-preview demo data.
//
//   pnpm test:screens            compare with the baselines (Linux only; elsewhere it only renders)
//   pnpm test:screens --update   write the current renders as the new baselines
//
// The baselines are rendered on GitHub's Ubuntu runner with Noto CJK, because text renders
// differently on every OS. To update them, take the `screens` artifact of a CI run (its
// `actual/` folder) and commit those files into test/screens/baseline/, or run `--update` on Linux.
//
// Everything that changes between runs is pinned: the daemon seeds and runs at a fixed time, the
// page's clock is frozen at that time, the time zone and locale are fixed, motion is reduced and
// CSS animations and transitions are switched off.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch } from './browser.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '../..');
const repoRoot = resolve(webRoot, '../..');
const baselineDir = join(webRoot, 'test/screens/baseline');
const outDir = join(webRoot, 'test/screens/out');

const NOW = '2026-12-02T12:00:05+08:00';
const NOW_MS = Date.parse(NOW);
const TIME_ZONE = 'Asia/Shanghai';
/** Share of pixels allowed to differ before a screen fails. */
const MAX_DIFF_RATIO = 0.002;
/** Per-channel difference (0–255) below which a pixel counts as unchanged (anti-aliasing). */
const CHANNEL_TOLERANCE = 40;

const SIZES = [
  { id: 'desktop', width: 1280, height: 900 },
  { id: 'phone', width: 390, height: 844 },
];
const THEMES = ['light', 'dark'];
/** path may be a function that finds the path from inside the signed-in page. */
const SCREENS = [
  { id: 'today', path: '/today' },
  { id: 'tasks', path: '/tasks' },
  {
    id: 'task',
    // The research task: progress, findings and sources. Its id is random, so look it up.
    path: `const tasks = await (await fetch('/api/tasks')).json();
      const task = tasks.find((t) => t.title === '调研三种本地向量数据库');
      if (!task) throw new Error('research task missing from the seed');
      return '/tasks/' + encodeURIComponent(task.id);`,
  },
  { id: 'chat', path: '/chat' },
  { id: 'settings', path: '/settings' },
];

const args = new Set(process.argv.slice(2));
const update = args.has('--update');
const onComparingOs = process.platform === 'linux' || process.env.SCREENS_ANY_OS === '1';
// Before the first baselines are committed there is nothing to compare with: render, say so, pass.
const bootstrap = !update && onComparingOs && !existsSync(baselineDir);
const compare = !update && onComparingOs && !bootstrap;

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

/** Spawn a long-running child and resolve once `ready` matches its output. */
function start(name, cwd, argv, env, ready) {
  const child = spawn(process.execPath, argv, { cwd, env: { ...process.env, ...env } });
  let log = '';
  const matched = new Promise((done, fail) => {
    const onData = (chunk) => {
      log += chunk.toString();
      const m = log.match(ready);
      if (m) done(m);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', (code) =>
      fail(new Error(`${name} exited (${code}) before it was ready:\n${log}`)),
    );
  });
  let timer;
  const timeout = new Promise((_, fail) => {
    timer = setTimeout(() => {
      fail(new Error(`${name} was not ready after 90s:\n${log}`));
    }, 90000);
    timer.unref();
  });
  const readyPromise = Promise.race([matched, timeout]).finally(() => clearTimeout(timer));
  return { child, ready: readyPromise };
}

function stop(child) {
  if (child.exitCode === null) child.kill();
}

const FREEZE_CLOCK = `(() => {
  const T = ${NOW_MS};
  const RealDate = Date;
  class FrozenDate extends RealDate {
    constructor(...a) { if (a.length === 0) super(T); else super(...a); }
    static now() { return T; }
  }
  window.Date = FrozenDate;
})();`;

const STILL_CSS = `*, *::before, *::after {
  animation: none !important;
  transition: none !important;
  caret-color: transparent !important;
}`;

const WAIT_SETTLED_JS = `
  const style = document.createElement('style');
  style.textContent = ${JSON.stringify(STILL_CSS)};
  document.head.append(style);
  await document.fonts.ready;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await sleep(150);
  const deadline = performance.now() + 1350;
  let prevHtml = '';
  let stable = 0;
  while (performance.now() < deadline) {
    const html = document.body ? document.body.innerHTML : '';
    const hasContent = html.length > 0 && !document.body.innerText.includes('连接中');
    if (hasContent && html === prevHtml) {
      stable++;
      if (stable >= 2) break;
    } else {
      stable = 0;
      prevHtml = html;
    }
    await sleep(120);
  }
  await document.fonts.ready;
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
`;

/** Compare two PNGs (base64) on a canvas in the page; returns the ratio and (only on failure) a diff image. */
async function diffImages(page, expected, actual) {
  return page.run(`
    const load = async (b64) => {
      const img = new Image();
      img.src = 'data:image/png;base64,' + b64;
      await img.decode();
      return img;
    };
    const [a, b] = await Promise.all([load(${JSON.stringify(expected)}), load(${JSON.stringify(actual)})]);
    if (a.width !== b.width || a.height !== b.height) {
      return { ratio: 1, size: [a.width, a.height, b.width, b.height] };
    }
    const w = a.width, h = a.height;
    const pixels = (img) => {
      const c = new OffscreenCanvas(w, h);
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return ctx.getImageData(0, 0, w, h).data;
    };
    const pa = pixels(a), pb = pixels(b);
    let changed = 0;
    for (let i = 0; i < pa.length; i += 4) {
      const d = Math.max(Math.abs(pa[i] - pb[i]), Math.abs(pa[i + 1] - pb[i + 1]), Math.abs(pa[i + 2] - pb[i + 2]));
      if (d > ${CHANNEL_TOLERANCE}) changed++;
    }
    const ratio = changed / (w * h);
    if (ratio <= ${MAX_DIFF_RATIO}) {
      return { ratio, changed };
    }
    const out = new OffscreenCanvas(w, h);
    const octx = out.getContext('2d');
    const diff = octx.createImageData(w, h);
    for (let i = 0; i < pa.length; i += 4) {
      const d = Math.max(Math.abs(pa[i] - pb[i]), Math.abs(pa[i + 1] - pb[i + 1]), Math.abs(pa[i + 2] - pb[i + 2]));
      if (d > ${CHANNEL_TOLERANCE}) {
        diff.data.set([230, 30, 30, 255], i);
      } else {
        const g = 255 - (255 - (pa[i] + pa[i + 1] + pa[i + 2]) / 3) * 0.25;
        diff.data.set([g, g, g, 255], i);
      }
    }
    octx.putImageData(diff, 0, 0);
    const blob = await out.convertToBlob({ type: 'image/png' });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { ratio, changed, diff: btoa(bin) };
  `);
}

async function main() {
  // Empty the output folders rather than deleting them: on Windows a folder that is open in a
  // shell or file viewer cannot be removed.
  for (const sub of ['actual', 'diff']) {
    rmSync(join(outDir, sub), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    mkdirSync(join(outDir, sub), { recursive: true });
  }
  if (update) mkdirSync(baselineDir, { recursive: true });

  const daemonPort = await freePort();
  const webPort = await freePort();
  const state = mkdtempSync(join(tmpdir(), 'quokka-screens-state-'));
  const children = [];
  const cleanup = () => {
    for (const child of children) stop(child);
  };
  process.once('SIGINT', () => {
    cleanup();
    process.exit(130);
  });

  const pages = [];
  try {
    // Boot daemon, Vite dev server, and one headless browser per viewport size concurrently.
    const daemon = start(
      'preview daemon',
      repoRoot,
      [
        'apps/daemon/scripts/seed-preview.ts',
        '--serve',
        '--state',
        state,
        '--reset',
        '--port',
        String(daemonPort),
        '--now',
        NOW,
      ],
      { TZ: TIME_ZONE },
      /Sign-in URL: (\S+)/,
    );
    children.push(daemon.child);

    const vite = start(
      'vite',
      webRoot,
      [
        join(webRoot, 'node_modules/vite/bin/vite.js'),
        '--port',
        String(webPort),
        '--strictPort',
        '--host',
        '127.0.0.1',
      ],
      { QUOKKA_DEV_DAEMON: `http://127.0.0.1:${daemonPort}` },
      /ready in/i,
    );
    children.push(vite.child);

    const [daemonMatch, , ...launchedPages] = await Promise.all([
      daemon.ready,
      vite.ready,
      ...SIZES.map(() => launch()),
    ]);
    pages.push(...launchedPages);
    const signIn = new URL(daemonMatch[1]);
    const base = `http://127.0.0.1:${webPort}`;

    // Configure and sign in every browser page in parallel.
    await Promise.all(
      SIZES.map(async (size, index) => {
        const page = pages[index];
        await page.send('Page.addScriptToEvaluateOnNewDocument', { source: FREEZE_CLOCK });
        await page.send('Emulation.setTimezoneOverride', { timezoneId: TIME_ZONE });
        await page.send('Emulation.setLocaleOverride', { locale: 'zh-CN' });
        await page.send('Emulation.setDeviceMetricsOverride', {
          width: size.width,
          height: size.height,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await page.navigate(base + signIn.pathname + signIn.search);
        await page.run(WAIT_SETTLED_JS);
      }),
    );

    // Resolve dynamic screen paths once instead of per viewport/theme.
    const resolvedScreens = [];
    for (const screen of SCREENS) {
      const path = screen.path.startsWith('/') ? screen.path : await pages[0].run(screen.path);
      resolvedScreens.push({ id: screen.id, path });
    }

    const failures = [];
    let written = 0;

    await Promise.all(
      SIZES.map(async (size, index) => {
        const page = pages[index];
        for (const screen of resolvedScreens) {
          for (const theme of THEMES) {
            const name = `${screen.id}-${size.id}-${theme}`;
            await page.send('Emulation.setEmulatedMedia', {
              features: [
                { name: 'prefers-color-scheme', value: theme },
                { name: 'prefers-reduced-motion', value: 'reduce' },
              ],
            });
            await page.navigate(base + screen.path);
            await page.run(WAIT_SETTLED_JS);
            const actual = await page.screenshot();
            writeFileSync(join(outDir, 'actual', `${name}.png`), Buffer.from(actual, 'base64'));
            written++;

            const baselineFile = join(baselineDir, `${name}.png`);
            if (update) {
              writeFileSync(baselineFile, Buffer.from(actual, 'base64'));
              continue;
            }
            if (!compare) continue;
            if (!existsSync(baselineFile)) {
              failures.push(`${name}: no baseline`);
              continue;
            }
            const expected = readFileSync(baselineFile).toString('base64');
            const result = await diffImages(page, expected, actual);
            if (result.ratio > MAX_DIFF_RATIO) {
              if (result.diff) {
                writeFileSync(
                  join(outDir, 'diff', `${name}.png`),
                  Buffer.from(result.diff, 'base64'),
                );
              }
              failures.push(
                result.size
                  ? `${name}: size ${result.size[0]}x${result.size[1]} → ${result.size[2]}x${result.size[3]}`
                  : `${name}: ${(result.ratio * 100).toFixed(2)}% of pixels differ (${result.changed})`,
              );
            }
          }
        }
      }),
    );

    const allErrors = pages.flatMap((p) => p.errors);
    if (allErrors.length > 0) {
      console.log(`Page errors:\n  ${[...new Set(allErrors)].join('\n  ')}`);
    }
    if (update) {
      console.log(`Wrote ${written} baselines to ${baselineDir}`);
    } else if (bootstrap) {
      console.log(
        `No baselines yet: rendered ${written} screens to ${join(outDir, 'actual')}. ` +
          'Commit them into test/screens/baseline/ to start comparing.',
      );
    } else if (!compare) {
      console.log(
        `Rendered ${written} screens to ${join(outDir, 'actual')}. ` +
          'The baselines are Linux renders, so comparison runs only on Linux (set SCREENS_ANY_OS=1 to force it).',
      );
    } else if (failures.length > 0) {
      console.error(
        `${failures.length} of ${written} screens differ from the baselines:\n  ${failures.join('\n  ')}\n` +
          `Renders are in ${join(outDir, 'actual')} and the differences in ${join(outDir, 'diff')}. ` +
          'If the change is intended, commit the renders as the new baselines (see the header of this script).',
      );
      process.exitCode = 1;
    } else {
      console.log(`All ${written} screens match the baselines.`);
    }
  } finally {
    await Promise.all(pages.map((p) => p.close()));
    cleanup();
    await wait(500);
    rmSync(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
