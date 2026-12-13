import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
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
  GithubSource,
  classifyGhError,
  createIssue,
  createPullRequest,
  formatNotificationError,
  listRepos,
  listRuns,
  mergePullRequest,
  parseRepository,
  readRepoFile,
  readRun,
  readThread,
  rerunRun,
  reviewPullRequest,
  searchCode,
  searchIssues,
  threadTargetFor,
  webUrl,
  type RunGh,
} from '@quokka/plugin-github';
import type { AuditPage } from '@quokka/protocol';
import { startDaemon } from '../src/daemon.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { runProgram } from '../src/plugins/host.ts';
import { redact } from '../src/shared/redact.ts';
import { tempDir } from './helpers.ts';

/** The source as the GitHub plugin runs it, writing straight to this ledger's Needs you. */
function githubSource(
  ledger: Ledger,
  options: { run: RunGh; warn?: (message: string) => void; intervalMs?: number },
) {
  return new GithubSource(
    (items) =>
      ledger.needsYou.reconcile(
        'github',
        items.map((item) => ({ ...item, kind: 'event' as const })),
      ),
    { redact, ...options },
  );
}

function open(t: Parameters<typeof tempDir>[0]) {
  const ledger = Ledger.open(join(tempDir(t), 'ledger.sqlite'));
  t.after(() => ledger.close());
  return ledger;
}

const thread = (id: string, reason: string, title: string, url: string | null, at: string) => ({
  id,
  reason,
  unread: true,
  updated_at: at,
  subject: { title, url, type: 'PullRequest' },
  repository: { full_name: 'owner/repo', html_url: 'https://github.com/owner/repo' },
});

test('API URLs become the pages people open', () => {
  const repo = 'https://github.com/owner/repo';
  assert.equal(
    webUrl('https://api.github.com/repos/owner/repo/pulls/12', repo),
    'https://github.com/owner/repo/pull/12',
  );
  assert.equal(
    webUrl('https://api.github.com/repos/owner/repo/issues/3', repo),
    'https://github.com/owner/repo/issues/3',
  );
  assert.equal(
    webUrl('https://ghe.example.com/api/v3/repos/owner/repo/commits/abc', repo),
    'https://ghe.example.com/owner/repo/commit/abc',
  );
  assert.equal(webUrl('https://api.github.com/repos/owner/repo/releases/9', repo), repo);
  assert.equal(webUrl(null, repo), repo);
});

test('unread threads that ask something become Needs you items, and leave once read', async (t) => {
  const ledger = open(t);
  const asked: string[][] = [];
  let threads: unknown[] = [
    thread(
      '1',
      'review_requested',
      'Add the API',
      'https://api.github.com/repos/owner/repo/pulls/7',
      '2026-11-20T10:00:00Z',
    ),
    thread('2', 'ci_activity', 'CI failed on main', null, '2026-11-21T10:00:00Z'),
    thread('3', 'subscribed', 'Someone else’s issue', null, '2026-11-22T10:00:00Z'),
    thread(
      '4',
      'mention',
      'Question for you',
      'https://api.github.com/repos/owner/repo/issues/8',
      '2026-11-23T10:00:00Z',
    ),
    { id: '5', reason: 'mention' },
  ];
  const source = githubSource(ledger, {
    run: async (args) => {
      asked.push(args);
      if (args[1]?.startsWith('issues?')) return '[]';
      return JSON.stringify(threads);
    },
  });
  await source.poll();
  assert.deepEqual(asked, [
    ['api', 'notifications?per_page=50'],
    ['api', 'issues?filter=assigned&state=open&sort=updated&per_page=30'],
  ]);
  assert.deepEqual(ledger.needsYou.list(), [
    {
      id: 'github:4',
      kind: 'event',
      title: 'Question for you',
      why: '提到了你 · repo',
      createdAt: '2026-11-23T10:00:00.000Z',
      source: 'github',
      url: 'https://github.com/owner/repo/issues/8',
      repository: 'owner/repo',
    },
    {
      id: 'github:2',
      kind: 'event',
      title: 'CI failed on main',
      why: 'CI 失败 · repo',
      createdAt: '2026-11-21T10:00:00.000Z',
      source: 'github',
      url: 'https://github.com/owner/repo',
      repository: 'owner/repo',
      action: 'fix-ci',
    },
    {
      id: 'github:1',
      kind: 'event',
      title: 'Add the API',
      why: '请你评审 · repo',
      createdAt: '2026-11-20T10:00:00.000Z',
      source: 'github',
      url: 'https://github.com/owner/repo/pull/7',
      repository: 'owner/repo',
    },
  ]);
  const seen = ledger.events.after(0).length;
  await source.poll();
  assert.equal(ledger.events.after(0).length, seen, 'an unchanged poll writes nothing');
  threads = threads.slice(1);
  await source.poll();
  assert.deepEqual(
    ledger.needsYou.list().map((item) => item.id),
    ['github:4', 'github:2'],
  );
});

test('assigned open issues enter Needs you, dedupe against notifications, skip PRs, and leave once closed', async (t) => {
  const ledger = open(t);
  let threads: unknown[] = [
    thread(
      '4',
      'mention',
      'Already notified issue',
      'https://api.github.com/repos/owner/repo/issues/8',
      '2026-11-23T10:00:00Z',
    ),
  ];
  let assigned: unknown[] = [
    {
      number: 147,
      title: '页面展示不对',
      updated_at: '2026-12-03T12:06:16Z',
      html_url: 'https://github.com/owner/repo/issues/147',
      repository: { full_name: 'owner/repo' },
    },
    {
      number: 8,
      title: 'Already notified issue',
      updated_at: '2026-11-23T10:00:00Z',
      html_url: 'https://github.com/owner/repo/issues/8',
      repository: { full_name: 'owner/repo' },
    },
    {
      number: 99,
      title: 'Assigned pull request should be skipped',
      updated_at: '2026-12-03T12:10:00Z',
      html_url: 'https://github.com/owner/repo/pull/99',
      pull_request: { url: 'https://api.github.com/repos/owner/repo/pulls/99' },
      repository: { full_name: 'owner/repo' },
    },
  ];
  let failIssues = false;
  const source = githubSource(ledger, {
    run: async (args) => {
      if (args[1]?.startsWith('issues?')) {
        if (failIssues) throw new Error('HTTP 502');
        return JSON.stringify(assigned);
      }
      return JSON.stringify(threads);
    },
  });

  await source.poll();
  assert.deepEqual(ledger.needsYou.list(), [
    {
      id: 'github:issue:owner/repo#147',
      kind: 'event',
      title: '页面展示不对',
      why: '指派给你 · repo',
      createdAt: '2026-12-03T12:06:16.000Z',
      source: 'github',
      url: 'https://github.com/owner/repo/issues/147',
      repository: 'owner/repo',
    },
    {
      id: 'github:4',
      kind: 'event',
      title: 'Already notified issue',
      why: '提到了你 · repo',
      createdAt: '2026-11-23T10:00:00.000Z',
      source: 'github',
      url: 'https://github.com/owner/repo/issues/8',
      repository: 'owner/repo',
    },
  ]);

  // Transient /issues error preserves the previously seen assigned issue without breaking polling.
  failIssues = true;
  await source.poll();
  assert.deepEqual(
    ledger.needsYou.list().map((item) => item.id),
    ['github:issue:owner/repo#147', 'github:4'],
  );

  // Dismiss hides the assigned issue until its updated_at advances.
  failIssues = false;
  ledger.needsYou.dismiss('github:issue:owner/repo#147');
  await source.poll();
  assert.deepEqual(
    ledger.needsYou.list().map((item) => item.id),
    ['github:4'],
  );
  assigned = [
    {
      number: 147,
      title: '页面展示不对',
      updated_at: '2026-12-03T12:20:00Z',
      html_url: 'https://github.com/owner/repo/issues/147',
      repository: { full_name: 'owner/repo' },
    },
  ];
  await source.poll();
  assert.deepEqual(
    ledger.needsYou.list().map((item) => item.id),
    ['github:issue:owner/repo#147', 'github:4'],
  );

  // Closing or unassigning removes the issue on the next poll.
  assigned = [];
  threads = [];
  await source.poll();
  assert.deepEqual(ledger.needsYou.list(), []);
});

test('when gh fails, the items stay and the warning is said once until it recovers', async (t) => {
  const ledger = open(t);
  const warnings: string[] = [];
  let fail: string | undefined;
  const source = githubSource(ledger, {
    run: async (args) => {
      if (fail) throw new Error(fail);
      if (args[1]?.startsWith('issues?')) return '[]';
      return JSON.stringify([thread('1', 'assign', 'Yours', null, '2026-11-20T10:00:00Z')]);
    },
    warn: (message) => warnings.push(message),
  });
  await source.poll();
  fail = 'To get started with GitHub CLI, please run:  gh auth login';
  await source.poll();
  await source.poll();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /读不到 GitHub 通知：To get started/);
  assert.match(warnings[0]!, /gh 未登录或登录已失效，请运行 gh auth login/);
  assert.doesNotMatch(warnings[0]!, /未安装 gh/);
  assert.equal(ledger.needsYou.list().length, 1);
  fail = undefined;
  await source.poll();
  fail = 'HTTP 502';
  await source.poll();
  assert.equal(warnings.length, 2);
  assert.match(warnings[1]!, /网络异常或 GitHub 服务临时故障/);
  assert.doesNotMatch(warnings[1]!, /gh auth login|未安装 gh/);
});

test('classifyGhError distinguishes missing gh, auth failures, transient network/server faults, and unknown errors', async () => {
  // Missing gh binary
  const missingCause = Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
  assert.equal(classifyGhError(new Error('spawn gh ENOENT', { cause: missingCause })), 'missing');
  assert.equal(
    classifyGhError(Object.assign(new Error('not found'), { code: 'ENOENT' })),
    'missing',
  );
  assert.equal(classifyGhError(new Error('gh: command not found')), 'missing');
  assert.equal(
    classifyGhError(new Error("'gh' is not recognized as an internal or external command")),
    'missing',
  );
  assert.equal(
    classifyGhError(new Error('exec: "gh": executable file not found in $PATH')),
    'missing',
  );
  // Real runProgram ENOENT integrates cleanly with classifyGhError
  await assert.rejects(
    () => runProgram('quokka-nonexistent-gh-binary-xyz', ['--version']),
    (err: unknown) => {
      assert.equal(classifyGhError(err), 'missing');
      return true;
    },
  );

  // Unauthenticated / expired credentials / missing scope
  assert.equal(
    classifyGhError(new Error('To get started with GitHub CLI, please run:  gh auth login')),
    'unauthenticated',
  );
  assert.equal(
    classifyGhError(
      new Error('Command failed', {
        cause: Object.assign(new Error('Command failed'), { code: 4 }),
      }),
    ),
    'unauthenticated',
  );
  assert.equal(
    classifyGhError(
      new Error('You are not logged into any GitHub hosts. To log in, run: gh auth login'),
    ),
    'unauthenticated',
  );
  assert.equal(classifyGhError(new Error('gh: Bad credentials (HTTP 401)')), 'unauthenticated');
  assert.equal(classifyGhError(new Error('HTTP 401: Requires authentication')), 'unauthenticated');
  assert.equal(classifyGhError(new Error('Your token has expired')), 'unauthenticated');
  assert.equal(
    classifyGhError(
      new Error(
        'This API operation needs the "notifications" scope. To request it, run:  gh auth refresh -s notifications',
      ),
    ),
    'unauthenticated',
  );

  // Transient network timeouts, connection issues, and server-side errors
  const killedCause = Object.assign(
    new Error('Command failed: gh api notifications?per_page=50\n'),
    {
      code: null,
      killed: true,
      signal: 'SIGTERM',
    },
  );
  assert.equal(
    classifyGhError(
      new Error('Command failed: gh api notifications?per_page=50', { cause: killedCause }),
    ),
    'transient',
  );
  assert.equal(classifyGhError(new Error('gh timed out after 30s')), 'transient');
  assert.equal(
    classifyGhError(
      new Error(
        'Get "https://api.github.com/notifications?per_page=50": context deadline exceeded (Client.Timeout exceeded while awaiting headers)',
      ),
    ),
    'transient',
  );
  assert.equal(
    classifyGhError(
      new Error(
        'Get "https://api.github.com/notifications?per_page=50": dial tcp 140.82.121.6:443: i/o timeout',
      ),
    ),
    'transient',
  );
  assert.equal(
    classifyGhError(
      new Error(
        'Get "https://api.github.com/notifications?per_page=50": net/http: TLS handshake timeout',
      ),
    ),
    'transient',
  );
  assert.equal(classifyGhError(new Error('error connecting to api.github.com')), 'transient');
  assert.equal(
    classifyGhError(
      new Error(
        'Get "https://api.github.com/notifications?per_page=50": dial tcp: lookup api.github.com: no such host',
      ),
    ),
    'transient',
  );
  assert.equal(
    classifyGhError(
      new Error(
        'Get "https://api.github.com/notifications?per_page=50": proxyconnect tcp: dial tcp 127.0.0.1:7890: connect: connection refused',
      ),
    ),
    'transient',
  );
  assert.equal(
    classifyGhError(new Error('Get "https://api.github.com/notifications?per_page=50": EOF')),
    'transient',
  );
  assert.equal(
    classifyGhError(
      new Error('request failed', {
        cause: Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      }),
    ),
    'transient',
  );
  assert.equal(classifyGhError(new Error('gh: Server Error (HTTP 500)')), 'transient');
  assert.equal(classifyGhError(new Error('gh: Bad Gateway (HTTP 502)')), 'transient');
  assert.equal(classifyGhError(new Error('gh: Service Unavailable (HTTP 503)')), 'transient');
  assert.equal(classifyGhError(new Error('gh: Gateway Timeout (HTTP 504)')), 'transient');
  assert.equal(classifyGhError(new Error('gh: Too Many Requests (HTTP 429)')), 'transient');
  assert.equal(
    classifyGhError(new Error('gh: API rate limit exceeded for user (HTTP 403)')),
    'transient',
  );

  // Unknown / other errors should not be misclassified as missing gh or auth errors
  assert.equal(classifyGhError(new Error('gh: Not Found (HTTP 404)')), 'unknown');
  assert.equal(classifyGhError(new Error('gh 返回的不是通知列表')), 'unknown');
  assert.equal(
    classifyGhError(new SyntaxError('Unexpected token < in JSON at position 0')),
    'unknown',
  );
  assert.equal(
    classifyGhError(
      Object.assign(new Error('stdout maxBuffer length exceeded'), {
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
      }),
    ),
    'unknown',
  );

  // Secrets in error messages are still redacted
  const redacted = formatNotificationError(
    new Error('gh: Bad credentials for ghp_secret1234567890 (HTTP 401)'),
    redact,
  );
  assert.ok(!redacted.includes('ghp_secret1234567890'));
  assert.match(redacted, /\[REDACTED\]/);
  assert.match(redacted, /gh 未登录或登录已失效/);
});

test('GithubSource logs and exposes tailored health messages per failure cause', async (t) => {
  const ledger = open(t);
  const warnings: string[] = [];
  let nextResult: () => Promise<string> = async () => '[]';
  const source = githubSource(ledger, {
    run: () => nextResult(),
    warn: (message) => warnings.push(message),
  });

  // 1. Network timeout -> transient copy, never suggests installing gh or gh auth login
  nextResult = async () => {
    throw new Error('gh timed out after 30s', {
      cause: Object.assign(new Error('Command failed'), {
        code: null,
        killed: true,
        signal: 'SIGTERM',
      }),
    });
  };
  await source.poll();
  assert.equal(warnings.length, 1);
  assert.match(
    warnings[0]!,
    /读不到 GitHub 通知：gh timed out after 30s。网络异常或 GitHub 服务临时故障/,
  );
  assert.doesNotMatch(warnings[0]!, /gh auth login|未安装 gh/);
  assert.equal(source.health().status, 'error');
  assert.equal(source.health().detail, warnings[0]);

  // 2. gh not installed -> missing copy
  nextResult = async () => {
    throw new Error('spawn gh ENOENT', {
      cause: Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }),
    });
  };
  await source.poll();
  assert.equal(warnings.length, 2);
  assert.match(warnings[1]!, /本机未安装 gh，请先安装 GitHub CLI（gh）并运行 gh auth login/);
  assert.equal(source.health().detail, warnings[1]);

  // 3. gh not logged in -> auth copy (without claiming gh is uninstalled)
  nextResult = async () => {
    throw new Error('gh: Bad credentials (HTTP 401)');
  };
  await source.poll();
  assert.equal(warnings.length, 3);
  assert.match(warnings[2]!, /gh 未登录或登录已失效，请运行 gh auth login/);
  assert.doesNotMatch(warnings[2]!, /未安装 gh/);
  assert.equal(source.health().detail, warnings[2]);

  // 4. Unexpected non-list payload -> neutral fallback copy
  nextResult = async () => '{}';
  await source.poll();
  assert.equal(warnings.length, 4);
  assert.match(warnings[3]!, /读不到 GitHub 通知：gh 返回的不是通知列表。Quokka 会每分钟重试。/);
  assert.doesNotMatch(warnings[3]!, /gh auth login|未安装 gh|网络异常/);
  assert.equal(source.health().detail, warnings[3]);
});

test('stop waits for a poll in flight, and nothing is written after it', async (t) => {
  const ledger = open(t);
  let answer!: (text: string) => void;
  const source = githubSource(ledger, {
    run: () => new Promise((resolve) => (answer = resolve)),
    intervalMs: 10,
  });
  source.start();
  const stopped = source.stop();
  answer(JSON.stringify([thread('1', 'assign', 'Yours', null, '2026-11-20T10:00:00Z')]));
  await stopped;
  assert.deepEqual(ledger.needsYou.list(), []);
});

test('listRepos queries accessible private/org repos, filters by query, and supports owner/global search', async () => {
  const asked: string[][] = [];
  const run: RunGh = async (args) => {
    asked.push(args);
    if (args[0] === 'api' && args[1] === 'user/repos?sort=updated&per_page=100') {
      return JSON.stringify([
        {
          full_name: 'me/quokka-app',
          description: 'Personal assistant token=ghp_123456789012345678901234567890123456',
          private: true,
          archived: false,
          fork: false,
          language: 'TypeScript',
          default_branch: 'main',
          updated_at: '2026-11-27T10:00:00Z',
          html_url: 'https://github.com/me/quokka-app',
          topics: ['agent', 'assistant'],
        },
        {
          full_name: 'org/other',
          description: 'Something else',
          private: false,
          archived: false,
          fork: true,
          language: 'Go',
          default_branch: 'master',
          updated_at: '2026-11-26T10:00:00Z',
          html_url: 'https://github.com/org/other',
        },
      ]);
    }
    if (args[0] === 'repo' && args[1] === 'list') {
      return JSON.stringify([
        {
          nameWithOwner: 'acme/cli',
          description: 'CLI tool',
          isPrivate: false,
          isArchived: false,
          isFork: false,
          primaryLanguage: { name: 'Rust' },
          defaultBranchRef: { name: 'main' },
          updatedAt: '2026-11-25T10:00:00Z',
          url: 'https://github.com/acme/cli',
        },
      ]);
    }
    if (args[0] === 'search' && args[1] === 'repos') {
      return JSON.stringify([
        {
          fullName: 'cli/cli',
          description: 'GitHub official CLI',
          isPrivate: false,
          isArchived: false,
          isFork: false,
          language: 'Go',
          defaultBranch: 'trunk',
          updatedAt: '2026-11-24T10:00:00Z',
          url: 'https://github.com/cli/cli',
        },
      ]);
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };

  const mine = await listRepos(run, { query: 'quokka agent' }, redact);
  assert.equal(mine.length, 1);
  assert.equal(mine[0]!.repository, 'me/quokka-app');
  assert.equal(mine[0]!.private, true);
  assert.equal(mine[0]!.description?.includes('ghp_123456'), false, 'secrets are redacted');

  const byOwner = await listRepos(run, { owner: 'acme', limit: 5 }, redact);
  assert.deepEqual(asked.at(-1)!.slice(0, 5), ['repo', 'list', 'acme', '--limit', '5']);
  assert.equal(byOwner[0]!.repository, 'acme/cli');
  assert.equal(byOwner[0]!.language, 'Rust');

  const global = await listRepos(run, { scope: 'all', query: '-archived cli' }, redact);
  assert.equal(
    asked.at(-1)!.at(-2),
    '--',
    'query follows -- so leading hyphen cannot inject flags',
  );
  assert.equal(asked.at(-1)!.at(-1), '-archived cli');
  assert.equal(global[0]!.repository, 'cli/cli');

  // Fallback to `gh search repos --owner @me` when user has 100+ accessible repos and local filter misses.
  const fallbackAsked: string[][] = [];
  const manyRun: RunGh = async (args) => {
    fallbackAsked.push(args);
    if (args[0] === 'api') {
      return JSON.stringify(
        Array.from({ length: 100 }, (_, i) => ({ full_name: `me/repo-${i}`, private: true })),
      );
    }
    return JSON.stringify([{ fullName: 'me/older-quokka', isPrivate: true }]);
  };
  const older = await listRepos(manyRun, { query: 'older-quokka' }, redact);
  assert.equal(older[0]!.repository, 'me/older-quokka');
  assert.ok(fallbackAsked[1]!.includes('@me'));

  await assert.rejects(listRepos(run, { scope: 'all' }, redact), /请提供关键词或用户名/);
  await assert.rejects(listRepos(run, { owner: '--jq=1' }, redact), /用户名或组织名不对/);
  assert.throws(() => parseRepository('owner/-bad'), /仓库名不对/);
  assert.throws(() => parseRepository('owner/..'), /仓库名不对/);
});

test('searchIssues and listRuns/readRun validate inputs and pass safe gh arguments', async () => {
  const asked: string[][] = [];
  const run: RunGh = async (args) => {
    asked.push(args);
    if (args[0] === 'search' && args[1] === 'issues') {
      return JSON.stringify([
        {
          number: 7,
          title: 'Fix login',
          state: 'open',
          isPullRequest: true,
          author: { login: 'alice' },
          repository: { nameWithOwner: 'me/quokka-app' },
          updatedAt: '2026-11-27T09:00:00Z',
          url: 'https://github.com/me/quokka-app/pull/7',
        },
      ]);
    }
    if (args[0] === 'pr' && args[1] === 'list') {
      return JSON.stringify([
        {
          number: 9,
          title: 'Add search',
          state: 'OPEN',
          isDraft: true,
          author: { login: 'me' },
          headRefName: 'feat/search',
          baseRefName: 'main',
          updatedAt: '2026-11-27T08:00:00Z',
          url: 'https://github.com/me/quokka-app/pull/9',
        },
      ]);
    }
    if (args[0] === 'run' && args[1] === 'list') {
      return JSON.stringify([
        {
          databaseId: 55,
          workflowName: 'CI',
          displayTitle: 'Test build',
          headBranch: 'main',
          headSha: 'abcdef1234567890',
          status: 'completed',
          conclusion: 'failure',
          event: 'push',
          url: 'https://github.com/me/quokka-app/actions/runs/55',
        },
      ]);
    }
    if (args[0] === 'run' && args[1] === 'view' && args.includes('--json')) {
      return JSON.stringify({
        databaseId: 55,
        workflowName: 'CI',
        displayTitle: 'Test build',
        headBranch: 'main',
        headSha: 'abcdef1234567890',
        status: 'completed',
        conclusion: 'failure',
        jobs: [{ name: 'test', status: 'completed', conclusion: 'failure' }],
      });
    }
    if (args[0] === 'run' && args[1] === 'view' && args.includes('--log-failed')) {
      return 'AssertionError: expected true\nsecret=ghp_123456789012345678901234567890123456';
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };

  const { items: involved } = await searchIssues(run, {}, redact);
  assert.ok(asked.at(-1)!.includes('--include-prs'));
  assert.ok(asked.at(-1)!.includes('--involves'));
  assert.equal(involved[0]!.kind, 'pull request');
  assert.equal(involved[0]!.repository, 'me/quokka-app');

  const { items: prs } = await searchIssues(
    run,
    { repository: 'me/quokka-app', kind: 'pr', query: '-draft search', author: '@me' },
    redact,
  );
  assert.ok(asked.at(-1)!.includes('--search=-draft search'));
  assert.equal(prs[0]!.draft, true);
  assert.equal(prs[0]!.branch, 'feat/search');

  await assert.rejects(searchIssues(run, { kind: 'issue', state: 'merged' }, redact), /状态不对/);

  const runs = await listRuns(
    run,
    { repository: 'me/quokka-app', branch: 'main', status: 'failure' },
    redact,
  );
  assert.equal(runs[0]!.id, 55);
  assert.equal(runs[0]!.commit, 'abcdef123456');

  const detail = await readRun(run, 'me/quokka-app', 55, redact);
  assert.equal(detail.jobs?.[0]!.name, 'test');
  assert.match(detail.failedLog ?? '', /AssertionError/);
  assert.equal(detail.failedLog?.includes('ghp_123456'), false);

  await assert.rejects(
    listRuns(run, { repository: 'me/quokka-app', branch: '--all' }, redact),
    /分支名不对/,
  );
  await assert.rejects(
    listRuns(run, { repository: 'me/quokka-app', status: 'bogus' }, redact),
    /CI 状态不对/,
  );
});

test('main assistant searches repos/PRs/CI, reads & replies by repository + number, and fixes CI by repository', async (t: TestContext) => {
  const base = tempDir(t);
  const origin = join(base, 'origin.git');
  const seed = join(base, 'seed');
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd,
      encoding: 'utf8',
    }).trim();
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', seed]);
  writeFileSync(join(seed, 'README.md'), '# repo\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'first');
  git(seed, 'push', '-q', origin, 'main');
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');

  const asked: string[][] = [];
  const cloned: string[] = [];
  const faux = fauxProvider({ provider: 'faux' });
  const models = createModels();
  models.setProvider(faux.provider);

  const running = await startDaemon({
    createBrief: false,
    stateDir: join(base, 'state'),
    assistantRuntime: async () => ({
      label: 'pi · faux',
      thinking: 'off' as const,
      models,
      model: faux.getModel(),
      apiKey: 'test-key',
    }),
    pluginsOn: ['github'],
    github: {
      poll: false,
      run: async (args) => {
        asked.push(args);
        if (args[0] === 'api' && args[1] === 'user/repos?sort=updated&per_page=100') {
          return JSON.stringify([
            {
              full_name: 'me/quokka',
              description: 'My assistant',
              private: true,
              default_branch: 'main',
              html_url: 'https://github.com/me/quokka',
            },
          ]);
        }
        if (args[0] === 'pr' && args[1] === 'list') {
          return JSON.stringify([
            {
              number: 42,
              title: 'Optimize GitHub plugin',
              state: 'OPEN',
              author: { login: 'me' },
              url: 'https://github.com/me/quokka/pull/42',
            },
          ]);
        }
        if (args[0] === 'api' && args[1] === 'repos/me/quokka/issues/42') {
          return JSON.stringify({
            title: 'Optimize GitHub plugin',
            body: 'Adds repo search.',
            state: 'open',
            user: { login: 'me' },
            pull_request: {},
          });
        }
        if (args[0] === 'api' && args[1] === 'repos/me/quokka/issues/42/comments?per_page=100') {
          return JSON.stringify([]);
        }
        if (args[0] === 'api' && args.includes('POST')) {
          return JSON.stringify({
            html_url: 'https://github.com/me/quokka/pull/42#issuecomment-1',
          });
        }
        if (args[0] === 'run' && args[1] === 'list') {
          return JSON.stringify([
            {
              databaseId: 88,
              workflowName: 'Check',
              displayTitle: 'Run checks',
              headBranch: 'main',
              headSha: 'abc123456789',
              status: 'completed',
              conclusion: 'failure',
              url: 'https://github.com/me/quokka/actions/runs/88',
            },
          ]);
        }
        if (args[0] === 'run' && args[1] === 'view' && args.includes('--json')) {
          return JSON.stringify({
            databaseId: 88,
            workflowName: 'Check',
            displayTitle: 'Run checks',
            headBranch: 'main',
            headSha: 'abc123456789',
            status: 'completed',
            conclusion: 'failure',
            jobs: [{ name: 'test', status: 'completed', conclusion: 'failure' }],
          });
        }
        if (args[0] === 'run' && args[1] === 'view' && args.includes('--log-failed')) {
          return 'FAIL test/sample.test.ts';
        }
        throw new Error(`unexpected gh ${args.join(' ')}`);
      },
      clone: async (repository, path) => {
        cloned.push(repository);
        execFileSync('git', ['clone', '-q', origin, path]);
      },
    },
    runTurn: async () => ({ stopReason: 'end_turn', text: '已修复。' }),
  });
  t.after(() => running.stop());

  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const call = (path: string, method = 'GET', body?: unknown) =>
    fetch(`${running.url}/api${path}`, {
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
  const until = async <T>(read: () => T | undefined): Promise<T> => {
    for (let i = 0; i < 400; i++) {
      const value = read();
      if (value !== undefined) return value;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('timed out');
  };

  // Even in full access mode, replying on GitHub by repository + number stays on the confirm floor.
  running.gate.setMode('full');
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('list_github_repos', { query: 'quokka' })], {
      stopReason: 'toolUse',
    }),
    fauxAssistantMessage(
      [fauxToolCall('search_github_issues', { repository: 'me/quokka', kind: 'pr' })],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage(
      [fauxToolCall('read_github_item', { repository: 'me/quokka', number: 42 })],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage(
      [fauxToolCall('list_github_runs', { repository: 'me/quokka', runId: 88 })],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage(
      [
        fauxToolCall('reply_on_github', {
          repository: 'me/quokka',
          number: 42,
          body: '收到，马上修一下 CI。',
        }),
      ],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage([fauxText('已查到 me/quokka#42 和 CI 失败日志，评论草稿等你确认。')]),
  ]);

  assert.equal(
    (
      await call('/assistant/messages', 'POST', {
        text: '查一下我的 quokka 仓库和 PR 42，回复马上修',
      })
    ).status,
    200,
  );
  await idle();

  const card = await until(() => running.gate.list()[0]);
  assert.equal(card.confirmFloor, true);
  assert.equal(card.where, 'me/quokka#42');
  assert.equal(card.preview, '收到，马上修一下 CI。');
  running.gate.decide(card.id, 'once');
  const replied = await until(() =>
    running.assistant.view().messages.find((m) => m.text.includes('已在 me/quokka#42 发表评论')),
  );
  assert.match(replied.text, /issuecomment-1/);

  // Direct fix_ci by repository name (without a Needs you item) works too.
  running.gate.setMode('ask');
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('fix_ci', { repository: 'me/quokka' })], {
      stopReason: 'toolUse',
    }),
    fauxAssistantMessage([fauxText('已在卡片上请你确认修复 CI。')]),
  ]);
  assert.equal(
    (await call('/assistant/messages', 'POST', { text: '修复 me/quokka 的 CI' })).status,
    200,
  );
  await idle();
  const fixCard = await until(() => running.gate.list()[0]);
  assert.equal(fixCard.what, '开始修复 me/quokka 的 CI');
  running.gate.decide(fixCard.id, 'once');
  const started = await until(() => running.ledger.tasks.list()[0]);
  assert.equal(started.title, '修复 me/quokka 的 CI');
  await running.tasks.settled(started.id);
  assert.deepEqual(cloned, ['me/quokka']);

  const tools = running.ledger.audit.list({}).map((e) => e.tool);
  assert.ok(tools.includes('github.list_repos'));
  assert.ok(tools.includes('github.search_issues'));
  assert.ok(tools.includes('github.read_thread'));
  assert.ok(tools.includes('github.read_run'));
  assert.ok(tools.includes('github.comment'));
  assert.ok(tools.includes('github.fix_ci'));

  const audit = (await (await call('/audit')).json()) as AuditPage;
  assert.ok(audit.entries.some((e) => e.what === '搜索 GitHub 仓库「quokka」'));
  assert.ok(audit.entries.some((e) => e.what === '在 me/quokka 中查询 issue 和 PR'));
  assert.ok(audit.entries.some((e) => e.what === '查看 me/quokka 的 CI 运行 #88'));
});

test('readThread enriches PRs with files, checks, inline review comments and optional diff', async () => {
  const asked: string[][] = [];
  const run: RunGh = async (args) => {
    asked.push(args);
    if (args[0] === 'api' && args[1] === 'repos/me/quokka/issues/10') {
      return JSON.stringify({
        title: 'Add PR diff',
        body: 'Shows files and checks.',
        state: 'open',
        user: { login: 'me' },
        pull_request: {},
      });
    }
    if (args[0] === 'api' && args[1] === 'repos/me/quokka/issues/10/comments?per_page=100') {
      return JSON.stringify([]);
    }
    if (args[0] === 'pr' && args[1] === 'view') {
      return JSON.stringify({
        isDraft: false,
        headRefName: 'feat/pr-diff',
        baseRefName: 'main',
        mergeable: 'MERGEABLE',
        reviewDecision: 'REVIEW_REQUIRED',
        additions: 40,
        deletions: 5,
        changedFiles: 2,
        files: [{ path: 'plugins/github/src/threads.ts', additions: 40, deletions: 5 }],
        statusCheckRollup: [
          { name: 'Check (windows)', status: 'COMPLETED', conclusion: 'SUCCESS' },
        ],
      });
    }
    if (args[0] === 'api' && args[1] === 'repos/me/quokka/pulls/10/comments?per_page=100') {
      return JSON.stringify([
        {
          user: { login: 'alice' },
          path: 'plugins/github/src/threads.ts',
          line: 42,
          created_at: '2026-11-27T10:00:00Z',
          body: 'Watch out for token=ghp_123456789012345678901234567890123456',
        },
      ]);
    }
    if (args[0] === 'pr' && args[1] === 'diff') {
      return 'diff --git a/a.ts b/a.ts\n+const secret = "ghp_123456789012345678901234567890123456";';
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };

  const pr = (await readThread(run, threadTargetFor('me/quokka', 10), redact, {
    includeDiff: true,
  })) as Record<string, unknown>;
  assert.equal(pr['branch'], 'feat/pr-diff');
  assert.equal(pr['baseBranch'], 'main');
  assert.equal(pr['mergeable'], 'MERGEABLE');
  assert.equal(pr['changedFiles'], 2);
  assert.deepEqual(pr['checks'], [
    { name: 'Check (windows)', status: 'COMPLETED', conclusion: 'SUCCESS' },
  ]);
  const reviews = pr['reviewComments'] as { path: string; line: number; body: string }[];
  assert.equal(reviews[0]!.path, 'plugins/github/src/threads.ts');
  assert.equal(reviews[0]!.line, 42);
  assert.equal(reviews[0]!.body.includes('ghp_123456'), false);
  assert.match(String(pr['diff']), /diff --git/);
  assert.equal(String(pr['diff']).includes('ghp_123456'), false);

  // Helpers validate inputs cleanly.
  const createdPrUrl = await createPullRequest(
    async (args) => {
      asked.push(args);
      return 'https://github.com/me/quokka/pull/99\n';
    },
    {
      repository: 'me/quokka',
      title: '-flag-safe title',
      head: 'feat/pr-diff',
      base: 'main',
      body: 'Summary',
      draft: true,
    },
  );
  assert.equal(createdPrUrl, 'https://github.com/me/quokka/pull/99');
  assert.ok(asked.at(-1)!.includes('--title=-flag-safe title'));
  assert.ok(asked.at(-1)!.includes('--draft'));

  const createdIssueUrl = await createIssue(
    async (args) => {
      asked.push(args);
      return 'https://github.com/me/quokka/issues/100\n';
    },
    { repository: 'me/quokka', title: 'Bug report', body: 'Details' },
  );
  assert.equal(createdIssueUrl, 'https://github.com/me/quokka/issues/100');

  await rerunRun(
    async (args) => {
      asked.push(args);
      return '';
    },
    'me/quokka',
    88,
  );
  assert.deepEqual(asked.at(-1), ['run', 'rerun', '88', '--repo', 'me/quokka', '--failed']);
});

test('main assistant creates PR/issue on confirm-floor cards (with editable body) and reruns failed CI', async (t: TestContext) => {
  const asked: string[][] = [];
  const faux = fauxProvider({ provider: 'faux' });
  const models = createModels();
  models.setProvider(faux.provider);

  const running = await startDaemon({
    createBrief: false,
    stateDir: join(tempDir(t), 'state'),
    assistantRuntime: async () => ({
      label: 'pi · faux',
      thinking: 'off' as const,
      models,
      model: faux.getModel(),
      apiKey: 'test-key',
    }),
    pluginsOn: ['github'],
    github: {
      poll: false,
      run: async (args) => {
        asked.push(args);
        if (args[0] === 'pr' && args[1] === 'create')
          return 'https://github.com/me/quokka/pull/51\n';
        if (args[0] === 'issue' && args[1] === 'create')
          return 'https://github.com/me/quokka/issues/52\n';
        if (args[0] === 'run' && args[1] === 'list')
          return JSON.stringify([
            {
              databaseId: 77,
              workflowName: 'Check',
              displayTitle: 'Flaky test',
              headBranch: 'main',
              headSha: 'abc123',
              url: 'https://github.com/me/quokka/actions/runs/77',
            },
          ]);
        if (args[0] === 'run' && args[1] === 'view') return 'flaky timeout';
        if (args[0] === 'run' && args[1] === 'rerun') return '';
        throw new Error(`unexpected gh ${args.join(' ')}`);
      },
      clone: async () => {},
    },
  });
  t.after(() => running.stop());

  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const post = (path: string, body?: unknown) =>
    fetch(`${running.url}/api${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const idle = async () => {
    for (let i = 0; i < 400 && running.assistant.view().replying; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(running.assistant.view().replying, false);
  };
  const until = async <T>(read: () => T | undefined): Promise<T> => {
    for (let i = 0; i < 400; i++) {
      const value = read();
      if (value !== undefined) return value;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('timed out');
  };

  // Even in full access, creating a PR or issue stays on the confirm floor.
  running.gate.setMode('full');
  faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall('create_github_pr', {
          repository: 'me/quokka',
          title: 'Add GitHub tools',
          head: 'feat/github',
          base: 'main',
          body: 'Initial draft body',
        }),
      ],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage([fauxText('PR 草稿已发到卡片上，等你确认。')]),
  ]);
  assert.equal(
    (await post('/assistant/messages', { text: '把 feat/github 提一个 PR 到 main' })).status,
    200,
  );
  await idle();
  const prCard = await until(() => running.gate.list()[0]);
  assert.equal(prCard.confirmFloor, true);
  assert.equal(prCard.editable, true);
  assert.equal(prCard.where, 'me/quokka (feat/github → main)');
  running.gate.decide(prCard.id, 'once', 'Edited PR body');
  await until(() =>
    running.assistant
      .view()
      .messages.find((m) =>
        Array.from(m.text.matchAll(/https:\/\/[^\s)>]+/g), (match) => match[0]).some(
          (url) => url === 'https://github.com/me/quokka/pull/51',
        ),
      ),
  );
  assert.ok(asked.at(-1)!.includes('--body=Edited PR body'));

  // Create issue also asks on confirm floor.
  faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall('create_github_issue', {
          repository: 'me/quokka',
          title: 'Support GHE',
          body: 'Allow enterprise hosts.',
        }),
      ],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage([fauxText('Issue 草稿等你确认。')]),
  ]);
  assert.equal(
    (await post('/assistant/messages', { text: '提一个支持 GHE 的 issue' })).status,
    200,
  );
  await idle();
  const issueCard = await until(() => running.gate.list()[0]);
  assert.equal(issueCard.confirmFloor, true);
  running.gate.decide(issueCard.id, 'once');
  await until(() =>
    running.assistant
      .view()
      .messages.find((m) =>
        Array.from(m.text.matchAll(/https:\/\/[^\s)>]+/g), (match) => match[0]).some(
          (url) => url === 'https://github.com/me/quokka/issues/52',
        ),
      ),
  );

  // Rerun CI without runId resolves latest failed run #77 before asking on a confirm-floor card.
  running.gate.setMode('ask');
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('rerun_github_ci', { repository: 'me/quokka' })], {
      stopReason: 'toolUse',
    }),
    fauxAssistantMessage([fauxText('已请你确认重跑失败的 CI #77。')]),
  ]);
  assert.equal(
    (await post('/assistant/messages', { text: '重跑一下 me/quokka 失败的 CI' })).status,
    200,
  );
  await idle();
  const rerunCard = await until(() => running.gate.list()[0]);
  assert.equal(rerunCard.confirmFloor, true);
  assert.equal(rerunCard.what, '重跑 me/quokka 的失败 CI #77');
  running.gate.decide(rerunCard.id, 'once');
  await until(() =>
    running.assistant
      .view()
      .messages.find((m) => m.text.includes('已触发重跑 me/quokka 的 CI #77')),
  );
  assert.deepEqual(asked.at(-1), ['run', 'rerun', '77', '--repo', 'me/quokka', '--failed']);
});

test('readRepoFile, searchCode, reviewPullRequest and mergePullRequest validate inputs and redact output', async () => {
  const asked: string[][] = [];
  const run: RunGh = async (args) => {
    asked.push(args);
    if (args[0] === 'api' && args[1] === 'repos/me/quokka/contents') {
      return JSON.stringify([
        { name: 'README.md', path: 'README.md', type: 'file', size: 120 },
        { name: 'src', path: 'src', type: 'dir' },
      ]);
    }
    if (args[0] === 'api' && args[1] === 'repos/me/quokka/contents/README.md?ref=main') {
      return JSON.stringify({
        type: 'file',
        path: 'README.md',
        size: 64,
        encoding: 'base64',
        content: Buffer.from(
          '# Quokka\ntoken=ghp_123456789012345678901234567890123456',
          'utf8',
        ).toString('base64'),
        html_url: 'https://github.com/me/quokka/blob/main/README.md',
      });
    }
    if (args[0] === 'api' && args[1] === 'repos/me/quokka/contents/logo.png') {
      return JSON.stringify({
        type: 'file',
        path: 'logo.png',
        encoding: 'base64',
        content: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]).toString('base64'),
      });
    }
    if (args[0] === 'search' && args[1] === 'code') {
      return JSON.stringify([
        {
          path: 'plugins/github/src/tools.ts',
          repository: { nameWithOwner: 'me/quokka' },
          url: 'https://github.com/me/quokka/blob/main/plugins/github/src/tools.ts',
          textMatches: [{ fragment: 'const key = "ghp_123456789012345678901234567890123456";' }],
        },
      ]);
    }
    if (args[0] === 'pr' && (args[1] === 'review' || args[1] === 'merge')) return '';
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };

  const root = await readRepoFile(run, { repository: 'me/quokka' }, redact);
  assert.equal(root.kind, 'directory');
  assert.equal(root.entries.length, 2);

  const readme = await readRepoFile(
    run,
    { repository: 'me/quokka', path: 'README.md', ref: 'main' },
    redact,
  );
  assert.equal(readme.kind, 'file');
  assert.match(readme.content, /^# Quokka/);
  assert.equal(readme.content.includes('ghp_123456'), false);
  assert.equal(readme.totalLines, 2);
  assert.equal(readme.startLine, 1);
  assert.equal(readme.endLine, 2);

  // Line-range slicing works cleanly on large or multi-line files.
  const longLines = Array.from({ length: 400 }, (_, i) => `line-${i + 1}: ${'x'.repeat(40)}`).join(
    '\n',
  );
  const pagedRun: RunGh = async () =>
    JSON.stringify({
      type: 'file',
      path: 'big.ts',
      size: longLines.length,
      encoding: 'base64',
      content: Buffer.from(longLines, 'utf8').toString('base64'),
    });
  const firstPage = await readRepoFile(
    pagedRun,
    { repository: 'me/quokka', path: 'big.ts' },
    redact,
  );
  assert.equal(firstPage.kind, 'file');
  assert.equal(firstPage.truncated, true);
  assert.equal(firstPage.totalLines, 400);
  assert.equal(firstPage.startLine, 1);
  assert.ok((firstPage.endLine ?? 0) < 400);

  const tailSlice = await readRepoFile(
    pagedRun,
    { repository: 'me/quokka', path: 'big.ts', startLine: 368, endLine: 372 },
    redact,
  );
  assert.equal(tailSlice.kind, 'file');
  assert.equal(tailSlice.truncated, undefined);
  assert.equal(tailSlice.startLine, 368);
  assert.equal(tailSlice.endLine, 372);
  assert.match(tailSlice.content, /^line-368:/);
  assert.match(tailSlice.content, /line-372:/);

  await assert.rejects(
    readRepoFile(run, { repository: 'me/quokka', path: 'logo.png' }, redact),
    /二进制文件/,
  );
  await assert.rejects(
    readRepoFile(run, { repository: 'me/quokka', path: '../etc/passwd' }, redact),
    /文件路径不对/,
  );

  const hits = await searchCode(
    run,
    { query: '-deprecated listRepos', repository: 'me/quokka', language: 'TypeScript' },
    redact,
  );
  assert.equal(asked.at(-1)!.at(-2), '--');
  assert.equal(hits[0]!.path, 'plugins/github/src/tools.ts');
  assert.equal(hits[0]!.fragments?.[0]!.includes('ghp_123456'), false);

  await assert.rejects(
    reviewPullRequest(run, threadTargetFor('me/quokka', 10), 'request-changes', ''),
    /需要填写评审内容/,
  );
  await reviewPullRequest(run, threadTargetFor('me/quokka', 10), 'approve', 'Looks good');
  assert.deepEqual(asked.at(-1), [
    'pr',
    'review',
    '10',
    '--repo',
    'me/quokka',
    '--approve',
    '--body=Looks good',
  ]);
  await mergePullRequest(run, threadTargetFor('me/quokka', 10), 'squash', true);
  assert.deepEqual(asked.at(-1), [
    'pr',
    'merge',
    '10',
    '--repo',
    'me/quokka',
    '--squash',
    '--delete-branch',
  ]);
});

test('main assistant reads files, searches code, and reviews/merges PRs on confirm-floor cards', async (t: TestContext) => {
  const asked: string[][] = [];
  const faux = fauxProvider({ provider: 'faux' });
  const models = createModels();
  models.setProvider(faux.provider);

  const running = await startDaemon({
    createBrief: false,
    stateDir: join(tempDir(t), 'state'),
    assistantRuntime: async () => ({
      label: 'pi · faux',
      thinking: 'off' as const,
      models,
      model: faux.getModel(),
      apiKey: 'test-key',
    }),
    pluginsOn: ['github'],
    github: {
      poll: false,
      run: async (args) => {
        asked.push(args);
        if (args[0] === 'api' && args[1] === 'repos/me/quokka/contents/README.md') {
          return JSON.stringify({
            type: 'file',
            path: 'README.md',
            encoding: 'base64',
            content: Buffer.from('# Quokka docs', 'utf8').toString('base64'),
          });
        }
        if (args[0] === 'search' && args[1] === 'code') {
          return JSON.stringify([
            {
              path: 'src/app.ts',
              repository: { nameWithOwner: 'me/quokka' },
              textMatches: [{ fragment: 'export function start()' }],
            },
          ]);
        }
        if (args[0] === 'pr' && (args[1] === 'review' || args[1] === 'merge')) return '';
        throw new Error(`unexpected gh ${args.join(' ')}`);
      },
      clone: async () => {},
    },
  });
  t.after(() => running.stop());

  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const post = (path: string, body?: unknown) =>
    fetch(`${running.url}/api${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const idle = async () => {
    for (let i = 0; i < 400 && running.assistant.view().replying; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(running.assistant.view().replying, false);
  };
  const until = async <T>(read: () => T | undefined): Promise<T> => {
    for (let i = 0; i < 400; i++) {
      const value = read();
      if (value !== undefined) return value;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('timed out');
  };

  // Even in full access mode, review and merge stay on the confirm floor.
  running.gate.setMode('full');
  faux.setResponses([
    fauxAssistantMessage(
      [fauxToolCall('read_github_file', { repository: 'me/quokka', path: 'README.md' })],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage(
      [fauxToolCall('search_github_code', { repository: 'me/quokka', query: 'start' })],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage(
      [
        fauxToolCall('review_github_pr', {
          repository: 'me/quokka',
          number: 42,
          event: 'approve',
          body: 'LGTM',
        }),
      ],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage([fauxText('已读完文件并准备批准 PR #42，等你确认。')]),
  ]);
  assert.equal(
    (await post('/assistant/messages', { text: '看完 README 顺便 approve #42' })).status,
    200,
  );
  await idle();
  const reviewCard = await until(() => running.gate.list()[0]);
  assert.equal(reviewCard.confirmFloor, true);
  assert.equal(reviewCard.editable, true);
  running.gate.decide(reviewCard.id, 'once', 'LGTM, ship it');
  await until(() =>
    running.assistant.view().messages.find((m) => m.text.includes('已对 me/quokka#42 提交评审')),
  );
  assert.ok(asked.at(-1)!.includes('--body=LGTM, ship it'));

  faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall('merge_github_pr', {
          repository: 'me/quokka',
          number: 42,
          method: 'squash',
          deleteBranch: true,
        }),
      ],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage([fauxText('合并操作等你确认。')]),
  ]);
  assert.equal(
    (await post('/assistant/messages', { text: 'squash 合并 #42 并删分支' })).status,
    200,
  );
  await idle();
  const mergeCard = await until(() => running.gate.list()[0]);
  assert.equal(mergeCard.confirmFloor, true);
  assert.equal(mergeCard.reversible, false);
  running.gate.decide(mergeCard.id, 'once');
  await until(() =>
    running.assistant.view().messages.find((m) => m.text.includes('已合并 me/quokka#42（squash）')),
  );
  assert.deepEqual(asked.at(-1), [
    'pr',
    'merge',
    '42',
    '--repo',
    'me/quokka',
    '--squash',
    '--delete-branch',
  ]);
});

test('workflow-run CI notifications merge by repository and branch, link to Actions, skip succeeded, and mark all merged threads read on Done', async (t) => {
  const asked: string[][] = [];
  const ciThread = (id: string, title: string, at: string, repo = 'ginkolic/quokka') => ({
    id,
    reason: 'ci_activity',
    unread: true,
    updated_at: at,
    subject: { title, url: null, type: 'CheckSuite' },
    repository: { full_name: repo, html_url: `https://github.com/${repo}` },
  });
  const notifications = [
    ciThread('101', 'Check workflow run failed for main branch', '2026-12-02T10:15:00Z'),
    ciThread('100', 'Screens workflow run failed for main branch', '2026-12-02T10:00:00Z'),
    ciThread(
      '103',
      'Screens workflow run failed for claude/today-screens branch',
      '2026-12-02T09:50:00Z',
    ),
    ciThread(
      '102',
      'Screens workflow run failed for claude/today-screens branch',
      '2026-12-02T09:30:00Z',
    ),
    ciThread('104', 'Check workflow run succeeded for main branch', '2026-12-02T10:20:00Z'),
  ];
  const running = await startDaemon({
    stateDir: join(tempDir(t), 'state'),
    pluginsOn: ['github'],
    github: {
      run: async (args) => {
        asked.push(args);
        if (args[0] === 'api' && args[1]?.startsWith('notifications?'))
          return JSON.stringify(notifications);
        return '';
      },
      poll: true,
    },
  });
  t.after(() => running.stop());

  // Wait for initial poll to reconcile merged items.
  const githubItems = () =>
    running.ledger.needsYou.list().filter((item) => item.source === 'github');
  const deadline = Date.now() + 3000;
  while (githubItems().length < 2 && Date.now() < deadline)
    await new Promise((r) => setTimeout(r, 10));

  const items = githubItems();
  assert.equal(items.length, 2);
  assert.deepEqual(items[0], {
    id: 'github:101',
    kind: 'event',
    title: 'main 的 CI 失败',
    why: 'Check、Screens',
    createdAt: '2026-12-02T10:15:00.000Z',
    source: 'github',
    url: 'https://github.com/ginkolic/quokka/actions?query=branch%3Amain',
    repository: 'ginkolic/quokka',
    action: 'fix-ci',
  });
  assert.deepEqual(items[1], {
    id: 'github:103',
    kind: 'event',
    title: 'claude/today-screens 的 CI 失败',
    why: 'Screens（2 次）',
    createdAt: '2026-12-02T09:50:00.000Z',
    source: 'github',
    url: 'https://github.com/ginkolic/quokka/actions?query=branch%3Aclaude%2Ftoday-screens',
    repository: 'ginkolic/quokka',
    action: 'fix-ci',
  });

  // Marking the merged item done marks EVERY underlying GitHub notification thread read.
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const doneRes = await fetch(
    `${running.url}/api/needs-you/${encodeURIComponent('github:103')}/done`,
    {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    },
  );
  assert.equal(doneRes.status, 204);
  const markCalls = asked.filter((a) => a[1] === '--method' && a[2] === 'PATCH');
  assert.deepEqual(markCalls, [
    ['api', '--method', 'PATCH', 'notifications/threads/103'],
    ['api', '--method', 'PATCH', 'notifications/threads/102'],
  ]);
  assert.equal(running.ledger.needsYou.get('github:103'), undefined);
});

test('POST /api/tasks/:id/pr creates PR directly without raising a Needs you card and records audit', async (t: TestContext) => {
  const asked: string[][] = [];
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(tempDir(t), 'state'),
    pluginsOn: ['github'],
    github: {
      poll: false,
      run: async (args) => {
        asked.push(args);
        if (args[0] === 'pr' && args[1] === 'create') {
          return 'https://github.com/me/quokka/pull/188\n';
        }
        return '';
      },
      clone: async () => {},
    },
  });
  t.after(() => running.stop());

  const task = running.ledger.tasks.create({
    title: '修复 PR 审批流',
    goal: '把任务页创建 PR 改为内联确认',
    runtime: 'codex',
    repository: 'me/quokka',
    repoName: 'me/quokka',
    branch: 'fix/inline-pr',
  });
  running.ledger.tasks.update(task.id, {
    status: 'done',
    pushState: 'pushed',
    summary: '已完成任务页内联 PR 表单。',
  });

  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const headers = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };

  // Blank title is rejected cleanly with 409 without calling gh.
  const badRes = await fetch(`${running.url}/api/tasks/${task.id}/pr`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ title: '   ', body: '说明' }),
  });
  assert.equal(badRes.status, 409);
  assert.equal(asked.length, 0);

  // User-confirmed inline submit creates the PR immediately, sets prUrl, and raises zero approval cards.
  const okRes = await fetch(`${running.url}/api/tasks/${task.id}/pr`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: '任务页支持内联确认创建 PR',
      body: '用户确认后的精简 PR 说明',
      draft: true,
    }),
  });
  assert.equal(okRes.status, 200);
  const updated = (await okRes.json()) as { prUrl?: string; status: string };
  assert.equal(updated.prUrl, 'https://github.com/me/quokka/pull/188');
  assert.equal(updated.status, 'done');
  assert.equal(running.gate.list().length, 0, 'no asynchronous approval card is raised');

  const prCall = asked.find((a) => a[0] === 'pr' && a[1] === 'create');
  assert.ok(prCall);
  assert.ok(prCall.includes('--title=任务页支持内联确认创建 PR'));
  assert.ok(prCall.includes('--body=用户确认后的精简 PR 说明'));
  assert.ok(prCall.includes('--draft'));

  const auditRow = running.ledger.audit
    .list({})
    .find((row) => row.tool === 'github.create_pr' && row.taskId === task.id);
  assert.ok(auditRow);
  assert.equal(auditRow.actor, 'user');
  assert.equal(auditRow.decidedBy, 'user');
  assert.equal(auditRow.outcome, 'done');
});

test('searchIssues supports structured labels, extracts inline label qualifiers, and resolves renamed repos', async () => {
  const asked: string[][] = [];
  const run: RunGh = async (args) => {
    asked.push(args);
    // Simulate renamed repo: sst/opencode -> anomalyco/opencode
    if (args[0] === 'search' && args.includes('sst/opencode')) {
      throw new Error('Invalid search query "repo:sst/opencode state:open".');
    }
    if (args[0] === 'api' && args[1] === 'repos/sst/opencode') {
      return 'anomalyco/opencode\n';
    }
    if (args[0] === 'search' && args.includes('anomalyco/opencode')) {
      return JSON.stringify([
        {
          number: 99,
          title: 'Good first task',
          state: 'OPEN',
          repository: { nameWithOwner: 'anomalyco/opencode' },
          isPullRequest: false,
        },
      ]);
    }
    if (args[0] === 'search' && args.includes('ghost/missing')) {
      throw new Error('Invalid search query "repo:ghost/missing state:open".');
    }
    if (args[0] === 'api' && args[1] === 'repos/ghost/missing') {
      throw new Error('gh: Not Found (HTTP 404)');
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };

  // Inline `label:"good first issue"` is extracted to `--label`, and renamed repo auto-retries.
  const { items: found } = await searchIssues(
    run,
    {
      repository: 'sst/opencode',
      query: 'label:"good first issue" memory',
      labels: ['bug'],
    },
    redact,
  );
  assert.equal(found.length, 1);
  assert.equal(found[0]!.repository, 'anomalyco/opencode');
  const finalSearch = asked.at(-1)!;
  assert.ok(finalSearch.includes('--repo'));
  assert.ok(finalSearch.includes('anomalyco/opencode'));
  assert.ok(finalSearch.includes('--label'));
  assert.ok(finalSearch.includes('bug'));
  assert.ok(finalSearch.includes('good first issue'));
  assert.equal(finalSearch.at(-1), 'memory');

  // Non-existent repo throws a plain renamed/not-found UserError.
  await assert.rejects(
    searchIssues(run, { repository: 'ghost/missing' }, redact),
    /未找到仓库 ghost\/missing/,
  );
});

test('searchIssues says when the limit cut the list short, filters by date and gives merge dates', async () => {
  const asked: string[][] = [];
  const run: RunGh = async (args) => {
    asked.push(args);
    const asks = Number(args[args.indexOf('--limit') + 1]);
    return JSON.stringify(
      Array.from({ length: Math.min(asks, 37) }, (_, i) => ({
        number: i + 1,
        title: `PR ${i + 1}`,
        state: 'MERGED',
        mergedAt: '2026-12-08T09:00:00Z',
        closedAt: '2026-12-08T09:00:00Z',
      })),
    );
  };
  const base = { repository: 'me/quokka', kind: 'pr', state: 'merged' } as const;

  const cut = await searchIssues(run, { ...base, since: '2026-12-07', limit: 30 }, redact);
  assert.equal(cut.items.length, 30);
  assert.equal(cut.more, true);
  assert.equal(cut.items[0]!.mergedAt, '2026-12-08T09:00:00Z');
  assert.ok(asked.at(-1)!.includes('--search=merged:>=2026-12-07'));

  const whole = await searchIssues(run, { ...base, limit: 37 }, redact);
  assert.equal(whole.items.length, 37);
  assert.equal(whole.more, false);

  // Across repositories the same filter is a flag, and merged items are always pull requests.
  await searchIssues(
    run,
    {
      kind: 'all',
      owner: 'me',
      state: 'merged',
      since: '2026-12-07T00:00:00+08:00',
      until: '2026-12-13',
    },
    redact,
  );
  const args = asked.at(-1)!;
  assert.deepEqual(args.slice(0, 2), ['search', 'prs']);
  assert.equal(args[args.indexOf('--merged-at') + 1], '2026-12-07T00:00:00+08:00..2026-12-13');
  await assert.rejects(searchIssues(run, { ...base, since: 'last week' }, redact), /日期不对/);
});
