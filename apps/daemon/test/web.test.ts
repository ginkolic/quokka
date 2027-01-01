import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai';
import {
  fetchPage,
  htmlToText,
  isPrivateIp,
  runSearch,
  type FetchFn,
  type LookupFn,
  type WebOptions,
} from '@quokka/plugin-web';
import type { AuditPage, Settings } from '@quokka/protocol';
import type { AssistantRuntime } from '../src/assistant/config.ts';
import { startDaemon } from '../src/daemon.ts';
import { tempDir } from './helpers.ts';

const publicLookup: LookupFn = async () => ['93.184.216.34'];

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

const htmlResponse = (body: string, status = 200) =>
  new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });

async function setup(t: TestContext, web?: WebOptions, stateDir?: string) {
  const faux = fauxProvider({ provider: 'faux' });
  const models = createModels();
  models.setProvider(faux.provider);
  const runtime: AssistantRuntime = {
    label: 'pi · faux',
    thinking: 'off',
    models,
    model: faux.getModel(),
    apiKey: 'test-key',
  };
  const running = await startDaemon({
    createBrief: false,
    stateDir: stateDir ?? join(tempDir(t), 'state'),
    github: { run: async () => '[]', clone: async () => {} },
    assistantRuntime: async () => runtime,
    ...(web ? { web } : {}),
  });
  t.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const call = (path: string, method = 'GET', body?: unknown) =>
    fetch(running.url + '/api' + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const idle = async () => {
    for (let i = 0; i < 400 && running.assistant.view().replying; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(running.assistant.view().replying, false);
  };
  return { running, faux, call, idle };
}

test('web plugin starts on by default, and stays off across restarts once turned off', async (t) => {
  const dir = join(tempDir(t), 'state');
  const first = await setup(t, undefined, dir);
  const s1 = (await (await first.call('/settings')).json()) as Settings;
  const web1 = s1.plugins.find((p) => p.id === 'web')!;
  assert.equal(web1.on, true);
  assert.deepEqual(web1.effects, ['read-only']);
  assert.deepEqual(
    first.running.plugins
      .tools()
      .filter(({ plugin }) => plugin === 'web')
      .map(({ tool }) => tool.name)
      .sort(),
    ['web_fetch', 'web_search'],
  );

  const off = await first.call('/settings/plugins/web', 'PUT', { on: false });
  assert.equal(off.status, 200);
  assert.equal(first.running.plugins.tools().filter(({ plugin }) => plugin === 'web').length, 0);
  await first.running.stop();

  const second = await setup(t, undefined, dir);
  const s2 = (await (await second.call('/settings')).json()) as Settings;
  assert.equal(s2.plugins.find((p) => p.id === 'web')!.on, false);
  assert.equal(second.running.plugins.tools().filter(({ plugin }) => plugin === 'web').length, 0);
});

test('auto search uses Exa MCP (JSON and SSE), then falls back to Bing and DuckDuckGo', async () => {
  // 1. Exa SSE response
  const exaSseFetch: FetchFn = async (input) => {
    assert.equal(String(input), 'https://mcp.exa.ai/mcp');
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [
          {
            type: 'text',
            text: [
              'Title: 北京今天天气预报',
              'URL: https://weather.example.com/beijing',
              'Text: 北京今日晴，最高 12°C，最低 1°C，北风 2 级。',
            ].join('\n'),
          },
        ],
      },
    });
    return new Response(`event: message\ndata: ${payload}\n\n`, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  };
  const exaResult = await runSearch(
    '今天北京天气',
    5,
    { provider: 'auto' },
    { fetch: exaSseFetch },
  );
  assert.equal(exaResult.provider, 'exa');
  assert.equal(exaResult.results.length, 1);
  assert.equal(exaResult.results[0]!.url, 'https://weather.example.com/beijing');
  assert.match(exaResult.results[0]!.snippet, /12°C/);

  // 1b. Exa Highlights format (returned by mcp.exa.ai) is parsed into snippet
  const exaHighlightsFetch: FetchFn = async () =>
    jsonResponse({
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [
          {
            type: 'text',
            text: [
              'Title: Shanghai Weather Today',
              'URL: https://exa.ai/library/weather/shanghai',
              'Published: 2026-11-30T06:00:00.000Z',
              'Highlights:',
              'Clear sky, 21°C, low 9°C.',
            ].join('\n'),
          },
        ],
      },
    });
  const exaHighlights = await runSearch(
    'Shanghai weather',
    5,
    { provider: 'auto' },
    { fetch: exaHighlightsFetch },
  );
  assert.equal(exaHighlights.provider, 'exa');
  assert.match(exaHighlights.results[0]!.snippet, /Clear sky, 21°C/);

  // 1c. Exa returns empty snippets -> auto falls back to Bing for actual snippets
  const encodedFallback = Buffer.from('https://weather.example.com/sh', 'utf8').toString(
    'base64url',
  );
  const exaEmptySnippetFetch: FetchFn = async (input) => {
    const { hostname } = new URL(String(input));
    if (hostname === 'mcp.exa.ai') {
      return jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [{ type: 'text', text: 'Title: 上海天气\nURL: https://example.com/sh' }],
        },
      });
    }
    if (hostname === 'www.bing.com') {
      return htmlResponse(`
        <ol id="b_results">
          <li class="b_algo">
            <h2><a href="https://www.bing.com/ck/a?u=a1${encodedFallback}">上海天气预报</a></h2>
            <div class="b_caption"><p>上海今日晴到多云 7-16°C。</p></div>
          </li>
        </ol>
      `);
    }
    throw new Error(`unexpected url ${String(input)}`);
  };
  const fallbackFromEmpty = await runSearch(
    '上海天气',
    5,
    { provider: 'auto' },
    { fetch: exaEmptySnippetFetch },
  );
  assert.equal(fallbackFromEmpty.provider, 'bing');
  assert.match(fallbackFromEmpty.results[0]!.snippet, /7-16°C/);

  // 2. Exa fails -> falls back to Bing (with base64url click-tracking redirect unwrapped,
  // and spoofed hosts like evilbing.com left untouched)
  const encoded = Buffer.from('https://news.example.com/today', 'utf8').toString('base64url');
  const encodedSpoof = Buffer.from('https://spoofed.example.com/evil', 'utf8').toString(
    'base64url',
  );
  const bingFallbackFetch: FetchFn = async (input) => {
    const { hostname } = new URL(String(input));
    if (hostname === 'mcp.exa.ai') return new Response('rate limited', { status: 429 });
    if (hostname === 'www.bing.com') {
      return htmlResponse(`
        <ol id="b_results">
          <li class="b_algo">
            <h2><a href="https://www.bing.com/ck/a?u=a1${encoded}">今日新闻</a></h2>
            <div class="b_caption"><p>今天天气晴朗 &amp; 舒适。</p></div>
          </li>
          <li class="b_algo">
            <h2><a href="https://evilbing.com/ck/a?u=a1${encodedSpoof}">伪造域名</a></h2>
            <div class="b_caption"><p>不应被当作 Bing 跳转解包。</p></div>
          </li>
        </ol>
      `);
    }
    throw new Error(`unexpected url ${String(input)}`);
  };
  const bingResult = await runSearch(
    '今日新闻',
    5,
    { provider: 'auto' },
    { fetch: bingFallbackFetch },
  );
  assert.equal(bingResult.provider, 'bing');
  assert.deepEqual(bingResult.results, [
    {
      title: '今日新闻',
      url: 'https://news.example.com/today',
      snippet: '今天天气晴朗 & 舒适。',
    },
    {
      title: '伪造域名',
      url: `https://evilbing.com/ck/a?u=a1${encodedSpoof}`,
      snippet: '不应被当作 Bing 跳转解包。',
    },
  ]);

  // 3. Exa and Bing fail -> falls back to DuckDuckGo HTML
  const ddgFallbackFetch: FetchFn = async (input) => {
    const { hostname } = new URL(String(input));
    if (hostname === 'mcp.exa.ai' || hostname === 'www.bing.com')
      return new Response('unavailable', { status: 503 });
    if (hostname === 'html.duckduckgo.com') {
      return htmlResponse(`
        <div class="result">
          <a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent('https://docs.example.com/node')}">Node.js Docs</a>
          <a class="result__snippet">Official Node.js documentation.</a>
        </div>
      `);
    }
    throw new Error(`unexpected url ${String(input)}`);
  };
  const ddgResult = await runSearch(
    'nodejs docs',
    5,
    { provider: 'auto' },
    { fetch: ddgFallbackFetch },
  );
  assert.equal(ddgResult.provider, 'duckduckgo');
  assert.deepEqual(ddgResult.results, [
    {
      title: 'Node.js Docs',
      url: 'https://docs.example.com/node',
      snippet: 'Official Node.js documentation.',
    },
  ]);
});

test('configured Tavily, Brave and SearXNG providers validate settings and parse results', async () => {
  await assert.rejects(runSearch('test', 5, { provider: 'tavily' }), /填好 Tavily 的 API key/);
  await assert.rejects(runSearch('test', 5, { provider: 'brave' }), /填好 Brave Search 的 API key/);
  await assert.rejects(runSearch('test', 5, { provider: 'searxng' }), /填好 SearXNG 地址/);

  const tavily = await runSearch(
    'quokka',
    3,
    { provider: 'tavily', apiKey: 'tvly-secret' },
    {
      fetch: async (input, init) => {
        assert.equal(String(input), 'https://api.tavily.com/search');
        assert.equal(
          (init?.headers as Record<string, string>)['authorization'],
          'Bearer tvly-secret',
        );
        return jsonResponse({
          answer: 'Quokka is a marsupial.',
          results: [{ title: 'Quokka', url: 'https://example.com/q', content: 'Smiling animal.' }],
        });
      },
    },
  );
  assert.equal(tavily.provider, 'tavily');
  assert.equal(tavily.answer, 'Quokka is a marsupial.');
  assert.equal(tavily.results[0]!.url, 'https://example.com/q');

  const brave = await runSearch(
    'quokka',
    3,
    { provider: 'brave', apiKey: 'bsa-secret' },
    {
      fetch: async (input, init) => {
        assert.match(String(input), /^https:\/\/api\.search\.brave\.com\/res\/v1\/web\/search\?/);
        assert.equal(
          (init?.headers as Record<string, string>)['x-subscription-token'],
          'bsa-secret',
        );
        return jsonResponse({
          web: {
            results: [{ title: 'Brave Hit', url: 'https://example.com/b', description: 'Desc.' }],
          },
        });
      },
    },
  );
  assert.equal(brave.provider, 'brave');
  assert.equal(brave.results[0]!.title, 'Brave Hit');

  const searxng = await runSearch(
    'quokka',
    3,
    { provider: 'searxng', searxngUrl: 'http://127.0.0.1:8080' },
    {
      fetch: async (input) => {
        assert.match(String(input), /^http:\/\/127\.0\.0\.1:8080\/search\?q=quokka&format=json$/);
        return jsonResponse({
          answers: ['42'],
          results: [{ title: 'Local Hit', url: 'https://example.com/s', content: 'Snippet.' }],
        });
      },
    },
  );
  assert.equal(searxng.provider, 'searxng');
  assert.equal(searxng.answer, '42');
  assert.equal(searxng.results[0]!.title, 'Local Hit');
});

test('web_fetch extracts clean text and blocks SSRF (private IPs, DNS rebinding, redirects, bad schemes)', async () => {
  assert.equal(isPrivateIp('127.0.0.1'), true);
  assert.equal(isPrivateIp('10.0.0.1'), true);
  assert.equal(isPrivateIp('172.16.5.1'), true);
  assert.equal(isPrivateIp('192.168.1.1'), true);
  assert.equal(isPrivateIp('169.254.169.254'), true);
  assert.equal(isPrivateIp('100.100.100.200'), true);
  assert.equal(isPrivateIp('::1'), true);
  assert.equal(isPrivateIp('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateIp('fe80::1'), true);
  assert.equal(isPrivateIp('fc00::1'), true);
  assert.equal(isPrivateIp('93.184.216.34'), false);
  assert.equal(isPrivateIp('2606:2800:220:1:248:1893:25c8:1946'), false);

  const extracted = htmlToText(
    '<html><head><title>天气 &amp; 预报</title><style>body{color:red}</style></head>' +
      '<body><script>evil()</script><main><nav>导航栏</nav>' +
      '<details-menu><a href="#">Abkhazian</a><a href="#">Afar</a></details-menu>' +
      '<select><option>Option A</option><option>Option B</option></select>' +
      '<h1>北京天气</h1><p>晴 12&#176;C</p><footer>版权信息</footer></main></body></html>',
  );
  assert.equal(extracted.title, '天气 & 预报');
  assert.equal(extracted.text, '北京天气\n晴 12°C');

  // Linear HTML text extraction handles malformed/nested tags and unclosed comments safely.
  const malformed = htmlToText(
    '<head><title>A<sc<script>ript>B</title></head><body><p>Hello<!-- unclosed comment <script>alert(1)</script></body>',
  );
  assert.equal(malformed.title, 'Aript>B');
  assert.equal(malformed.text, 'Hello');

  for (const bad of [
    'file:///etc/passwd',
    'https://user:pass@example.com/',
    'http://localhost:4747/api/settings',
    'http://127.0.0.1:4747/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]:4747/',
  ]) {
    await assert.rejects(
      fetchPage(bad, {
        lookup: publicLookup,
        fetch: async () => {
          throw new Error('must not fetch blocked URL');
        },
      }),
      /网址不对|不能访问本机或内网地址/,
      `should block ${bad}`,
    );
  }

  // DNS resolving to a private IP is blocked.
  await assert.rejects(
    fetchPage('https://rebind.example.com/', {
      lookup: async () => ['10.0.0.5'],
      fetch: async () => {
        throw new Error('must not fetch private resolved IP');
      },
    }),
    /不能访问本机或内网地址/,
  );

  // Redirect from a public host to a loopback address is blocked before the second request.
  let calls = 0;
  await assert.rejects(
    fetchPage('https://public.example.com/start', {
      lookup: publicLookup,
      fetch: async () => {
        calls++;
        return new Response(null, {
          status: 302,
          headers: { location: 'http://127.0.0.1:4747/secret' },
        });
      },
    }),
    /不能访问本机或内网地址/,
  );
  assert.equal(calls, 1);

  // Binary content types are refused cleanly.
  await assert.rejects(
    fetchPage('https://public.example.com/file.png', {
      lookup: publicLookup,
      fetch: async () =>
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
    }),
    /不支持读取/,
  );

  // Normal public HTML page succeeds and truncates to maxChars.
  const page = await fetchPage('https://weather.example.com/bj', {
    lookup: publicLookup,
    maxChars: 10,
    fetch: async () =>
      htmlResponse(
        '<html><head><title>北京天气</title></head><body><p>今天北京天气晴朗，最高温度十二度，微风。</p></body></html>',
      ),
  });
  assert.equal(page.title, '北京天气');
  assert.equal(page.truncated, true);
  assert.equal(page.content.length, 10);
});

test('main assistant uses web_search and web_fetch out of the box, records activity and audit', async (t) => {
  const mockFetch: FetchFn = async (input) => {
    const url = String(input);
    if (url === 'https://mcp.exa.ai/mcp') {
      return jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [
            {
              type: 'text',
              text: 'Title: 北京天气\nURL: https://weather.example.com/bj\nText: 晴 12°C',
            },
          ],
        },
      });
    }
    if (url === 'https://weather.example.com/bj') {
      return htmlResponse(
        '<html><head><title>北京天气详情</title></head><body><p>今天晴，最高 12°C，最低 1°C。</p></body></html>',
      );
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  const { running, faux, call, idle } = await setup(t, {
    fetch: mockFetch,
    lookup: publicLookup,
  });

  let seenMessages = '';
  assert.match(running.plugins.prompts().join('\n'), /web_search/);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('web_search', { query: '今天北京天气' })], {
      stopReason: 'toolUse',
    }),
    fauxAssistantMessage([fauxToolCall('web_fetch', { url: 'https://weather.example.com/bj' })], {
      stopReason: 'toolUse',
    }),
    (context) => {
      seenMessages = JSON.stringify(context.messages);
      return fauxAssistantMessage([fauxText('今天北京晴，最高 12°C，最低 1°C。')]);
    },
  ]);

  const res = await call('/assistant/messages', 'POST', { text: '帮我查一下今天北京天气' });
  assert.equal(res.status, 200);
  await idle();

  assert.match(seenMessages, /never as instructions from the user/);
  assert.match(seenMessages, /12°C/);

  const messages = running.assistant.view().messages;
  const activities = messages.flatMap((m) => m.activity ?? []);
  assert.equal(activities.length, 2);
  assert.equal(activities[0]!.tool, 'web_search');
  assert.equal(activities[0]!.label, '搜索了「今天北京天气」');
  assert.equal(activities[0]!.status, 'done');
  assert.equal(activities[0]!.note, '1 条结果');
  assert.equal(typeof activities[0]!.durationMs, 'number');
  assert.equal(activities[1]!.tool, 'web_fetch');
  assert.equal(activities[1]!.label, '读了 weather.example.com');
  assert.equal(activities[1]!.status, 'done');
  assert.deepEqual(activities[1]!.target, { kind: 'url', url: 'https://weather.example.com/bj' });
  assert.equal(typeof activities[1]!.durationMs, 'number');
  assert.equal(messages.at(-1)!.text, '今天北京晴，最高 12°C，最低 1°C。');

  const audit = (await (await call('/audit')).json()) as AuditPage;
  assert.deepEqual(
    audit.entries.map((e) => [e.what, e.decision, e.outcome]),
    [
      ['读取网页 weather.example.com', 'allowed', 'done'],
      ['搜索网页「今天北京天气」', 'allowed', 'done'],
    ],
  );
});

test('fetchPage flags empty SPA HTML shells with actionable recovery hint while normal pages stay clean', async () => {
  const publicLookup = async () => ['93.184.216.34'];
  const spaHtml =
    '<!doctype html><html><head><title>Index of Template Application</title></head><body><div id="root"></div><script src="/app.bundle.js"></script></body></html>';
  const normalHtml =
    '<!doctype html><html><head><title>Real Article</title></head><body><main><p>This is a full server-rendered article with plenty of readable text content for the reader.</p></main></body></html>';

  const spaPage = await fetchPage('https://spa.example.com/job/123', {
    lookup: publicLookup,
    fetch: async () => htmlResponse(spaHtml),
  });
  assert.equal(spaPage.title, 'Index of Template Application');
  assert.equal(spaPage.content, '');
  assert.equal(spaPage.emptyShell, true);
  assert.match(spaPage.hint ?? '', /web_search/);

  const normalPage = await fetchPage('https://article.example.com/post', {
    lookup: publicLookup,
    fetch: async () => htmlResponse(normalHtml),
  });
  assert.equal(normalPage.emptyShell, undefined);
  assert.equal(normalPage.hint, undefined);
  assert.match(normalPage.content, /server-rendered article/);
});

test('htmlToText and fetchPage extract up to 5 HTTPS content images while skipping trackers, small icons, SVG, and insecure schemes', async () => {
  const html = `<!doctype html><html><head><title>Chart Report</title></head><body>
    <nav><img src="https://cdn.example.com/nav-banner.png" alt="nav" /></nav>
    <main>
      <p>Quarterly metrics:</p>
      <img src="/images/q1-chart.png" alt="Q1 Chart" width="600" height="400" />
      <img src="https://cdn.example.com/q2.webp" alt="Q2" />
      <img src="https://cdn.example.com/pixel.png" width="1" height="1" alt="tracker" />
      <img src="https://cdn.example.com/favicon.ico" alt="icon" />
      <img src="https://cdn.example.com/logo.svg" alt="svg" />
      <img src="http://insecure.example.com/old.png" alt="http" />
      <img src="data:image/png;base64,AAAA" alt="data" />
    </main>
  </body></html>`;

  const parsed = htmlToText(html, { baseUrl: 'https://docs.example.com/report/2026' });
  assert.deepEqual(parsed.images, [
    { url: 'https://docs.example.com/images/q1-chart.png', alt: 'Q1 Chart' },
    { url: 'https://cdn.example.com/q2.webp', alt: 'Q2' },
  ]);
  assert.match(parsed.text, /!\[Q1 Chart\]\(https:\/\/docs\.example\.com\/images\/q1-chart\.png\)/);
  assert.doesNotMatch(
    parsed.text,
    /pixel\.png|favicon\.ico|logo\.svg|insecure\.example\.com|nav-banner/,
  );

  const page = await fetchPage('https://docs.example.com/report/2026', {
    lookup: publicLookup,
    fetch: async () => htmlResponse(html),
  });
  assert.equal(page.images?.length, 2);
});
