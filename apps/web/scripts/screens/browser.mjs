// A headless Chrome or Edge page driven over the DevTools protocol, for the screenshot tests.
// No browser package is installed: the runner uses whichever Chromium the machine already has
// (CHROME_PATH wins). GitHub's Ubuntu runners ship Google Chrome.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CANDIDATES = {
  win32: [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ],
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ],
  linux: [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ],
};

export function findBrowser() {
  const fromEnv = process.env.CHROME_PATH;
  if (fromEnv) {
    if (!existsSync(fromEnv)) throw new Error(`CHROME_PATH does not exist: ${fromEnv}`);
    return fromEnv;
  }
  const found = (CANDIDATES[process.platform] ?? []).find((p) => existsSync(p));
  if (!found) throw new Error('No Chrome or Edge found. Set CHROME_PATH to a Chromium browser.');
  return found;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Launch a browser with one page. Every call gets a fresh profile, removed on close. */
export async function launch() {
  const profile = mkdtempSync(join(tmpdir(), 'quokka-screens-'));
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--font-render-hinting=none',
    '--force-color-profile=srgb',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    'about:blank',
  ];
  // Ubuntu 24.04 runners restrict unprivileged user namespaces, which Chrome's sandbox needs.
  if (process.platform === 'linux' && process.env.CI) args.unshift('--no-sandbox');
  const child = spawn(findBrowser(), args, { stdio: 'ignore' });

  let target;
  for (let i = 0; i < 160 && !target; i++) {
    await wait(250);
    try {
      const port = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8')
        .split(/\r?\n/)[0]
        .trim();
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      target = list.find((t) => t.type === 'page');
    } catch {
      // Not up yet.
    }
  }
  if (!target) {
    child.kill();
    throw new Error('The browser did not start.');
  }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let id = 0;
  const pending = new Map();
  const listeners = new Map();
  const errors = [];
  ws.addEventListener('close', () => {
    for (const [, resolve] of pending) resolve({ error: { message: 'WebSocket closed' } });
    pending.clear();
  });
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    } else if (msg.method) {
      if (msg.method === 'Runtime.exceptionThrown') {
        errors.push(msg.params.exceptionDetails?.exception?.description ?? 'exception');
      }
      for (const fn of listeners.get(msg.method) ?? []) fn(msg.params);
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const n = ++id;
      pending.set(n, (msg) =>
        msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result),
      );
      ws.send(JSON.stringify({ id: n, method, params }));
    });
  const once = (method) =>
    new Promise((resolve) => {
      const fn = (params) => {
        listeners.get(method).delete(fn);
        resolve(params);
      };
      if (!listeners.has(method)) listeners.set(method, new Set());
      listeners.get(method).add(fn);
    });

  await send('Page.enable');
  await send('Runtime.enable');

  /** Evaluate an async function body in the page and return its JSON result. */
  const run = async (body) => {
    const result = await send('Runtime.evaluate', {
      expression: `(async () => { ${body} })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? 'Evaluation failed');
    }
    return result.result?.value;
  };

  const navigate = async (url) => {
    const loaded = once('Page.loadEventFired');
    await send('Page.navigate', { url });
    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(resolve, 15000);
      timer.unref();
    });
    await Promise.race([loaded, deadline]).finally(() => clearTimeout(timer));
  };

  const screenshot = async () => (await send('Page.captureScreenshot', { format: 'png' })).data;

  const close = async () => {
    try {
      await Promise.race([send('Browser.close'), wait(1500)]);
    } catch {
      // Browser often closes the CDP socket before replying to Browser.close.
    }
    if (child.exitCode === null) child.kill();
    ws.close();
    await wait(300);
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Ignore transient temp-dir locks after browser shutdown.
    }
  };

  return { send, run, navigate, screenshot, close, errors };
}
