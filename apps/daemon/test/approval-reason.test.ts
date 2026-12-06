// Tests for #183: machine-readable approval reason codes, sanitization, worker internal
// permission reason accuracy, proposal lifecycle audit recording, assistant read-only visibility,
// and legacy database row compatibility.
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
  type FauxResponseStep,
} from '@earendil-works/pi-ai';
import {
  APPROVAL_REASON_CODES,
  type Approval,
  type AuditPage,
  type TaskProposal,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { Operation } from '../src/approvals/gate.ts';
import {
  classifyAskReason,
  classifyConfirmFloorReason,
  formatReasonForAssistant,
  isHighRiskSurface,
  reasonDetailText,
  reasonShortText,
  sanitizeReasonDetail,
} from '../src/approvals/reason.ts';
import type { AssistantRuntime } from '../src/assistant/config.ts';
import { assistantTools } from '../src/assistant/tools.ts';
import { startDaemon } from '../src/daemon.ts';
import { toOperation } from '../src/tasks/permissions.ts';
import { piToolToOperation } from '../src/tasks/pi-cli-worker.ts';
import { tempDir } from './helpers.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

function makeOp(overrides: Partial<Operation> = {}): Operation {
  return {
    taskId: 'assistant',
    runtime: 'pi',
    actor: 'assistant',
    tool: 'github.comment',
    effect: 'external-write',
    what: '执行外部操作',
    where: 'acme/web',
    preview: 'preview',
    reversible: false,
    ...overrides,
  };
}

function makeProposalOp(overrides: Partial<Operation> = {}): Operation {
  return {
    taskId: 'assistant',
    runtime: 'pi',
    actor: 'assistant',
    tool: 'assistant.start_task',
    effect: 'local-write',
    what: '开始任务「修复测试」',
    where: 'acme/web',
    preview: '修复单元测试',
    reversible: true,
    why: t('assistant.why.startTask'),
    proposal: {
      title: '修复测试',
      runtime: 'codex',
      repository: 'acme/web',
      branch: 'fix-tests',
      where: 'acme/web',
      summary: '修复失败的单元测试',
      goal: '运行测试并修复失败用例',
      willAsk: ['推送分支'],
    },
    ...overrides,
  };
}

test('every ApprovalReasonCode has non-empty localized short and detail strings without exclamation marks', () => {
  for (const code of APPROVAL_REASON_CODES) {
    const short = reasonShortText(code);
    const detail = reasonDetailText(code);
    assert.ok(short.length > 0, `${code}.short is non-empty`);
    assert.ok(detail.length > 0, `${code}.detail is non-empty`);
    assert.equal(/[！!]/.test(short), false, `${code}.short has no exclamation marks`);
    assert.equal(/[！!]/.test(detail), false, `${code}.detail has no exclamation marks`);
  }
});

test('classifyAskReason covers high-risk auto, concurrent repo, no standing grant, confirm-floor, ask-rule, and revised/unwatched cases', () => {
  // 1. Ask mode default -> ask_mode (the user chose 每次都问)
  const askDefault = classifyAskReason({
    op: makeProposalOp(),
    approvalMode: 'ask',
    floor: false,
    watched: true,
    matchedAskRule: false,
    hasConcurrentRepoTask: false,
  });
  assert.equal(askDefault.reasonCode, 'ask_mode');

  // 2. Same repository already running a task -> concurrent_repo_task
  const concurrent = classifyAskReason({
    op: makeProposalOp(),
    approvalMode: 'auto',
    floor: false,
    watched: true,
    matchedAskRule: false,
    hasConcurrentRepoTask: true,
    judgeDeclined: { reason: '仓库忙' },
  });
  assert.equal(concurrent.reasonCode, 'concurrent_repo_task');

  // 3. Auto mode + high-risk surface (package installation / login auth chain / irreversible in-place write)
  assert.equal(
    isHighRiskSurface(
      makeProposalOp({
        proposal: {
          title: '升级登录依赖',
          runtime: 'codex',
          where: 'acme/web',
          summary: '安装 OAuth 包并修改登录鉴权链路',
          goal: '运行 pnpm add next-auth 并调整登录鉴权逻辑',
          willAsk: ['推送分支'],
        },
      }),
    ),
    true,
  );
  const autoHighRisk = classifyAskReason({
    op: makeProposalOp({
      proposal: {
        title: '升级登录依赖',
        runtime: 'codex',
        where: 'acme/web',
        summary: '运行 npm install 更新鉴权包',
        goal: 'npm install passport 并改造 OAuth 登录链路',
        willAsk: ['推送分支'],
      },
    }),
    approvalMode: 'auto',
    floor: false,
    watched: true,
    matchedAskRule: false,
    hasConcurrentRepoTask: false,
    judgeDeclined: { reason: '涉及安装依赖与登录鉴权改动' },
  });
  assert.equal(autoHighRisk.reasonCode, 'auto_high_risk');
  assert.equal(autoHighRisk.reasonDetail, '涉及安装依赖与登录鉴权改动');

  // Irreversible in-place write mount under auto mode -> auto_high_risk
  const inPlaceWrite = classifyAskReason({
    op: makeProposalOp({ reversible: false }),
    approvalMode: 'auto',
    floor: false,
    watched: true,
    matchedAskRule: false,
    hasConcurrentRepoTask: false,
    judgeDeclined: { reason: '直接就地修改主机目录' },
  });
  assert.equal(inPlaceWrite.reasonCode, 'auto_high_risk');

  // 4. Auto mode judge failure / missing intent / intent mismatch
  assert.equal(
    classifyAskReason({
      op: makeProposalOp(),
      approvalMode: 'auto',
      floor: false,
      watched: true,
      matchedAskRule: false,
      hasConcurrentRepoTask: false,
      judgeDeclined: { reason: 'timeout', failed: true },
    }).reasonCode,
    'auto_judge_failed',
  );
  assert.equal(
    classifyAskReason({
      op: makeProposalOp(),
      approvalMode: 'auto',
      floor: false,
      watched: true,
      matchedAskRule: false,
      hasConcurrentRepoTask: false,
      autoMissingIntent: true,
    }).reasonCode,
    'auto_no_intent',
  );
  assert.equal(
    classifyAskReason({
      op: makeProposalOp(),
      approvalMode: 'auto',
      floor: false,
      watched: true,
      matchedAskRule: false,
      hasConcurrentRepoTask: false,
      judgeDeclined: { reason: '用户只让先调研' },
    }).reasonCode,
    'auto_intent_mismatch',
  );

  // 5. Ask rule, unwatched routine, revised proposal
  assert.equal(
    classifyAskReason({
      op: makeProposalOp(),
      approvalMode: 'auto',
      floor: false,
      watched: true,
      matchedAskRule: true,
      hasConcurrentRepoTask: false,
    }).reasonCode,
    'ask_rule',
  );
  assert.equal(
    classifyAskReason({
      op: makeProposalOp(),
      approvalMode: 'auto',
      floor: false,
      watched: false,
      matchedAskRule: false,
      hasConcurrentRepoTask: false,
    }).reasonCode,
    'proposal_unwatched',
  );
  assert.equal(
    classifyAskReason({
      op: makeProposalOp({ alwaysAsk: true }),
      approvalMode: 'auto',
      floor: false,
      watched: true,
      matchedAskRule: false,
      hasConcurrentRepoTask: false,
    }).reasonCode,
    'proposal_revised',
  );

  // 6. Confirm-floor rules
  assert.equal(
    classifyConfirmFloorReason(makeOp({ tool: 'git.push', effect: 'external-write' })),
    'confirm_floor_push',
  );
  assert.equal(
    classifyConfirmFloorReason(makeOp({ tool: 'github.comment', effect: 'public' })),
    'confirm_floor_public',
  );
  assert.equal(
    classifyConfirmFloorReason(makeOp({ tool: 'feishu.send', effect: 'sends-as-user' })),
    'confirm_floor_sends_as_user',
  );
  assert.equal(
    classifyConfirmFloorReason(makeOp({ tool: 'cloud.delete', effect: 'irreversible' })),
    'confirm_floor_irreversible',
  );
  assert.equal(
    classifyConfirmFloorReason(makeOp({ tool: 'billing.pay', effect: 'money' })),
    'confirm_floor_money',
  );
  assert.equal(
    classifyConfirmFloorReason(makeOp({ tool: 'linear.update', effect: 'external-write' })),
    'confirm_floor_external_write',
  );
  assert.equal(
    classifyConfirmFloorReason(
      makeOp({ tool: 'skill.install', effect: 'local-write', confirmFloor: true }),
    ),
    'confirm_floor_rule',
  );
});

test('sanitizeReasonDetail removes internal filesystem paths and secrets before persisting on cards', () => {
  const dirty =
    '访问了 C:\\Users\\Alice\\.quokka\\secrets.json 和 /Users/alice/.ssh/id_rsa，token Bearer sk-1234567890abcdefghijklmnop';
  const cleaned = sanitizeReasonDetail(dirty);
  assert.ok(cleaned);
  assert.equal(cleaned.includes('C:\\Users'), false);
  assert.equal(cleaned.includes('/Users/alice'), false);
  assert.equal(cleaned.includes('sk-1234567890'), false);

  const fileUrl = sanitizeReasonDetail('打开 file:///home/bob/.config/quokka/config.json');
  assert.ok(fileUrl);
  assert.equal(fileUrl.includes('/home/bob'), false);

  const uncPath = sanitizeReasonDetail('读取 \\\\fileserver\\private\\keys.pem');
  assert.ok(uncPath);
  assert.equal(uncPath.includes('fileserver'), false);

  assert.equal(sanitizeReasonDetail('   '), undefined);
});

test('worker permission mappers set accurate reasonCode and matching why instead of mismatched generic copy', (tCtx) => {
  const workspace = tempDir(tCtx);
  const ctx = { taskId: 't1', runtime: 'agy', workspace, branch: 'quokka/fix' };

  const protectedEdit = toOperation(
    {
      sessionId: 's',
      toolCall: {
        toolCallId: 'p1',
        title: '.git/config',
        kind: 'edit',
        locations: [{ path: join(workspace, '.git', 'config') }],
      },
      options: [],
    },
    ctx,
  );
  assert.equal(protectedEdit.reasonCode, 'worker_protected_write');
  assert.equal(protectedEdit.why, t('worker.why.protectedWrite'));

  const insideEdit = toOperation(
    {
      sessionId: 's',
      toolCall: {
        toolCallId: 'p2',
        title: 'src/app.ts',
        kind: 'edit',
        locations: [{ path: join(workspace, 'src', 'app.ts') }],
      },
      options: [],
    },
    ctx,
  );
  assert.equal(insideEdit.reasonCode, 'worker_workspace_write');
  assert.equal(insideEdit.why, reasonShortText('worker_workspace_write'));

  const fetchOp = toOperation(
    {
      sessionId: 's',
      toolCall: { toolCallId: 'p3', title: 'https://example.com', kind: 'fetch' },
      options: [],
    },
    ctx,
  );
  assert.equal(fetchOp.reasonCode, 'worker_network_access');
  assert.equal(fetchOp.why, reasonShortText('worker_network_access'));

  const switchMode = toOperation(
    {
      sessionId: 's',
      toolCall: { toolCallId: 'p4', title: 'auto', kind: 'switch_mode' },
      options: [],
    },
    ctx,
  );
  assert.equal(switchMode.reasonCode, 'worker_switch_mode');
  assert.equal(switchMode.why, reasonShortText('worker_switch_mode'));

  const otherOp = toOperation(
    {
      sessionId: 's',
      toolCall: { toolCallId: 'p5', title: 'mcp_tool', kind: 'other' },
      options: [],
    },
    ctx,
  );
  assert.equal(otherOp.reasonCode, 'worker_external_tool');
  assert.equal(otherOp.why, reasonShortText('worker_external_tool'));

  // pi CLI worker mapping
  const piCtx = { workspace, branch: 'quokka/pi' };
  const piInsideWrite = piToolToOperation('write', { path: 'src/a.ts', content: 'hi' }, piCtx);
  assert.equal(piInsideWrite.reasonCode, 'worker_workspace_write');
  assert.equal(piInsideWrite.why, reasonShortText('worker_workspace_write'));

  const piOutsideWrite = piToolToOperation(
    'write',
    { path: '../outside.ts', content: 'hi' },
    piCtx,
  );
  assert.equal(piOutsideWrite.reasonCode, 'worker_write_outside');
  assert.equal(piOutsideWrite.why, reasonShortText('worker_write_outside'));

  const piCustom = piToolToOperation('mcp__github__create_pr', { title: 'PR' }, piCtx);
  assert.equal(piCustom.reasonCode, 'worker_external_tool');
  assert.equal(piCustom.why, reasonShortText('worker_external_tool'));
});

async function setupDaemon(
  tCtx: TestContext,
  options: {
    judge?: {
      ready: () => boolean;
      judge: () => Promise<{ fits: boolean; reason: string }>;
    } | null;
    workerHold?: () => Promise<void>;
  } = {},
) {
  const base = tempDir(tCtx);
  const origin = join(base, 'origin.git');
  const seed = join(base, 'seed');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', seed]);
  writeFileSync(join(seed, 'README.md'), '# repo\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'first');
  git(seed, 'push', '-q', origin, 'main');
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');

  const faux = fauxProvider({ provider: 'faux' });
  const models = createModels();
  models.setProvider(faux.provider);
  const runtime: AssistantRuntime = {
    label: 'pi · faux',
    thinking: 'off' as const,
    models,
    model: faux.getModel(),
    apiKey: 'test-key',
  };
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(base, 'state'),
    gate: { fullAccess: () => ({ available: true }), expireMs: 25 },
    ...(options.judge !== undefined ? { judge: options.judge } : {}),
    assistantRuntime: async () => runtime,
    runtimes: {
      codex: {
        name: 'codex',
        async run() {
          if (options.workerHold) await options.workerHold();
          return { stopReason: 'end_turn', text: '任务完成。' };
        },
      },
    },
    defaultRuntime: 'codex',
    pluginsOn: ['github'],
    github: {
      run: async () => '[]',
      clone: async (_repository, path) => {
        execFileSync('git', ['clone', '-q', origin, path]);
      },
    },
  });
  tCtx.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const api = (path: string, init: RequestInit = {}) =>
    fetch(`${running.url}/api${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  const say = (text: string) =>
    api('/assistant/messages', { method: 'POST', body: JSON.stringify({ text }) });
  const idle = async () => {
    for (let i = 0; i < 400 && running.assistant.view().replying; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(running.assistant.view().replying, false, 'assistant reply finished');
  };
  const script = (...steps: FauxResponseStep[]) => faux.setResponses(steps);
  return { running, script, say, api, idle };
}

test('proposal lifecycle writes audit for all outcomes (auto_started, approved, revised, skipped, expired) and exposes reason via assistant tools and task audit', async (tCtx) => {
  let holdRelease: (() => void) | undefined;
  let holdNext = false;
  const { running, script, say, api, idle } = await setupDaemon(tCtx, {
    judge: {
      ready: () => true,
      judge: async () => ({ fits: true, reason: '符合用户明确要求' }),
    },
    workerHold: async () => {
      if (!holdNext) return;
      await new Promise<void>((resolve) => {
        holdRelease = resolve;
      });
    },
  });

  // 1) Ask mode: proposal created -> recorded as `proposed` -> user approves -> linked to taskId
  running.gate.setMode('ask');
  script(
    fauxAssistantMessage([
      fauxToolCall('start_task', {
        title: '修复登录验证',
        goal: '修复登录表单校验并补测试',
        summary: '修好登录校验并补测试',
        repository: 'acme/web',
        branch: 'fix-login',
      }),
    ]),
    fauxAssistantMessage([fauxText('已生成任务提案。')]),
  );
  await say('帮我修 acme/web 的登录验证');
  await idle();

  const waitingCards = running.gate.list();
  assert.equal(waitingCards.length, 1);
  const card1 = waitingCards[0]!;
  assert.equal(card1.reasonCode, 'ask_mode');
  assert.equal(card1.approvalMode, 'ask');
  assert.equal(card1.proposal?.reasonCode, 'ask_mode');
  assert.equal(card1.proposal?.approvalMode, 'ask');

  // Verify assistant read-only tools read the exact same reasonCode/reason/approvalMode
  const tools = assistantTools({
    ledger: running.ledger,
    gate: running.gate,
    tasks: running.tasks,
    actions: {} as never,
    repoTasks: {} as never,
    plugins: running.plugins,
    notice: () => {},
    signal: new AbortController().signal,
    watched: true,
    intent: '为什么弹卡',
  });
  const callTool = async (name: string, params: Record<string, unknown> = {}) => {
    const tool = tools.find((item) => item.name === name);
    assert.ok(tool, `tool ${name} exists`);
    const res = await tool.execute('tc-1', params);
    const raw = res.content.map((c) => ('text' in c ? c.text : '')).join('');
    const match = raw.match(/<data>\n([\s\S]*?)\n<\/data>/);
    assert.ok(match, `${name} returns <data> JSON`);
    return JSON.parse(match[1]!) as unknown;
  };

  const statusData = (await callTool('get_status')) as {
    pendingApprovals: Array<{
      id: string;
      kind: string;
      reasonCode?: string;
      reason?: string;
      approvalMode?: string;
    }>;
  };
  assert.equal(statusData.pendingApprovals.length, 1);
  assert.equal(statusData.pendingApprovals[0]?.reasonCode, 'ask_mode');
  assert.equal(statusData.pendingApprovals[0]?.approvalMode, 'ask');
  assert.equal(statusData.pendingApprovals[0]?.reason, formatReasonForAssistant('ask_mode'));

  const needsData = (await callTool('list_needs_you')) as Array<{
    approvalId?: string;
    reasonCode?: string;
    approvalMode?: string;
  }>;
  const needsApproval = needsData.find((item) => item.approvalId === card1.id);
  assert.equal(needsApproval?.reasonCode, 'ask_mode');
  assert.equal(needsApproval?.approvalMode, 'ask');

  // Initial `proposed` audit row exists before user clicks anything
  const proposedAudit = (await callTool('list_audit', { limit: 10 })) as Array<{
    decision: string;
    reasonCode?: string;
    approvalMode?: string;
    approvalId?: string;
    proposalCreatedAt?: string;
    proposalOutcome?: string;
  }>;
  const proposedRow = proposedAudit.find(
    (row) => row.approvalId === card1.id && row.decision === 'proposed',
  );
  assert.ok(proposedRow, 'proposed audit row recorded on creation');
  assert.equal(proposedRow.reasonCode, 'ask_mode');
  assert.equal(proposedRow.approvalMode, 'ask');
  assert.equal(proposedRow.proposalOutcome, 'waiting');
  assert.ok(proposedRow.proposalCreatedAt);

  // Approve card1 while holding the worker so we can also test `concurrent_repo_task`
  holdNext = true;
  const approveRes = await api(`/approvals/${encodeURIComponent(card1.id)}/decision`, {
    method: 'POST',
    body: JSON.stringify({ answer: 'once' }),
  });
  assert.equal(approveRes.status, 200);
  const approvedCard = (await approveRes.json()) as Approval;
  const startedTaskId = approvedCard.proposal?.taskId;
  assert.ok(startedTaskId, 'approved proposal created a task');

  // Query GET /api/audit?taskId=<id> (used by task detail page) and list_audit(taskId)
  const taskAuditHttp = await api(`/audit?taskId=${encodeURIComponent(startedTaskId)}`);
  assert.equal(taskAuditHttp.status, 200);
  const taskAuditPage = (await taskAuditHttp.json()) as AuditPage;
  const settledApproved = taskAuditPage.entries.find(
    (entry) => entry.approvalId === card1.id && entry.decision === 'approved',
  );
  assert.ok(settledApproved, 'approved proposal row is queryable by taskId');
  assert.equal(settledApproved.reasonCode, 'ask_mode');
  assert.equal(settledApproved.approvalMode, 'ask');
  assert.equal(settledApproved.proposalOutcome, 'approved');
  assert.equal(settledApproved.subjectTaskId, startedTaskId);

  const proposedUpdated = taskAuditPage.entries.find(
    (entry) => entry.approvalId === card1.id && entry.decision === 'proposed',
  );
  assert.equal(proposedUpdated?.proposalOutcome, 'approved');

  // 2) Concurrent repo task in same repo -> concurrent_repo_task, then user chooses 先不用 -> skipped
  script(
    fauxAssistantMessage([
      fauxToolCall('start_task', {
        title: '同仓库第二个任务',
        goal: '重构样式表',
        summary: '重构样式表',
        repository: 'acme/web',
      }),
    ]),
    fauxAssistantMessage([fauxText('同仓库已有任务在运行，已弹卡确认。')]),
  );
  await say('顺便把 acme/web 样式重构了');
  await idle();

  const concurrentCard = running.gate.list().find((c) => c.proposal?.title === '同仓库第二个任务');
  assert.ok(concurrentCard, 'concurrent repo proposal card raised');
  assert.equal(concurrentCard.reasonCode, 'concurrent_repo_task');
  assert.equal(concurrentCard.proposal?.reasonCode, 'concurrent_repo_task');

  const skipRes = await api(`/approvals/${encodeURIComponent(concurrentCard.id)}/decision`, {
    method: 'POST',
    body: JSON.stringify({ answer: 'deny' }),
  });
  assert.equal(skipRes.status, 200);
  const skippedRows = running.ledger.audit.list({ limit: 30 });
  assert.ok(
    skippedRows.some(
      (r) =>
        r.approvalId === concurrentCard.id &&
        r.decision === 'denied' &&
        r.proposalOutcome === 'skipped' &&
        r.reasonCode === 'concurrent_repo_task',
    ),
  );

  // Release first task so repo is free
  holdNext = false;
  holdRelease?.();
  await running.tasks.settled(startedTaskId);

  // 3) User chooses 改一下 -> decision: 'revised', proposalOutcome: 'revised'
  script(
    fauxAssistantMessage([
      fauxToolCall('start_task', {
        title: '补齐文档',
        goal: '补充 README',
        summary: '补充 README',
      }),
    ]),
    fauxAssistantMessage([fauxText('请确认。')]),
    // Auto follow-up turn triggered by revise
    fauxAssistantMessage([fauxText('好的，我稍后再调整。')]),
  );
  await say('帮我补齐文档');
  await idle();
  const reviseCard = running.gate.list().find((c) => c.proposal?.title === '补齐文档');
  assert.ok(reviseCard);
  const reviseRes = await api(`/approvals/${encodeURIComponent(reviseCard.id)}/decision`, {
    method: 'POST',
    body: JSON.stringify({ answer: 'revise', feedback: '只要英文版' }),
  });
  assert.equal(reviseRes.status, 200);
  await idle();
  const revisedRows = running.ledger.audit.list({ limit: 30 });
  assert.ok(
    revisedRows.some(
      (r) =>
        r.approvalId === reviseCard.id &&
        r.decision === 'revised' &&
        r.proposalOutcome === 'revised',
    ),
  );

  // 4) Auto mode clear intent -> auto_started and linked to taskId
  running.gate.setMode('auto');
  script(
    fauxAssistantMessage([
      fauxToolCall('start_task', {
        title: '整理 changelog',
        goal: '整理本周变更记录',
        summary: '整理本周变更记录',
      }),
    ]),
    fauxAssistantMessage([fauxText('已自动开始任务。')]),
  );
  await say('帮我整理 changelog');
  await idle();
  const autoTask = running.ledger.tasks.list().find((item) => item.title === '整理 changelog');
  assert.ok(autoTask, 'auto mode started task without waiting card');
  await running.tasks.settled(autoTask.id);
  const autoAuditRows = running.ledger.audit.list({ taskId: autoTask.id, limit: 20 });
  const autoStartRow = autoAuditRows.find((r) => r.tool === 'assistant.start_task');
  assert.ok(autoStartRow, 'auto_started proposal recorded and linked to taskId');
  assert.equal(autoStartRow.decision, 'allowed');
  assert.equal(autoStartRow.reasonCode, 'auto_allowed_judge');
  assert.equal(autoStartRow.approvalMode, 'auto');
  assert.equal(autoStartRow.proposalOutcome, 'auto_started');
  assert.equal(autoStartRow.subjectTaskId, autoTask.id);

  // 5) Unwatched proposal expires -> decision: 'expired', proposalOutcome: 'expired'
  const expireOutcome = await running.gate.request(
    makeProposalOp({
      proposal: {
        title: '例行清理提案',
        runtime: 'codex',
        where: '独立工作区',
        summary: '清理过期文件',
        goal: '清理过期文件',
        willAsk: [],
      },
    }),
    { watched: false },
  );
  assert.equal(expireOutcome.run, false);
  const expiredRows = running.ledger.audit.list({ limit: 20 });
  assert.ok(
    expiredRows.some(
      (r) =>
        r.decision === 'expired' &&
        r.reasonCode === 'proposal_unwatched' &&
        r.proposalOutcome === 'expired',
    ),
  );
});

test('legacy task_proposal and audit rows with NULL reason fields load cleanly without errors', async (tCtx) => {
  const { running, api } = await setupDaemon(tCtx);
  const now = Date.now();

  // Insert legacy approval + task_proposal with NULL reason_code/reason/approval_mode
  running.ledger.db
    .prepare(
      `INSERT INTO approval
         (id, task_id, runtime, actor, tool, effect, what, target, preview, why, reversible,
          confirm_floor, scope, state, created_at, reason_code, approval_mode)
       VALUES (?, 'assistant', 'pi', 'assistant', 'assistant.start_task', 'local-write',
               '开始任务「历史提案」', 'acme/web', 'old goal', '执行器会在独立工作区里改代码',
               1, 0, 'assistant.start_task:acme/web', 'waiting', ?, NULL, NULL)`,
    )
    .run('apr-legacy-1', now);
  running.ledger.db
    .prepare(
      `INSERT INTO task_proposal
         (approval_id, message_id, title, runtime, repository, branch, where_label, summary, goal,
          will_ask, state, reason_code, reason, approval_mode)
       VALUES (?, NULL, '历史提案', 'codex', 'acme/web', 'old-branch', 'acme/web', '旧提案摘要',
               '旧提案目标', '["推送分支"]', 'waiting', NULL, NULL, NULL)`,
    )
    .run('apr-legacy-1');

  const card = running.gate.read('apr-legacy-1');
  assert.ok(card);
  assert.equal(card.reasonCode, undefined);
  assert.equal(card.approvalMode, undefined);
  const legacyProposal: TaskProposal | undefined = card.proposal;
  assert.ok(legacyProposal);
  assert.equal('reasonCode' in legacyProposal, false);
  assert.equal('reason' in legacyProposal, false);
  assert.equal('approvalMode' in legacyProposal, false);

  // Legacy audit entry without audit_meta row
  running.ledger.db
    .prepare(
      `INSERT INTO audit
         (at, task_id, actor, tool, effect, what, target, decision, decided_by, outcome, detail)
       VALUES (?, NULL, 'assistant', 'assistant.start_task', 'local-write', '历史启动', 'acme/web',
               'approved', 'user', 'done', NULL)`,
    )
    .run(now - 5000);

  const auditRes = await api('/audit?limit=10');
  assert.equal(auditRes.status, 200);
  const page = (await auditRes.json()) as AuditPage;
  const legacyAudit = page.entries.find((entry) => entry.what === '历史启动');
  assert.ok(legacyAudit);
  assert.equal(legacyAudit.reasonCode, undefined);
  assert.equal(legacyAudit.approvalMode, undefined);
  assert.equal(legacyAudit.proposalOutcome, undefined);
});
