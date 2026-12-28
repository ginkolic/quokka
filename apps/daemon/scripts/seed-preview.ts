// Development-only script that populates a throwaway state directory with the demo state
// for manual checks and screenshots.
// Never called by the app itself, and refuses to touch the user's real state directory (~/.quokka).
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApprovalGate, type Operation } from '../src/approvals/gate.ts';
import type { ApprovalJudge } from '../src/approvals/judge.ts';
import { startDaemon, WORKER_KEY } from '../src/daemon.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { restrictSecrets } from '../src/platform/secrets-acl.ts';
import {
  defaultStateDir,
  ensureApiToken,
  ensureStopToken,
  statePaths,
} from '../src/platform/state.ts';
import { pluginKey } from '../src/plugins/host.ts';
import { BRIEF_SEEDED_KEY } from '../src/routines/store.ts';
import type { WorkerRuntime } from '../src/tasks/worker.ts';
import { seedMultiRepoPreview } from './seed-multi-repo.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export const PREVIEW_ENV_KEYS = ['QUOKKA_PREVIEW_STATE_DIR', 'QUOKKA_PREVIEW_DIR'] as const;

export interface SeedPreviewOptions {
  /** Target directory. When omitted, a fresh directory is created under os.tmpdir(). */
  stateDir?: string;
  /** Remove an existing throwaway directory before seeding. */
  reset?: boolean;
  /** Reference clock in ms (defaults to Date.now()). */
  now?: number;
}

export interface SeedPreviewSummary {
  stateDir: string;
  tasks: {
    ciFixId: string;
    researchId: string;
    total: number;
  };
  approvals: {
    pushId: string;
    commentId: string;
    total: number;
  };
  needsYouCount: number;
  routinesCount: number;
  autoAuditCount: number;
}

interface ParsedArgs {
  stateDir?: string;
  reset: boolean;
  serve: boolean;
  multiRepo: boolean;
  port: number;
  help: boolean;
  /** Fixed reference time for deterministic screenshots (ms since epoch). */
  now?: number;
}

/**
 * Shift this process's clock so it reads `start` now and keeps ticking from there. Used only by
 * `--serve --now` so the preview daemon and its seeded data agree on "today" in screenshot tests.
 */
export function installPreviewClock(start: number): void {
  const RealDate = Date;
  const offset = start - RealDate.now();
  const shifted = () => RealDate.now() + offset;
  class PreviewDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(shifted());
      else super(...(args as [string | number | Date]));
    }
    static override now(): number {
      return shifted();
    }
  }
  globalThis.Date = PreviewDate as DateConstructor;
}

function parseNow(value: string): number {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new Error(`Invalid --now time: ${value}`);
  return ms;
}

function normalizePath(p: string): string {
  const abs = resolve(p);
  let target = abs;
  try {
    target = realpathSync(abs);
  } catch {
    // Directory may not exist yet; canonicalize the deepest existing ancestor so symlinks are caught.
    let current = abs;
    const suffix: string[] = [];
    while (true) {
      const parent = dirname(current);
      if (parent === current) break;
      suffix.unshift(current.slice(parent.length).replace(/^[\\/]+/, ''));
      current = parent;
      if (existsSync(current)) {
        try {
          target = join(realpathSync(current), ...suffix);
        } catch {
          target = abs;
        }
        break;
      }
    }
  }
  return process.platform === 'win32' ? target.toLowerCase() : target;
}

function isSameOrInside(candidate: string, ancestor: string): boolean {
  const rel = relative(ancestor, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Guard against ever writing preview data into the user's real state directory (~/.quokka),
 * its subdirectories, the home directory itself, or a filesystem root.
 */
export function assertSafePreviewDir(
  candidate: string,
  realDefaultDir: string = defaultStateDir(),
): string {
  const trimmed = candidate.trim();
  if (!trimmed) throw new Error('Preview state directory cannot be empty.');
  const resolved = resolve(trimmed);
  const normCandidate = normalizePath(resolved);
  const normDefault = normalizePath(realDefaultDir);
  const normHome = normalizePath(homedir());
  const normRoot = normalizePath(parse(resolved).root);

  if (isSameOrInside(normCandidate, normDefault)) {
    throw new Error(
      `Refusing to seed into the real Quokka state directory (${realDefaultDir}). Pass a throwaway directory via --state or QUOKKA_PREVIEW_STATE_DIR.`,
    );
  }
  if (normCandidate === normHome || normCandidate === normRoot) {
    throw new Error(`Refusing to use "${resolved}" as a throwaway preview directory.`);
  }
  return resolved;
}

/** Resolve the preview state directory from CLI argument, env var, or a fresh temp directory. */
export function resolvePreviewStateDir(
  explicitDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = PREVIEW_ENV_KEYS.map((key) => env[key]?.trim()).find(Boolean);
  const chosen = explicitDir?.trim() || fromEnv;
  if (chosen) return assertSafePreviewDir(chosen);
  return assertSafePreviewDir(mkdtempSync(join(tmpdir(), 'quokka-preview-')));
}

function previewJudge(): ApprovalJudge {
  return {
    ready: () => true,
    judge: async () => ({ fits: false, reason: '会离开工作区' }),
  };
}

function previewWorkerRuntime(name: string): WorkerRuntime {
  const isCodex = name === 'codex';
  const hasApprovals = name === 'codex' || name === 'agy' || name === 'claude';
  return {
    name,
    isolation: isCodex ? 'workspace-sandbox' : 'host',
    writeGuard: isCodex ? 'enforced' : 'detect',
    ...(hasApprovals
      ? {
          approvalModes: () => [
            { id: 'ask', label: '每次先问', description: '越出工作区或执行命令前先确认' },
            { id: 'auto', label: '自动', description: '工作区内自动执行，敏感动作先确认' },
          ],
          defaultApprovalMode: 'auto',
        }
      : {}),
    unavailable: () => undefined,
    run: async () => ({
      stopReason: 'end_turn',
      text: `Preview worker (${name}) does not execute commands.`,
    }),
  };
}

/**
 * Clamp an offset-in-minutes earlier today so timestamps always stay inside the current local
 * calendar day, even when the script runs just after midnight.
 */
function todayTimestamp(
  now: number,
  startOfToday: number,
  minutesAgo: number,
  index: number,
): number {
  const desired = now - minutesAgo * MINUTE;
  if (desired >= startOfToday + 1_000) return desired;
  const available = Math.max(now - startOfToday - 2_000, 0);
  const step = Math.floor(available / 20);
  return startOfToday + 1_000 + Math.min(index * Math.max(step, 1), available);
}

/**
 * Raise a waiting approval through the real ApprovalGate and resolve as soon as its card is
 * persisted in the ledger. The pending promise stays open without timers so seed-only exits
 * cleanly, while `--serve` remains interactive if the user answers the card.
 */
async function raiseWaitingApproval(
  gate: ApprovalGate,
  op: Operation,
  onSettled?: (approved: boolean) => void,
): Promise<string> {
  let resolveId!: (id: string) => void;
  const asked = new Promise<string>((resolvePromise) => {
    resolveId = resolvePromise;
  });
  const pending = gate.request(op, {
    watched: true,
    onAsk: (id) => resolveId(id),
  });
  void pending.then(
    (outcome) => {
      if (outcome.run) {
        gate.settle(outcome.auditId, 'done');
        onSettled?.(true);
      } else {
        onSettled?.(false);
      }
    },
    () => {
      // Ledger closed in seed-only mode or preview daemon stopped.
    },
  );
  return asked;
}

/**
 * Populate an open ledger + approval gate using the daemon's own stores.
 * Called both by seed-only mode and by `--serve` after `startDaemon()` finishes startup recovery.
 */
export async function seedPreviewData(
  ledger: Ledger,
  gate: ApprovalGate,
  options: { now?: number } = {},
): Promise<SeedPreviewSummary> {
  const now = options.now ?? Date.now();
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const startOfToday = midnight.getTime();
  const atToday = (minutesAgo: number, index: number) =>
    todayTimestamp(now, startOfToday, minutesAgo, index);

  // Settings: Auto approval mode, GitHub + Web plugins on, Codex as default worker, brief seeded.
  ledger.setSetting(BRIEF_SEEDED_KEY, '1');
  ledger.setSetting(pluginKey('github'), 'on');
  ledger.setSetting(pluginKey('web'), 'on');
  ledger.setSetting(WORKER_KEY, 'codex');
  if (gate.autoAvailable()) gate.setMode('auto');

  const CI_REPLY =
    '失败来自日期库升级后的时区变化。我把测试固定到了 UTC，并更新了两处快照，本地全部通过。';

  // 1. Task: "修复 #123 的 CI 失败" — waiting on push approval.
  const ciStarted = atToday(8, 12);
  const ciTask = ledger.tasks.create(
    {
      title: '修复 #123 的 CI 失败',
      goal: '修一下 #123 的 CI',
      intent: '修一下 #123 的 CI',
      runtime: 'codex',
      repository: 'acme/web',
      repoName: 'acme/web',
      base: 'main',
    },
    ciStarted,
  );
  ledger.tasks.startTurn(ciTask.id, '修一下 #123 的 CI', {}, ciStarted);
  ledger.tasks.step(
    ciTask.id,
    {
      externalId: 'ci-step-1',
      kind: 'tool',
      title: '读取 #123 的 CI 日志',
      status: 'done',
      detail: 'src/date.test.ts: 2 failed (UTC timezone mismatch in CI)',
      turn: 1,
    },
    atToday(7, 13),
  );
  ledger.tasks.step(
    ciTask.id,
    {
      externalId: 'ci-step-2',
      kind: 'tool',
      title: '在本地复现失败',
      status: 'done',
      detail: 'TZ=UTC pnpm test date — reproduced 2 failing snapshots',
      turn: 1,
    },
    atToday(6, 14),
  );
  ledger.tasks.step(
    ciTask.id,
    {
      externalId: 'ci-step-3',
      kind: 'tool',
      title: '把测试固定到 UTC，更新快照',
      status: 'done',
      detail: 'Updated src/date.test.ts and 2 snapshot files',
      turn: 1,
    },
    atToday(4, 15),
  );
  ledger.tasks.step(
    ciTask.id,
    {
      externalId: 'ci-step-4',
      kind: 'tool',
      title: '运行全部测试',
      status: 'done',
      detail: 'pnpm test — 48 passed, 0 failed',
      turn: 1,
    },
    atToday(2, 16),
  );
  // A real task saves its reply before it asks to push.
  ledger.tasks.finishTurn(ciTask.id, 1, CI_REPLY, atToday(1, 17));
  ledger.tasks.update(
    ciTask.id,
    {
      status: 'waiting',
      branch: 'fix-ci',
      currentStep: '等待批准推送分支',
      summary: CI_REPLY,
      startedAt: ciStarted,
      durationMs: Math.max(now - ciStarted, 0),
      pushState: 'pending',
      unpushedCommits: 1,
      workspaceState: 'active',
    },
    atToday(1, 17),
  );

  const pushApprovalId = await raiseWaitingApproval(
    gate,
    {
      taskId: ciTask.id,
      runtime: 'codex',
      actor: 'worker:codex',
      tool: 'git.push',
      effect: 'external-write',
      reversible: true,
      confirmFloor: false,
      what: '推送分支 fix-ci 到 origin',
      where: 'acme/web',
      why: '会离开工作区',
      preview: [
        'git push origin fix-ci',
        '',
        '7f3c2a1 把测试固定到 UTC，更新快照',
        '',
        'src/date.test.ts            | 24 ++++++++++++++++--------',
        'src/__snapshots__/date.snap | 18 ++++++++++++------',
        'package.json                | 11 +++++++----',
        '3 files changed, 35 insertions(+), 18 deletions(-)',
      ].join('\n'),
      intent: '修一下 #123 的 CI',
      readOutside: true,
    },
    (approved) => {
      ledger.tasks.update(ciTask.id, {
        status: 'done',
        currentStep: null,
        pushState: approved ? 'pushed' : 'unpushed',
        unpushedCommits: approved ? 0 : 1,
      });
    },
  );

  // 2. Task: "调研三种本地向量数据库" — running with 3 steps and structured #111 research state
  // matching TaskResearch / PhoneTaskResearch boards.
  const researchStarted = atToday(3, 15);
  const researchGoal = '比较三种本地向量数据库：安装难度、性能、Node.js 支持，最后给个建议。';
  const researchTask = ledger.tasks.create(
    {
      title: '调研三种本地向量数据库',
      goal: researchGoal,
      intent: '调研三种本地向量数据库',
      runtime: 'pi',
      repository: '',
    },
    researchStarted,
  );
  ledger.tasks.startTurn(researchTask.id, researchGoal, {}, researchStarted);
  ledger.tasks.step(
    researchTask.id,
    {
      externalId: 'research-step-1',
      kind: 'message',
      title: '定下三个候选',
      status: 'done',
      detail: 'sqlite-vec、LanceDB、Chroma',
      turn: 1,
    },
    atToday(3, 16),
  );
  ledger.tasks.step(
    researchTask.id,
    {
      externalId: 'research-step-2',
      kind: 'tool',
      title: '读完 LanceDB 和 Chroma 的文档',
      status: 'done',
      detail: '整理了嵌入模式、持久化与部署方式说明',
      turn: 1,
    },
    atToday(2, 17),
  );
  ledger.tasks.step(
    researchTask.id,
    {
      externalId: 'research-step-3',
      kind: 'tool',
      title: '正在读 sqlite-vec 的文档',
      status: 'running',
      detail: '查看 KNN 查询限制与本地扩展加载方式',
      turn: 1,
    },
    atToday(1, 18),
  );
  const researchUpdatedAt = atToday(1, 18);
  ledger.tasks.update(
    researchTask.id,
    {
      status: 'running',
      currentStep: '正在读 sqlite-vec 的文档',
      startedAt: researchStarted,
      workspaceState: 'active',
    },
    researchUpdatedAt,
  );
  ledger.tasks.setResearch(
    researchTask.id,
    {
      plan: [
        { text: '定下三个候选', detail: 'sqlite-vec、LanceDB、Chroma', status: 'done' },
        { text: '读完 LanceDB 和 Chroma 的文档', status: 'done' },
        { text: '正在读 sqlite-vec 的文档', status: 'current' },
        { text: '用同一组 1 万条向量测写入和查询', status: 'planned' },
        { text: '写对比和建议', status: 'planned' },
      ],
      findings: [
        'LanceDB 嵌入在进程里，不用另起服务；数据按列存在磁盘上，内存占用低。',
        'Chroma 上手最快，但要持久化时默认得起一个服务进程。',
      ],
      caveat: '还没测性能，最后的建议以报告为准。',
      sources: [
        {
          ref: 'lancedb.github.io',
          url: 'https://lancedb.github.io/lancedb/basic/',
          kind: 'doc',
          note: '快速上手',
          status: 'done',
        },
        {
          ref: 'docs.trychroma.com',
          url: 'https://docs.trychroma.com/deployment',
          kind: 'doc',
          note: '部署方式',
          status: 'done',
        },
        {
          ref: 'github.com/asg017/sqlite-vec',
          url: 'https://github.com/asg017/sqlite-vec',
          kind: 'readme',
          status: 'partial',
        },
      ],
      updatedAt: new Date(researchUpdatedAt).toISOString(),
    },
    [
      {
        ref: 'lancedb.github.io',
        isLocal: false,
        url: 'https://lancedb.github.io/lancedb/basic/',
      },
      {
        ref: 'docs.trychroma.com',
        isLocal: false,
        url: 'https://docs.trychroma.com/deployment',
      },
      {
        ref: 'github.com/asg017/sqlite-vec',
        isLocal: false,
        url: 'https://github.com/asg017/sqlite-vec',
      },
    ],
    true,
    researchUpdatedAt,
  );

  // 3. Earlier tasks (done, failed, stopped) for the Tasks list and Task detail states.
  const doneStarted = atToday(95, 2);
  const doneTask = ledger.tasks.create(
    {
      title: '给登录页补上键盘导航测试',
      goal: '给登录表单补齐 Tab 与 Enter 键盘导航测试',
      runtime: 'codex',
      repository: 'acme/web',
      repoName: 'acme/web',
      base: 'main',
    },
    doneStarted,
  );
  ledger.tasks.startTurn(doneTask.id, '给登录表单补齐 Tab 与 Enter 键盘导航测试', {}, doneStarted);
  ledger.tasks.step(
    doneTask.id,
    {
      externalId: 'done-step-1',
      kind: 'tool',
      title: '编写登录页键盘导航用例',
      status: 'done',
      turn: 1,
    },
    atToday(90, 3),
  );
  ledger.tasks.step(
    doneTask.id,
    {
      externalId: 'done-step-2',
      kind: 'tool',
      title: '运行 Playwright 测试套件',
      status: 'done',
      detail: '8 passed',
      turn: 1,
    },
    atToday(85, 4),
  );
  ledger.tasks.finishTurn(
    doneTask.id,
    1,
    '补齐了登录表单和错误提示的 Tab/Enter 键盘测试，8 条新增用例全部通过。',
    atToday(84, 4),
  );
  ledger.tasks.update(
    doneTask.id,
    {
      status: 'done',
      branch: 'quokka/login-kbd',
      currentStep: null,
      summary: '补齐了登录表单和错误提示的 Tab/Enter 键盘测试，8 条新增用例全部通过。',
      startedAt: doneStarted,
      durationMs: 11 * MINUTE,
      pushState: 'unpushed',
      unpushedCommits: 2,
      workspaceState: 'kept-unpushed',
    },
    atToday(84, 4),
  );

  const failedStarted = atToday(72, 5);
  const failedTask = ledger.tasks.create(
    {
      title: '升级依赖到最新小版本',
      goal: '将依赖升级到最新小版本并跑通测试',
      runtime: 'codex',
      repository: 'acme/web',
      repoName: 'acme/web',
      base: 'main',
    },
    failedStarted,
  );
  ledger.tasks.startTurn(failedTask.id, '将依赖升级到最新小版本并跑通测试', {}, failedStarted);
  ledger.tasks.step(
    failedTask.id,
    {
      externalId: 'failed-step-1',
      kind: 'tool',
      title: '安装依赖',
      status: 'failed',
      detail: 'ETIMEDOUT registry.npmjs.org',
      turn: 1,
    },
    atToday(68, 6),
  );
  ledger.tasks.update(
    failedTask.id,
    {
      status: 'failed',
      branch: 'quokka/bump-deps',
      currentStep: null,
      error: '安装依赖时网络连接超时，未修改锁文件。',
      startedAt: failedStarted,
      durationMs: 4 * MINUTE,
      workspaceState: 'cleaned',
    },
    atToday(68, 6),
  );

  const stoppedStarted = atToday(54, 7);
  const stoppedTask = ledger.tasks.create(
    {
      title: '把截图批量转成 WebP',
      goal: '将目录中的 PNG 截图批量转为 WebP 格式',
      runtime: 'codex',
      repository: '',
    },
    stoppedStarted,
  );
  ledger.tasks.startTurn(
    stoppedTask.id,
    '将目录中的 PNG 截图批量转为 WebP 格式',
    {},
    stoppedStarted,
  );
  ledger.tasks.step(
    stoppedTask.id,
    {
      externalId: 'stopped-step-1',
      kind: 'tool',
      title: '已转换 40 张截图到 webp/',
      status: 'done',
      turn: 1,
    },
    atToday(50, 8),
  );
  ledger.tasks.update(
    stoppedTask.id,
    {
      status: 'stopped',
      currentStep: null,
      summary: '已转换 40 张截图到 webp/，原图未改动。',
      startedAt: stoppedStarted,
      durationMs: 4 * MINUTE,
      workspaceState: 'kept-dirty',
    },
    atToday(50, 8),
  );

  // 4. Confirm-floor editable approval card: comment on #118.
  const commentApprovalId = await raiseWaitingApproval(gate, {
    taskId: 'assistant',
    runtime: 'assistant',
    actor: 'assistant',
    tool: 'github.comment',
    effect: 'public',
    reversible: false,
    confirmFloor: true,
    edit: { maxLength: 10_000 },
    what: '在 #118 发表评论',
    where: 'acme/web',
    why: '以你的身份公开发布',
    preview: '谢谢反馈。这个问题在 v2.3 已经修复，升级后应该不会再出现。',
    replyTo: {
      text: '升级到 v2.3 以后还会出现吗？',
      url: 'https://github.com/acme/web/issues/118',
    },
  });

  // 5. Event items in Needs you (CI failure, PR review requests, mentions/assignments).
  const eventItems = [
    {
      id: 'github:ci:acme/web:main',
      kind: 'event' as const,
      rank: 1,
      title: 'main 的 CI 失败：build-and-test',
      why: 'acme/web · build-and-test',
      createdAt: new Date(atToday(12, 11)).toISOString(),
      source: 'github',
      repository: 'acme/web',
      action: 'fix-ci' as const,
      url: 'https://github.com/acme/web/actions',
    },
    {
      id: 'github:pr:acme/web:142',
      kind: 'event' as const,
      rank: 2,
      title: '重构会话缓存，减少重复请求',
      why: '请求你评审 · acme/web #142',
      createdAt: new Date(atToday(18, 10)).toISOString(),
      source: 'github',
      repository: 'acme/web',
      url: 'https://github.com/acme/web/pull/142',
    },
    {
      id: 'github:issue:acme/web:131',
      kind: 'event' as const,
      rank: 2,
      title: '#131 登录后偶尔跳回首页',
      why: '提到了你 · acme/web #131',
      createdAt: new Date(atToday(32, 9)).toISOString(),
      source: 'github',
      repository: 'acme/web',
      url: 'https://github.com/acme/web/issues/131',
    },
    {
      id: 'github:issue:acme/web:140',
      kind: 'event' as const,
      rank: 2,
      title: '#140 窄屏下登录按钮错位',
      why: '指派给你 · acme/web #140',
      createdAt: new Date(atToday(46, 8)).toISOString(),
      source: 'github',
      repository: 'acme/web',
      url: 'https://github.com/acme/web/issues/140',
    },
    {
      id: 'github:pr:acme/web:145',
      kind: 'event' as const,
      rank: 2,
      title: '更新贡献指南',
      why: '请求你评审 · acme/web #145',
      createdAt: new Date(atToday(60, 7)).toISOString(),
      source: 'github',
      repository: 'acme/web',
      url: 'https://github.com/acme/web/pull/145',
    },
  ];
  for (const item of eventItems) {
    ledger.needsYou.put(item, Date.parse(item.createdAt));
  }

  // 6. Routines: GitHub 趋势, 每日简报, 依赖巡检, 安全公告 (failed), plus reminder & paused.
  const trend = ledger.routines.create(
    {
      title: 'GitHub 趋势',
      kind: 'check',
      schedule: { type: 'daily', time: '08:30', weekdays: false },
      text: '每天看一眼 GitHub 热门榜单，有和本地 AI 工具相关的新项目就总结给我',
    },
    now - 7 * DAY,
  );
  ledger.routines.ran(
    trend.id,
    {
      status: 'done',
      result:
        'minimind 进了前十，其余名次没怎么变\n\nminimind 12 → 8，日增 683。来源：github.com/trending',
    },
    atToday(35, 9) - DAY,
  );
  ledger.routines.ran(
    trend.id,
    {
      status: 'done',
      result: [
        '榜单没有新面孔，diagram-design 一天升了 5 位',
        '',
        '## 和昨天比，名次变了的',
        '',
        '| 项目 | 名次 | 日增 |',
        '| --- | --- | ---: |',
        '| diagram-design | 升 5 位 | 多了 208 |',
        '| minimind | 升 1 位 | 683 → 696 |',
        '| app-store-compliance | 回到第 10 | −176 → 569 |',
        '| last30days-skill | 跌到第 7 | 少了 14 |',
        '| CLI-Anything | 7 → 9 | 724 → 617 |',
        '| stitch-skills | 10 → 12 | 571 → 468 |',
        '',
        '### 其余项目和来源',
        '',
        'autoclip 日增 737 → 796，名次不变。AFFiNE 日增 535 → 489，继续缓慢下滑。opensre、cursor/plugins 与昨天几乎一致。传统基础软件 nginx、openvino 仍在底部，日增 145–165。来源：github.com/trending',
      ].join('\n'),
    },
    atToday(35, 9),
  );

  const brief = ledger.routines.create(
    {
      title: '每日简报',
      kind: 'brief',
      schedule: { type: 'daily', time: '09:00', weekdays: true },
      text: '汇总今天完成的任务、失败的例行和待决定的事项',
      confirmed: true,
    },
    now - 14 * DAY,
  );
  ledger.routines.ran(
    brief.id,
    { status: 'done', result: '完成 2 个任务，没有失败；1 个分支推送待批准。' },
    atToday(25, 10),
  );

  const deps = ledger.routines.create(
    {
      title: '依赖巡检',
      kind: 'check',
      schedule: { type: 'every', minutes: 480 },
      text: '检查 acme/web 主要依赖是否有安全补丁或小版本更新',
      quietWhenOk: true,
    },
    now - 10 * DAY,
  );
  ledger.routines.ran(
    deps.id,
    { status: 'done', result: '没有变化。', quiet: true },
    atToday(45, 8),
  );

  const security = ledger.routines.create(
    {
      title: '安全公告',
      kind: 'check',
      schedule: { type: 'daily', time: '08:00', weekdays: false },
      text: '检查 Node.js 和主要依赖的最新安全公告',
    },
    now - 12 * DAY,
  );
  ledger.routines.ran(
    security.id,
    { status: 'failed', result: '网络连接中断，未能获取安全公告源。' },
    atToday(55, 7),
  );

  ledger.routines.create(
    {
      title: '提交周报',
      kind: 'reminder',
      schedule: { type: 'once', at: new Date(now + 3 * DAY).toISOString() },
      text: '整理本周进度并提交周报',
    },
    now - DAY,
  );

  const disk = ledger.routines.create(
    {
      title: '检查磁盘空间',
      kind: 'check',
      schedule: { type: 'daily', time: '21:00', weekdays: false },
      text: '检查工作区占用是否超过 20 GB',
    },
    now - 20 * DAY,
  );
  ledger.routines.update(disk.id, { enabled: false }, now - 2 * DAY);

  // 7. Today's audit entries: 14 auto-allowed steps grouped across CI task (9), chat (3), research (2).
  const autoAuditEntries = [
    // 9 steps for 修复 #123 的 CI 失败
    {
      taskId: ciTask.id,
      actor: 'worker:codex',
      tool: 'fs.read',
      effect: 'read-only' as const,
      what: '读取 src/date.test.ts',
      target: 'acme/web',
      decidedBy: 'mode' as const,
      minutesAgo: 8,
    },
    {
      taskId: ciTask.id,
      actor: 'worker:codex',
      tool: 'fs.read',
      effect: 'read-only' as const,
      what: '读取 src/date.ts',
      target: 'acme/web',
      decidedBy: 'mode' as const,
      minutesAgo: 8,
    },
    {
      taskId: ciTask.id,
      actor: 'worker:codex',
      tool: 'fs.read',
      effect: 'read-only' as const,
      what: '读取 package.json',
      target: 'acme/web',
      decidedBy: 'mode' as const,
      minutesAgo: 7,
    },
    {
      taskId: ciTask.id,
      actor: 'worker:codex',
      tool: 'shell.exec',
      effect: 'local-write' as const,
      what: '运行 pnpm test date',
      target: 'acme/web',
      decidedBy: 'approval-model' as const,
      minutesAgo: 6,
    },
    {
      taskId: ciTask.id,
      actor: 'worker:codex',
      tool: 'fs.write',
      effect: 'local-write' as const,
      what: '修改 src/date.test.ts',
      target: 'acme/web',
      decidedBy: 'mode' as const,
      minutesAgo: 5,
    },
    {
      taskId: ciTask.id,
      actor: 'worker:codex',
      tool: 'fs.write',
      effect: 'local-write' as const,
      what: '更新 src/__snapshots__/date.snap',
      target: 'acme/web',
      decidedBy: 'mode' as const,
      minutesAgo: 5,
    },
    {
      taskId: ciTask.id,
      actor: 'worker:codex',
      tool: 'fs.write',
      effect: 'local-write' as const,
      what: '更新 package.json 测试脚本',
      target: 'acme/web',
      decidedBy: 'mode' as const,
      minutesAgo: 4,
    },
    {
      taskId: ciTask.id,
      actor: 'worker:codex',
      tool: 'shell.exec',
      effect: 'local-write' as const,
      what: '运行 pnpm test',
      target: 'acme/web',
      decidedBy: 'approval-model' as const,
      minutesAgo: 3,
    },
    {
      taskId: ciTask.id,
      actor: 'worker:codex',
      tool: 'git.status',
      effect: 'read-only' as const,
      what: '检查工作区改动',
      target: 'acme/web',
      decidedBy: 'mode' as const,
      minutesAgo: 2,
    },
    // 3 steps for 对话：向量数据库
    {
      taskId: 'assistant',
      actor: 'assistant',
      tool: 'web.fetch',
      effect: 'read-only' as const,
      what: '读取 Qdrant 本地模式文档',
      target: 'qdrant.tech',
      decidedBy: 'approval-model' as const,
      minutesAgo: 5,
    },
    {
      taskId: 'assistant',
      actor: 'assistant',
      tool: 'web.fetch',
      effect: 'read-only' as const,
      what: '读取 LanceDB 嵌入模式文档',
      target: 'lancedb.com',
      decidedBy: 'approval-model' as const,
      minutesAgo: 4,
    },
    {
      taskId: 'assistant',
      actor: 'assistant',
      tool: 'web.fetch',
      effect: 'read-only' as const,
      what: '读取 sqlite-vec 文档',
      target: 'alexgarcia.xyz',
      decidedBy: 'approval-model' as const,
      minutesAgo: 4,
    },
    // 2 steps for 调研三种本地向量数据库
    {
      taskId: researchTask.id,
      actor: 'worker:pi',
      tool: 'fs.read',
      effect: 'read-only' as const,
      what: '读了 3 份下载的文档',
      target: 'workspace',
      decidedBy: 'mode' as const,
      minutesAgo: 2,
    },
    {
      taskId: researchTask.id,
      actor: 'worker:pi',
      tool: 'fs.write',
      effect: 'local-write' as const,
      what: '写了 notes/vector-db.md',
      target: 'workspace',
      decidedBy: 'mode' as const,
      minutesAgo: 1,
    },
  ];

  for (let i = 0; i < autoAuditEntries.length; i++) {
    const entry = autoAuditEntries[i]!;
    const ts = atToday(entry.minutesAgo, i + 1);
    const id = ledger.audit.record(
      {
        taskId: entry.taskId,
        actor: entry.actor,
        tool: entry.tool,
        effect: entry.effect,
        what: entry.what,
        target: entry.target,
        decision: 'allowed',
        decidedBy: entry.decidedBy,
      },
      ts,
    );
    ledger.audit.settle(id, 'done', undefined, ts + 500);
  }

  // 8. Conversation history: vector DB Q&A linking to the research task. Routine results are not
  // part of it (PRODUCT 3.3).
  const questionText = '帮我看看本地向量数据库选哪个比较省心，比如 sqlite-vec、LanceDB、Qdrant。';
  ledger.chat.append(
    {
      role: 'user',
      body: { role: 'user', content: questionText },
      text: questionText,
    },
    atToday(4, 14),
  );
  const answerText =
    '先用 sqlite-vec，涨到几十万条再换 LanceDB。我已经开了一个调研任务继续对比三者的索引限制和部署成本。';
  ledger.chat.append(
    {
      role: 'assistant',
      body: { role: 'assistant', content: answerText },
      text: answerText,
      taskIds: [researchTask.id],
    },
    atToday(3, 15),
  );

  // 9. Local token usage records across the last 7 days (tasks, assistant, background, and one unreported ACP run).
  ledger.usage.record({
    at: atToday(3, 15),
    source: 'assistant',
    runtime: 'assistant',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    reported: true,
    input: 28_400,
    cacheRead: 86_200,
    cacheWrite: 4_200,
    output: 9_600,
    calls: 6,
  });
  ledger.usage.record({
    at: atToday(2, 30),
    source: 'task',
    runtime: 'codex',
    model: 'gpt-5.3-codex',
    taskId: ciTask.id,
    turnNum: 1,
    reported: true,
    input: 42_600,
    cacheRead: 168_400,
    output: 14_800,
    calls: 5,
  });
  ledger.usage.record({
    at: atToday(1, 45),
    source: 'task',
    runtime: 'builtin',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    taskId: researchTask.id,
    turnNum: 1,
    reported: true,
    input: 31_200,
    cacheRead: 94_600,
    cacheWrite: 2_800,
    output: 11_400,
    calls: 4,
  });
  ledger.usage.record({
    at: atToday(1, 10),
    source: 'approval-judge',
    runtime: 'assistant',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    reported: true,
    input: 8_400,
    cacheRead: 12_000,
    output: 1_200,
    calls: 12,
  });
  ledger.usage.record({
    at: now - 1 * DAY - 2 * 60 * MINUTE,
    source: 'dreaming',
    runtime: 'assistant',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    reported: true,
    input: 18_600,
    cacheRead: 24_200,
    output: 5_800,
    calls: 2,
  });
  ledger.usage.record({
    at: now - 2 * DAY - 3 * 60 * MINUTE,
    source: 'routine-check',
    runtime: 'assistant',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    reported: true,
    input: 22_000,
    cacheRead: 46_000,
    output: 6_200,
    calls: 6,
  });
  ledger.usage.record({
    at: now - 3 * DAY - 4 * 60 * MINUTE,
    source: 'assistant',
    runtime: 'assistant',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    reported: true,
    input: 52_000,
    cacheRead: 184_000,
    output: 18_400,
    calls: 14,
  });
  ledger.usage.record({
    at: now - 4 * DAY - 1 * 60 * MINUTE,
    source: 'task',
    runtime: 'codex',
    model: 'gpt-5.3-codex',
    taskId: ciTask.id,
    turnNum: 1,
    reported: true,
    input: 19_500,
    cacheRead: 66_400,
    output: 6_700,
    calls: 3,
  });
  ledger.usage.record({
    at: now - 5 * DAY - 2 * 60 * MINUTE,
    source: 'epoch-summary',
    runtime: 'assistant',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    reported: true,
    input: 12_400,
    cacheRead: 0,
    output: 3_800,
    calls: 3,
  });
  ledger.usage.record({
    at: now - 1 * DAY - 5 * 60 * MINUTE,
    source: 'task',
    runtime: 'agy',
    reported: false,
  });

  return {
    stateDir: '',
    tasks: {
      ciFixId: ciTask.id,
      researchId: researchTask.id,
      total: ledger.tasks.list().length,
    },
    approvals: {
      pushId: pushApprovalId,
      commentId: commentApprovalId,
      total: gate.list().length,
    },
    needsYouCount: ledger.needsYou.list().length,
    routinesCount: ledger.routines.list().length,
    autoAuditCount: ledger.audit.list({ filter: 'auto' }).length,
  };
}

/** Create and populate a throwaway state directory on disk without starting an HTTP server. */
export async function seedPreviewState(
  options: SeedPreviewOptions = {},
): Promise<SeedPreviewSummary> {
  const dir = resolvePreviewStateDir(options.stateDir);
  const paths = statePaths(dir);
  if (existsSync(paths.ledger)) {
    if (!options.reset) {
      throw new Error(
        `Preview directory already contains a ledger (${paths.ledger}). Pass --reset or choose a fresh directory.`,
      );
    }
    rmSync(paths.root, { recursive: true, force: true });
  }
  mkdirSync(paths.root, { recursive: true });
  restrictSecrets(paths.secrets);
  ensureStopToken(paths);
  ensureApiToken(paths);

  const ledger = Ledger.open(paths.ledger);
  try {
    const gate = new ApprovalGate(ledger, { judge: previewJudge() });
    const summary = await seedPreviewData(ledger, gate, {
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
    return { ...summary, stateDir: paths.root };
  } finally {
    ledger.close();
  }
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let stateDir: string | undefined;
  let reset = false;
  let serve = false;
  let port = 4747;
  let help = false;
  let now: number | undefined;
  let multiRepo = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--reset') {
      reset = true;
    } else if (arg === '--serve') {
      serve = true;
    } else if (arg === '--multi-repo') {
      multiRepo = true;
    } else if (arg === '--state' || arg === '--dir') {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} requires a directory path.`);
      stateDir = value;
    } else if (arg.startsWith('--state=')) {
      stateDir = arg.slice('--state='.length);
    } else if (arg.startsWith('--dir=')) {
      stateDir = arg.slice('--dir='.length);
    } else if (arg === '--port') {
      const value = argv[++i];
      if (!value) throw new Error('--port requires a port number.');
      port = Number(value);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`Invalid port: ${value}`);
      }
    } else if (arg.startsWith('--port=')) {
      const value = arg.slice('--port='.length);
      port = Number(value);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`Invalid port: ${value}`);
      }
    } else if (arg === '--now') {
      const value = argv[++i];
      if (!value) throw new Error('--now requires an ISO time.');
      now = parseNow(value);
    } else if (arg.startsWith('--now=')) {
      now = parseNow(arg.slice('--now='.length));
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!stateDir) {
      stateDir = arg;
    } else {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
  }

  return {
    ...(stateDir !== undefined ? { stateDir } : {}),
    ...(now !== undefined ? { now } : {}),
    reset,
    serve,
    multiRepo,
    port,
    help,
  };
}

function printUsage(): void {
  console.log(
    [
      'Usage: node apps/daemon/scripts/seed-preview.ts [options] [state-dir]',
      '',
      'Populates a throwaway Quokka state directory with demo data for redesign previews.',
      'Never writes into ~/.quokka (defaultStateDir).',
      '',
      'Options:',
      '  --state <dir>  Throwaway state directory (or set QUOKKA_PREVIEW_STATE_DIR).',
      '                 Defaults to a fresh directory under the OS temp folder.',
      '  --reset        Replace an existing preview directory before seeding.',
      '  --serve        Start a local preview daemon against the seeded directory so',
      '                 waiting approvals and running tasks stay live over HTTP/SSE.',
      '  --port <num>   Port for --serve (default: 4747).',
      '  --now <iso>    Seed and run as if it were this time (for screenshot tests).',
      '  --multi-repo   With --serve, also seed projects and a task on several repositories.',
      '  -h, --help     Show this help.',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }

  if (!args.serve) {
    const summary = await seedPreviewState({
      ...(args.stateDir !== undefined ? { stateDir: args.stateDir } : {}),
      ...(args.now !== undefined ? { now: args.now } : {}),
      reset: args.reset,
    });
    console.log(`Seeded preview state: ${summary.stateDir}`);
    console.log(
      `  tasks: ${summary.tasks.total}, waiting approvals: ${summary.approvals.total}, needs-you: ${summary.needsYouCount}, routines: ${summary.routinesCount}, today auto-allowed audit: ${summary.autoAuditCount}`,
    );
    return;
  }

  if (args.now !== undefined) installPreviewClock(args.now);
  const dir = resolvePreviewStateDir(args.stateDir);
  const paths = statePaths(dir);
  if (existsSync(paths.ledger)) {
    if (!args.reset) {
      throw new Error(
        `Preview directory already contains a ledger (${paths.ledger}). Pass --reset or choose a fresh directory.`,
      );
    }
    rmSync(paths.root, { recursive: true, force: true });
  }
  mkdirSync(paths.root, { recursive: true });

  const daemon = await startDaemon({
    stateDir: paths.root,
    port: args.port,
    createBrief: false,
    pluginsOn: ['github', 'web'],
    github: { poll: false, run: async () => '' },
    judge: previewJudge(),
    skills: { externalDirs: [] },
    runtimes: {
      codex: previewWorkerRuntime('codex'),
      pi: previewWorkerRuntime('pi'),
      agy: previewWorkerRuntime('agy'),
    },
    defaultRuntime: 'codex',
  });

  const summary = await seedPreviewData(daemon.ledger, daemon.gate, {
    ...(args.now !== undefined ? { now: args.now } : {}),
  });
  if (args.multiRepo)
    await seedMultiRepoPreview(daemon.ledger, daemon.gate, paths.root, args.now ?? Date.now());
  console.log(`Preview daemon listening at ${daemon.url}`);
  console.log(`Sign-in URL: ${daemon.signInUrl()}`);
  console.log(`State dir: ${paths.root}`);
  console.log(
    `Seeded: ${summary.tasks.total} tasks, ${summary.approvals.total} waiting approvals, ${summary.needsYouCount} needs-you items, ${summary.routinesCount} routines, ${summary.autoAuditCount} today auto-allowed audit entries.`,
  );

  const shutdown = () => {
    void daemon.stop();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  await daemon.stopped;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const entry = resolve(process.argv[1]);
  const self = fileURLToPath(import.meta.url);
  return process.platform === 'win32' ? entry.toLowerCase() === self.toLowerCase() : entry === self;
})();

if (isMain) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
