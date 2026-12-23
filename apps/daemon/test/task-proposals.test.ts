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
import type { Approval, AssistantState } from '@quokka/protocol';
import type { AssistantRuntime } from '../src/assistant/config.ts';
import {
  inferProposalWillAsk,
  isWorkspaceOnlyHint,
  proposalIntent,
  sanitizeBranchName,
  summarizeGoal,
} from '../src/assistant/proposal.ts';
import { startDaemon } from '../src/daemon.ts';
import { mountTempDir, tempDir } from './helpers.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

async function setup(t: TestContext) {
  const base = tempDir(t);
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
    assistantRuntime: async () => runtime,
    runtimes: {
      codex: {
        name: 'codex',
        async run() {
          return { stopReason: 'end_turn', text: '已修复并补齐测试。' };
        },
      },
      pi: {
        name: 'pi',
        async run() {
          return { stopReason: 'end_turn', text: '已完成调研。' };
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
  t.after(() => running.stop());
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
    assert.equal(running.assistant.view().replying, false, 'the reply finished');
  };
  const script = (...steps: FauxResponseStep[]) => faux.setResponses(steps);
  return { running, script, say, api, idle };
}

test('inferProposalWillAsk merges assistant hints with daemon runtime/repo/mode rules', () => {
  // Never trusts an empty assistant list on a repository task.
  const repoAuto = inferProposalWillAsk({
    assistantWillAsk: [],
    title: '修复窄屏下登录按钮错位（#140）',
    goal: '在 360px 复现并修复按钮位置，随后创建 PR 并在 #140 回复进展。',
    runtime: 'codex',
    repository: 'acme/web',
    approvalMode: 'auto',
  });
  assert.ok(repoAuto.includes('推送分支'));
  assert.ok(repoAuto.includes('创建 PR'));
  assert.ok(repoAuto.includes('在 #140 发评论'));

  // Does not duplicate when the assistant already named pushing and commenting, and skips shell
  // prompt when Codex is in a non-prompting native mode (`auto-review`).
  const deduped = inferProposalWillAsk({
    assistantWillAsk: ['推送分支', '在 #140 发评论'],
    title: '修复窄屏下登录按钮错位（#140）',
    goal: '修好后在 #140 评论说明原因。',
    runtime: 'codex',
    workerApprovalMode: 'auto-review',
    repository: 'acme/web',
    approvalMode: 'auto',
  });
  assert.deepEqual(deduped, ['推送分支', '在 #140 发评论']);

  // Codex default (`on-request`) and agy `default`/`accept-edits` disclose terminal command prompts,
  // while agy `auto` and `pi` do not.
  const codexDefault = inferProposalWillAsk({
    title: '修测试',
    goal: '修好单测。',
    runtime: 'codex',
    repository: 'acme/web',
    approvalMode: 'auto',
  });
  assert.ok(codexDefault.includes('推送分支'));
  assert.ok(codexDefault.includes('运行终端命令'));

  const agyDefault = inferProposalWillAsk({
    title: '调研数据库',
    goal: '对比本地向量数据库方案。',
    runtime: 'agy',
    workerApprovalMode: 'default',
    approvalMode: 'auto',
  });
  assert.ok(agyDefault.includes('运行终端命令'));
  assert.ok(agyDefault.includes('工作区外的读写或对外操作'));

  const agyAuto = inferProposalWillAsk({
    title: '调研数据库',
    goal: '对比本地向量数据库方案。',
    runtime: 'agy',
    workerApprovalMode: 'auto',
    approvalMode: 'auto',
  });
  assert.equal(agyAuto.includes('运行终端命令'), false);
  assert.ok(agyAuto.includes('工作区外的读写或对外操作'));

  // Branchless repo task never claims it will push a branch.
  const repoInspect = inferProposalWillAsk({
    title: '评估仓库架构',
    goal: '只读查看代码结构并给出建议。',
    runtime: 'agy',
    workerApprovalMode: 'auto',
    repository: 'acme/web',
    branchPlanned: false,
    approvalMode: 'auto',
  });
  assert.equal(repoInspect.includes('推送分支'), false);
  assert.ok(repoInspect.includes('工作区外的读写或对外操作'));

  // Standalone research task always discloses boundary crossings even when assistant omits willAsk.
  const standalone = inferProposalWillAsk({
    title: '调研本地向量库',
    goal: '整理三款方案的优缺点。',
    runtime: 'pi',
    approvalMode: 'auto',
  });
  assert.deepEqual(standalone, ['工作区外的读写或对外操作']);

  // Branch name sanitization and goal summarization.
  assert.equal(sanitizeBranchName('fix-140-login'), 'fix-140-login');
  assert.equal(sanitizeBranchName('refs/heads/feat/today'), 'feat/today');
  assert.equal(sanitizeBranchName('../escape'), undefined);
  assert.equal(sanitizeBranchName('bad branch'), undefined);

  assert.equal(
    proposalIntent({
      title: '修复 #147 桌面端消息与任务界面展示问题',
      runtime: 'agy',
      repository: 'ginkolic/quokka',
      branch: 'fix/147-message-and-task-rendering',
      where: 'ginkolic/quokka',
      summary: '修复消息气泡与任务卡片展示异常',
      goal: '详细 goal 里可能引用的外部 Issue 正文',
      willAsk: ['推送分支'],
    }),
    '修复 #147 桌面端消息与任务界面展示问题\nginkolic/quokka (fix/147-message-and-task-rendering)\n修复消息气泡与任务卡片展示异常',
  );
  assert.equal(
    proposalIntent({
      title: '调研向量库',
      runtime: 'pi',
      where: '只读资料',
      summary: '调研向量库',
      goal: '调研向量库并写报告',
      willAsk: [],
    }),
    '调研向量库\n只读资料',
  );
  assert.equal(sanitizeBranchName('foo.lock'), undefined);
  assert.equal(summarizeGoal('第一句结论。后面还有更多细节。'), '第一句结论。');
});

test('task proposal "开始" returns created taskId, uses planned branch, and persists on ChatMessage', async (t) => {
  const { running, script, say, api, idle } = await setup(t);
  script(
    fauxAssistantMessage(
      [
        fauxToolCall('start_task', {
          title: '修复窄屏下登录按钮错位（#140）',
          goal: '在 360 像素宽复现并修复按钮位置，补充窄屏截图测试，之后在 #140 回复。',
          repository: 'acme/web',
          branch: 'fix-140-login',
          model: 'gpt-5',
        }),
      ],
      { stopReason: 'toolUse' },
    ),
    // In Auto mode, the approval judge declines because the user only asked "#140 是什么情况？".
    fauxAssistantMessage([fauxText('{"fits": false, "reason": "你只是在问情况，开工前请先确认"}')]),
    fauxAssistantMessage([fauxText('要修的话，点开始后我再交给 codex 动手。')]),
  );

  await say('#140 是什么情况？');
  await idle();

  const [card] = running.gate.list();
  assert.ok(card);
  assert.deepEqual(card.answers, ['once', 'revise', 'deny']);
  assert.equal(card.proposal?.title, '修复窄屏下登录按钮错位（#140）');
  assert.equal(card.proposal?.runtime, 'codex');
  assert.equal(card.proposal?.model, 'gpt-5');
  assert.equal(card.proposal?.repository, 'acme/web');
  assert.equal(card.proposal?.branch, 'fix-140-login');
  assert.equal(card.proposal?.where, 'acme/web');
  assert.equal(
    card.proposal?.summary,
    '在 360 像素宽复现并修复按钮位置，补充窄屏截图测试，之后在 #140 回复。',
  );
  assert.deepEqual(card.proposal?.willAsk, ['推送分支', '在 #140 发评论', '运行终端命令']);
  assert.equal(card.proposal?.state, 'waiting');

  // Standing grants are refused on task proposals.
  const badGrant = await api(`/approvals/${card.id}/decision`, {
    method: 'POST',
    body: JSON.stringify({ answer: 'always' }),
  });
  assert.equal(badGrant.status, 400);

  // Proposal is attached to the assistant's ChatMessage so reloads render the card.
  const before = (await (await api('/assistant')).json()) as AssistantState;
  const msgWithProposal = before.messages.find((m) => m.proposals && m.proposals.length > 0);
  assert.ok(msgWithProposal);
  assert.equal(msgWithProposal.proposals![0]!.approvalId, card.id);
  assert.equal(msgWithProposal.proposals![0]!.state, 'waiting');

  // Press "开始" -> HTTP response immediately carries proposal.taskId and state 'started'.
  const startRes = await api(`/approvals/${card.id}/decision`, {
    method: 'POST',
    body: JSON.stringify({ answer: 'once' }),
  });
  assert.equal(startRes.status, 200);
  const startedApproval = (await startRes.json()) as Approval;
  assert.equal(startedApproval.state, 'approved');
  assert.equal(startedApproval.proposal?.state, 'started');
  assert.ok(startedApproval.proposal?.taskId);
  assert.ok(startedApproval.proposal?.settledAt);

  const taskId = startedApproval.proposal!.taskId!;
  const settledTask = await running.tasks.settled(taskId);
  assert.equal(settledTask?.status, 'done');
  assert.equal(settledTask?.branch, 'fix-140-login');

  // Reloading /assistant returns the settled proposal so frontend swaps the card for the result row.
  const after = (await (await api('/assistant')).json()) as AssistantState;
  const reloaded = after.messages.find((m) => m.id === msgWithProposal.id);
  assert.equal(reloaded?.proposals?.[0]?.state, 'started');
  assert.equal(reloaded?.proposals?.[0]?.taskId, taskId);
  assert.ok(reloaded?.proposals?.[0]?.settledAt);
});

test('task proposal "改一下" voids the old proposal and sends feedback back to the assistant to re-propose', async (t) => {
  const { running, script, say, api, idle } = await setup(t);
  running.gate.setMode('ask');
  script(
    fauxAssistantMessage(
      [
        fauxToolCall('start_task', {
          title: '修复登录按钮',
          goal: '修好登录按钮位置。',
          repository: 'acme/web',
          branch: 'fix-login',
        }),
      ],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage([fauxText('你可以先确认这个提案。')]),
  );

  await say('修一下登录按钮');
  await idle();
  const [firstCard] = running.gate.list();
  assert.ok(firstCard);

  // Empty feedback is refused without voiding the card.
  const emptyRes = await api(`/approvals/${firstCard.id}/decision`, {
    method: 'POST',
    body: JSON.stringify({ answer: 'revise', feedback: '   ' }),
  });
  assert.equal(emptyRes.status, 400);
  assert.equal(running.gate.read(firstCard.id)?.state, 'waiting');

  // Queue the assistant's re-proposal turn triggered by "改一下".
  let sawRevisionContext = '';
  script(
    (context) => {
      sawRevisionContext = JSON.stringify(context.messages);
      return fauxAssistantMessage(
        [
          fauxToolCall('start_task', {
            title: '修复登录按钮并补单测',
            goal: '用 pi 修好登录按钮位置，并补一条单测。',
            repository: 'acme/web',
            branch: 'fix-login-v2',
            runtime: 'pi',
          }),
        ],
        { stopReason: 'toolUse' },
      );
    },
    fauxAssistantMessage([fauxText('已按你的意见改成 pi 并加上单测，请再确认。')]),
  );

  const reviseRes = await api(`/approvals/${firstCard.id}/decision`, {
    method: 'POST',
    body: JSON.stringify({
      answer: 'revise',
      feedback: '换用 pi，分支叫 fix-login-v2，顺便加单测',
    }),
  });
  assert.equal(reviseRes.status, 200);
  const revised = (await reviseRes.json()) as Approval;
  assert.equal(revised.state, 'void');
  assert.equal(revised.answer, 'revise');
  assert.equal(revised.proposal?.state, 'revised');
  assert.equal(revised.proposal?.feedback, '换用 pi，分支叫 fix-login-v2，顺便加单测');

  await idle();
  assert.match(sawRevisionContext, /改一下/);
  assert.match(sawRevisionContext, /换用 pi，分支叫 fix-login-v2/);
  assert.equal(running.ledger.tasks.list().length, 0, 'revising does not start a task');

  // Old proposal is void; a new waiting proposal card replaced it.
  assert.equal(running.gate.read(firstCard.id)?.state, 'void');
  const waiting = running.gate.list();
  assert.equal(waiting.length, 1);
  assert.notEqual(waiting[0]!.id, firstCard.id);
  assert.equal(waiting[0]!.proposal?.runtime, 'pi');
  assert.equal(waiting[0]!.proposal?.branch, 'fix-login-v2');
  assert.equal(waiting[0]!.proposal?.state, 'waiting');

  // Calling revise on a non-proposal approval is refused with 400.
  const other = running.gate.request(
    {
      taskId: 'task-1',
      runtime: 'codex',
      actor: 'worker:codex',
      tool: 'git.push',
      effect: 'external-write',
      what: '推送分支',
      where: 'acme/web',
      preview: 'git push',
      reversible: true,
    },
    { watched: true },
  );
  const nonProposal = running.gate.list().find((a) => !a.proposal);
  assert.ok(nonProposal);
  const badRevise = await api(`/approvals/${nonProposal.id}/decision`, {
    method: 'POST',
    body: JSON.stringify({ answer: 'revise', feedback: '改一下' }),
  });
  assert.equal(badRevise.status, 400);
  running.gate.decide(nonProposal.id, 'deny');
  await other;
});

test('task proposal "先不用" marks proposal skipped, records notice, and starts no task', async (t) => {
  const { running, script, say, api, idle } = await setup(t);
  running.gate.setMode('ask');
  script(
    fauxAssistantMessage(
      [
        fauxToolCall('start_task', {
          title: '调研三种本地向量数据库',
          goal: '对比 sqlite-vec、LanceDB、Qdrant 本地模式。',
        }),
      ],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage([fauxText('要开始调研的话点开始就行。')]),
  );

  await say('帮我调研向量数据库');
  await idle();

  const [card] = running.gate.list();
  assert.ok(card);
  assert.equal(card.proposal?.where, '独立工作区');
  assert.equal(card.proposal?.repository, undefined);
  assert.equal(card.proposal?.branch, undefined);

  const denyRes = await api(`/approvals/${card.id}/decision`, {
    method: 'POST',
    body: JSON.stringify({ answer: 'deny' }),
  });
  assert.equal(denyRes.status, 200);
  const denied = (await denyRes.json()) as Approval;
  assert.equal(denied.state, 'denied');
  assert.equal(denied.proposal?.state, 'skipped');
  assert.ok(denied.proposal?.settledAt);
  assert.equal(running.ledger.tasks.list().length, 0);

  const view = (await (await api('/assistant')).json()) as AssistantState;
  const skippedMsg = view.messages.find((m) => m.proposals?.[0]?.approvalId === card.id);
  assert.equal(skippedMsg?.proposals?.[0]?.state, 'skipped');
  assert.equal(
    view.messages.some((m) => m.role === 'notice' && m.text.includes('没开任务')),
    false,
    'skipped proposal does not emit a duplicate visible notice row',
  );
  assert.ok(
    running.ledger.chat
      .mainContext()
      .some((m) => m.role === 'notice' && m.text.includes('没开任务')),
    'internal notice still records 没开任务 for assistant context',
  );
});

test('task proposal "改一下" still re-proposes a card in Full access / Auto instead of auto-starting', async (t) => {
  const { running, script, say, api, idle } = await setup(t);
  running.gate.setMode('ask');
  script(
    fauxAssistantMessage(
      [
        fauxToolCall('start_task', {
          title: '修复登录按钮',
          goal: '修好登录按钮位置。',
          repository: 'acme/web',
          branch: 'fix-login',
        }),
      ],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage([fauxText('你可以先确认这个提案。')]),
  );
  await say('修一下登录按钮');
  await idle();
  const [firstCard] = running.gate.list();
  assert.ok(firstCard);

  // Switch to Full access before pressing "改一下": the revision turn MUST still show the revised
  // proposal card instead of silently launching the task.
  running.gate.setMode('full');
  script(
    fauxAssistantMessage(
      [
        fauxToolCall('start_task', {
          title: '修复登录按钮并补单测',
          goal: '用 pi 修好登录按钮位置，并补一条单测。',
          repository: 'acme/web',
          branch: 'fix-login-v2',
          runtime: 'pi',
        }),
      ],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage([fauxText('已按意见更新提案，点开始再动手。')]),
  );
  const reviseRes = await api(`/approvals/${firstCard.id}/decision`, {
    method: 'POST',
    body: JSON.stringify({ answer: 'revise', feedback: '改用 pi 并补单测' }),
  });
  assert.equal(reviseRes.status, 200);
  await idle();

  assert.equal(running.ledger.tasks.list().length, 0, 'revising never auto-starts a task');
  const waiting = running.gate.list();
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0]!.proposal?.runtime, 'pi');
  assert.equal(waiting[0]!.proposal?.branch, 'fix-login-v2');
  assert.equal(waiting[0]!.proposal?.state, 'waiting');
});

test('the start-task card never promises to ask about steps inside the workspace (#219)', () => {
  assert.equal(isWorkspaceOnlyHint('在工作区新建文件'), true);
  assert.equal(isWorkspaceOnlyHint('修改文件'), true);
  assert.equal(isWorkspaceOnlyHint('edit files'), true);
  assert.equal(isWorkspaceOnlyHint('工作区外的读写'), false);
  assert.equal(isWorkspaceOnlyHint('推送分支'), false);
  const items = inferProposalWillAsk({
    assistantWillAsk: ['在工作区新建文件', '调用 gh api', '推送分支'],
    title: '探测审批',
    goal: '新建一个临时文件，然后推送',
    runtime: 'agy',
    workerApprovalMode: 'default',
    repository: 'acme/web',
    approvalMode: 'ask',
  });
  assert.equal(items.includes('在工作区新建文件'), false);
  assert.ok(items.includes('调用 gh api'));
  assert.ok(items.includes('推送分支'));
  assert.ok(items.includes('运行终端命令'));
});

test('local projects disclose git-worktree branch, in-place write risk, multi-repo push willAsk, memory labels, and revise fidelity', async (t) => {
  const { running, script, say, api, idle } = await setup(t);
  running.gate.setMode('ask');

  // Create two local directories: one git repo (git-worktree) and one ordinary folder (read-write).
  const base = mountTempDir(t);
  const localGitDir = join(base, 'local-app');
  const localNotesDir = join(base, 'local-notes');
  execFileSync('git', ['init', '-q', '-b', 'main', localGitDir]);
  writeFileSync(join(localGitDir, 'README.md'), '# local app\n');
  git(localGitDir, 'add', '.');
  git(localGitDir, 'commit', '-qm', 'init');
  execFileSync('mkdir', ['-p', localNotesDir]);
  writeFileSync(join(localNotesDir, 'todo.md'), '- item\n');

  running.ledger.mounts.add('local-app', localGitDir, 'git-worktree');
  running.ledger.mounts.add('local-notes', localNotesDir, 'read-write');
  running.ledger.projects.save({
    name: 'WebApp',
    repositories: [{ source: 'local', ref: 'local-app', readonly: false }],
  });
  running.ledger.projects.save({
    name: 'Notes',
    repositories: [{ source: 'local', ref: 'local-notes', readonly: false }],
  });
  running.ledger.memory.upsert({
    uri: 'user/profile',
    abstract: '偏好简洁中文',
    overview: '偏好简洁中文回复',
    status: 'active',
    origin: 'explicit',
  });
  running.ledger.memory.upsert({
    uri: 'projects/webapp',
    abstract: 'WebApp 规范',
    overview: '使用 pnpm test 验收',
    status: 'active',
    origin: 'explicit',
  });
  running.ledger.memory.upsert({
    uri: 'repos/local/local-app',
    abstract: 'local-app 规范',
    overview: '保持零外部依赖',
    status: 'active',
    origin: 'explicit',
  });

  // 1) Single local git-worktree project -> shows project name, branch, pushBranch in willAsk, and all 3 memory labels.
  script(
    fauxAssistantMessage(
      [
        fauxToolCall('start_task', {
          title: '修本地项目测试',
          goal: '修好 local-app 的构建问题。',
          project: 'WebApp',
          branch: 'fix-local',
          context: 'CI 报错：missing export',
        }),
      ],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage([fauxText('已提议本地项目任务。')]),
  );
  await say('修一下 WebApp');
  await idle();
  const gitCard = running.gate.list().find((c) => c.proposal?.title === '修本地项目测试');
  assert.ok(gitCard?.proposal);
  assert.equal(gitCard.proposal.where, 'WebApp（local-app）');
  assert.equal(gitCard.proposal.branch, 'fix-local');
  assert.equal(gitCard.proposal.inPlaceWrite, undefined);
  assert.ok(gitCard.proposal.willAsk.includes('推送分支'));
  assert.ok(gitCard.proposal.contextItems?.includes('个人偏好、项目记忆、仓库记忆'));
  assert.ok(gitCard.proposal.context?.includes('CI 报错：missing export'));

  // Press 改一下 on a branchless proposal (verify no empty `(branch )` and full handoffMeta fidelity).
  let reviseMessages = '';
  script((ctx) => {
    reviseMessages = JSON.stringify(ctx.messages);
    return fauxAssistantMessage([fauxText('好的，稍后调整。')]);
  });
  await api(`/approvals/${gitCard.id}/decision`, {
    method: 'POST',
    body: JSON.stringify({ answer: 'revise', feedback: '改用 pi' }),
  });
  await idle();
  assert.match(reviseMessages, /Previous project: WebApp/);
  assert.match(reviseMessages, /mount.*local-app/);
  assert.match(reviseMessages, /CI 报错：missing export/);

  // 2) Single local ordinary folder (read-write) -> sets inPlaceWrite=true and reversible=false.
  script(
    fauxAssistantMessage(
      [
        fauxToolCall('start_task', {
          title: '整理本地笔记',
          goal: '整理 todo.md 里的待办事项。',
          project: 'Notes',
        }),
      ],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage([fauxText('已提议原地修改任务。')]),
  );
  await say('帮我整理 Notes');
  await idle();
  const notesCard = running.gate.list().find((c) => c.proposal?.title === '整理本地笔记');
  assert.ok(notesCard?.proposal);
  assert.equal(notesCard.proposal.inPlaceWrite, true);
  assert.equal(notesCard.reversible, false);
  assert.ok(notesCard.preview?.includes('原地修改（不建分支）'));
  assert.equal(notesCard.proposal.willAsk.includes('推送分支'), false);

  // 3) inferProposalWillAsk honors hasGitTarget for multi-repo proposals where repository is omitted.
  const multiWillAsk = inferProposalWillAsk({
    title: '跨仓改接口',
    goal: '更新接口并创建 PR',
    runtime: 'codex',
    hasGitTarget: true,
    branchPlanned: true,
    approvalMode: 'ask',
  });
  assert.ok(multiWillAsk.includes('推送分支'));
  assert.ok(multiWillAsk.includes('创建 PR'));
});

test('get_status, read_task, and [about] expose Policy-as-Data, task approvals, failed step details, and turn failed tools', async (t) => {
  const base = tempDir(t);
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
    runtimes: {
      agy: {
        name: 'agy',
        defaultApprovalMode: 'auto',
        approvalModes: () => [
          { id: 'default', label: 'Default', description: '' },
          { id: 'auto', label: 'Auto', description: '' },
          { id: 'full-access', label: 'Full', description: '' },
        ],
        async run(turn) {
          turn.step({
            id: 's-1',
            kind: 'tool',
            title: '运行 · rg foo',
            status: 'failed',
            detail: 'permission denied by user on rg foo',
          });
          await turn.ask({
            tool: 'acp.execute',
            effect: 'external-write',
            what: '运行命令：rg foo',
            where: '任务工作区',
            preview: 'rg foo',
            reversible: false,
            reasonCode: 'worker_shell_command',
            why: '命令可能改动工作区以外的东西',
            nativeApproval: true,
          });
          return { stopReason: 'end_turn', text: '' };
        },
      },
    },
    defaultRuntime: 'agy',
  });
  t.after(() => running.stop());
  running.gate.setMode('full');
  running.ledger.setSetting('worker.config.agy', JSON.stringify({ approvalMode: 'full-access' }));

  const task = running.tasks.start({ title: '定位审批链', goal: '查源码' });
  let pendingCardId: string | undefined;
  for (let i = 0; i < 200; i++) {
    const found = running.gate.list().find((c) => c.taskId === task.id);
    if (found) {
      pendingCardId = found.id;
      break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(pendingCardId);

  const toolText = (msg: { content?: unknown } | undefined): string =>
    Array.isArray(msg?.content)
      ? msg.content
          .flatMap((b) =>
            b && typeof b === 'object' && (b as { type?: unknown }).type === 'text'
              ? [String((b as { text?: unknown }).text ?? '')]
              : [],
          )
          .join('\n')
      : '';

  let aboutSeen = '';
  let statusSeen = '';
  let taskSeen = '';
  faux.setResponses([
    (ctx) => {
      aboutSeen = JSON.stringify(ctx.messages.at(-1));
      return fauxAssistantMessage([fauxToolCall('get_status', {})], { stopReason: 'toolUse' });
    },
    (ctx) => {
      statusSeen = toolText(ctx.messages.at(-1));
      return fauxAssistantMessage([fauxToolCall('read_task', { id: task.id })], {
        stopReason: 'toolUse',
      });
    },
    (ctx) => {
      taskSeen = toolText(ctx.messages.at(-1));
      return fauxAssistantMessage([fauxText('已核实这是 agy 原生审批卡。')]);
    },
  ]);

  await running.assistant.send('为什么还弹审批', { approvalId: pendingCardId! });
  for (let i = 0; i < 400 && running.assistant.view().replying; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.match(aboutSeen, /Runtime: agy/);
  assert.match(aboutSeen, /external worker native permission request/);
  assert.match(aboutSeen, /Worker configured approval mode: full-access/);
  assert.match(statusSeen, /"approvalPolicy"/);
  assert.match(statusSeen, /"standingGrantsApplicable": false/);
  assert.match(statusSeen, /"approvalMode": "full-access"/);
  assert.match(statusSeen, /"governedBy": "worker-native"/);
  assert.match(taskSeen, /"workerApprovalMode": "full-access"/);
  assert.match(taskSeen, /"approvalSummary"/);
  assert.match(taskSeen, /permission denied by user on rg foo/);

  // Denying the pending card settles the task as failed and exposes the denial in read_task.
  running.gate.decide(pendingCardId!, 'deny');
  const settled = (await running.tasks.settled(task.id))!;
  assert.equal(settled.status, 'failed');

  // Quoting an assistant message whose earlier tool step in the same turn failed attaches failed-tool diagnostics.
  const uMsg = running.ledger.chat.append({
    role: 'user',
    body: { role: 'user', content: '查一下仓库', timestamp: Date.now() },
    text: '查一下仓库',
  });
  running.ledger.chat.append({
    role: 'assistant',
    body: { role: 'assistant', content: [], stopReason: 'toolUse', timestamp: Date.now() },
    text: '',
    activity: [
      {
        tool: 'search_github_issues',
        label: '查询了 sst/opencode 的 issue 和 PR',
        status: 'failed',
        detail: 'Invalid search query',
      },
    ],
  });
  const finalMsg = running.ledger.chat.append({
    role: 'assistant',
    body: {
      role: 'assistant',
      content: [{ type: 'text', text: '结论如下。' }],
      stopReason: 'stop',
      timestamp: Date.now(),
    },
    text: '结论如下。',
  });
  assert.ok(uMsg.id < finalMsg.id);
  let quotedMsgSeen = '';
  faux.setResponses([
    (ctx) => {
      quotedMsgSeen = JSON.stringify(ctx.messages.at(-1));
      return fauxAssistantMessage([fauxText('是仓库更名导致上次查询失败。')]);
    },
  ]);
  await running.assistant.send('这次的为什么失败', { messageId: finalMsg.id });
  for (let i = 0; i < 400 && running.assistant.view().replying; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.match(quotedMsgSeen, /Turn failed tool calls/);
  assert.match(quotedMsgSeen, /sst\/opencode/);
});

test('contextMessageIds preserves [about] card context and stages attachments from selected prior turns', async (t) => {
  const base = tempDir(t);
  let capturedPrompt = '';
  let capturedImageCount = 0;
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
      model: { ...faux.getModel(), input: ['text', 'image'] },
      apiKey: 'test-key',
    }),
    runtimes: {
      codex: {
        name: 'codex',
        async run(turn) {
          capturedPrompt = turn.prompt;
          capturedImageCount = turn.images?.length ?? 0;
          return { stopReason: 'end_turn', text: '已分析。' };
        },
      },
    },
    defaultRuntime: 'codex',
  });
  t.after(() => running.stop());
  running.gate.setMode('full');

  // Create a real waiting task/approval so turn 1 can carry a genuine [about] approval card.
  const dummyTask = running.ledger.tasks.create({
    title: '前置任务',
    goal: '测试',
    runtime: 'codex',
    repository: '',
  });
  running.ledger.db
    .prepare(
      `INSERT INTO approval
         (id, task_id, runtime, actor, tool, effect, what, target, preview, why,
          reversible, confirm_floor, scope, state, created_at, once_only)
       VALUES ('a-card-1', ?, 'codex', 'worker:codex', 'acp.execute', 'external-write',
               '运行命令：find .', '任务工作区', 'find . -maxdepth 3', '命令可能改动工作区以外的东西',
               0, 0, 'acp.execute:find .', 'waiting', ?, 1)`,
    )
    .run(dummyTask.id, Date.now());

  const png1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
  );
  const shot = running.assistant.uploadAttachment(png1x1, 'image/png', 'settings.png');

  const waitIdle = async () => {
    for (let i = 0; i < 400 && running.assistant.view().replying; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  // Turn 1: user asks about approval card.
  faux.setResponses([fauxAssistantMessage([fauxText('先看看你的设置。')])]);
  const turn1 = await running.assistant.send('为什么弹审批', { approvalId: 'a-card-1' });
  await waitIdle();

  // Turn 2: user uploads a settings screenshot.
  faux.setResponses([fauxAssistantMessage([fauxText('看到截图了，我需要查源码。')])]);
  const turn2 = await running.assistant.send('设置也是完全放行', undefined, [shot.id]);
  await waitIdle();

  // Turn 3: short trigger with NO [about] and NO attachments; assistant references turn1 + turn2 via contextMessageIds.
  faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall('start_task', {
          title: '查审批原因',
          goal: '排查为何完全放行仍弹出 find 审批卡。',
          contextMessageIds: [turn1.id, turn2.id],
        }),
      ],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage([fauxText('已开始排查任务。')]),
  ]);
  await running.assistant.send('你帮我实际查下吧');
  await waitIdle();

  const started = running.ledger.tasks.list().find((item) => item.title === '查审批原因');
  assert.ok(started);
  await running.tasks.settled(started.id);
  assert.match(capturedPrompt, /a-card-1/);
  assert.match(capturedPrompt, /find \. -maxdepth 3/);
  assert.equal(capturedImageCount, 1);
});

const lineup = (pauseAfter = false) => ({
  title: '登录',
  goal: '做出登录。',
  repository: 'acme/web',
  assignments: [
    { title: '起草方案', instruction: '写一份登录方案。', runtime: 'pi', pauseAfter },
    { title: '实现', instruction: '按方案实现登录。', runtime: 'codex' },
  ],
});

test('several agents the user named start without a card in Auto, once the whole lineup was checked', async (t) => {
  const { running, script, say, idle } = await setup(t);
  let judged = '';
  script(
    fauxAssistantMessage([fauxToolCall('start_task', lineup())], { stopReason: 'toolUse' }),
    (context) => {
      judged = JSON.stringify(context.messages);
      return fauxAssistantMessage([fauxText('{"fits": true, "reason": "你说了谁做什么"}')]);
    },
    fauxAssistantMessage([fauxText('pi 先起草，然后交给 codex。')]),
  );
  await say('让 pi 给 acme/web 起草登录方案，交给 codex 实现');
  await idle();

  assert.equal(running.gate.list().length, 0);
  assert.match(judged, /1\. pi：起草方案。写一份登录方案。/);
  assert.match(judged, /2\. codex：实现。按方案实现登录。/);
  const [task] = running.ledger.tasks.list();
  const done = (await running.tasks.settled(task!.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(
    running.ledger.tasks.turns(task!.id).map((turn) => [turn.runtime, turn.reply]),
    [
      ['pi', '已完成调研。'],
      ['codex', '已修复并补齐测试。'],
    ],
  );
});

test('a lineup card names every agent, and a pause is handed over from the conversation', async (t) => {
  const { running, script, say, api, idle } = await setup(t);
  running.gate.setMode('ask');
  script(
    fauxAssistantMessage([fauxToolCall('start_task', lineup(true))], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('请确认。')]),
  );
  await say('让 pi 起草登录方案，先给我看，再交给 codex 实现');
  await idle();
  const [card] = running.gate.list();
  assert.deepEqual(
    card!.proposal?.assignments?.map((part) => [part.runtime, part.title, part.pauseAfter]),
    [
      ['pi', '起草方案', true],
      ['codex', '实现', undefined],
    ],
  );
  assert.match(card!.preview, /1\. pi：起草方案（做完先给你看）。/);
  // codex runs commands by asking, pi never asks: the card says what any of them may ask.
  assert.ok(card!.proposal?.willAsk.includes('运行终端命令'));
  const started = (await (
    await api(`/approvals/${card!.id}/decision`, {
      method: 'POST',
      body: JSON.stringify({ answer: 'once' }),
    })
  ).json()) as Approval;
  const id = started.proposal!.taskId!;
  assert.equal((await running.tasks.settled(id))!.status, 'waiting');

  running.gate.setMode('full');
  script(
    fauxAssistantMessage(
      [fauxToolCall('instruct_task', { id, instruction: '先做手机端', handover: true })],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage([fauxText('交给 codex 了。')]),
  );
  await say('可以，先做手机端');
  await idle();
  const done = (await running.tasks.settled(id))!;
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(
    running.ledger.tasks.turns(id).map((turn) => [turn.runtime, turn.prompt]),
    [
      ['pi', '做出登录。'],
      ['codex', '先做手机端'],
    ],
  );
});

test('a lineup with an agent that is not there is refused before anything starts', async (t) => {
  const { running, script, say, idle } = await setup(t);
  let told = '';
  const bad = lineup();
  bad.assignments[1]!.runtime = 'claude';
  script(
    fauxAssistantMessage([fauxToolCall('start_task', bad)], { stopReason: 'toolUse' }),
    (context) => {
      told = JSON.stringify(context.messages);
      return fauxAssistantMessage([fauxText('claude 现在用不了。')]);
    },
  );
  await say('让 pi 起草，claude 实现');
  await idle();
  assert.match(told, /没有这个 runtime：claude/);
  assert.equal(running.gate.list().length, 0);
  assert.equal(running.ledger.tasks.list().length, 0);
});

test('another agent joins a finished task from the conversation, judged against what the user said', async (t) => {
  const { running, script, say, api, idle } = await setup(t);
  const task = running.tasks.start({ title: '登录', goal: '做出登录。', runtime: 'pi' });
  await running.tasks.settled(task.id);
  const add = {
    id: task.id,
    assignments: [{ title: '审查', instruction: '审查现有改动。', runtime: 'codex' }],
  };
  let judged = '';
  running.gate.setMode('auto');
  script(
    fauxAssistantMessage([fauxToolCall('assign_task', add)], { stopReason: 'toolUse' }),
    (context) => {
      judged = JSON.stringify(context.messages);
      return fauxAssistantMessage([fauxText('{"fits": false, "reason": "你没有说要审查"}')]);
    },
    fauxAssistantMessage([fauxText('请确认。')]),
  );
  await say('登录做得怎么样');
  await idle();
  assert.match(judged, /登录 · pi › codex/);
  assert.match(judged, /1\. codex：审查。审查现有改动。/);
  const [card] = running.gate.list();
  assert.equal(card!.what, '让 codex 接着做任务「登录」');
  assert.equal(running.ledger.tasks.get(task.id)!.assignments, undefined, 'nothing yet');
  const answered = await api(`/approvals/${card!.id}/decision`, {
    method: 'POST',
    body: JSON.stringify({ answer: 'once' }),
  });
  assert.equal(answered.status, 200);
  await idle();
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(
    done.assignments?.map((part) => [part.runtime, part.title]),
    [
      ['pi', '登录'],
      ['codex', '审查'],
    ],
  );
  assert.equal(running.ledger.tasks.list().length, 1, 'the same task');
});

test('agents that work at the same time are named so on the card, and refused where they cannot', async (t) => {
  const { running, script, say, api, idle } = await setup(t);
  running.gate.setMode('ask');
  const together = {
    title: '方案',
    goal: '各出一版登录方案。',
    assignments: [
      { title: '方案甲', instruction: '出一版。', runtime: 'pi' },
      { title: '方案乙', instruction: '也出一版。', runtime: 'codex', together: true },
    ],
  };
  script(
    fauxAssistantMessage([fauxToolCall('start_task', together)], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('请确认。')]),
  );
  await say('让 pi 和 codex 各出一版登录方案');
  await idle();
  const [card] = running.gate.list();
  assert.match(card!.preview, /2\. codex：方案乙（和上一个同时）。/);
  const started = (await (
    await api(`/approvals/${card!.id}/decision`, {
      method: 'POST',
      body: JSON.stringify({ answer: 'once' }),
    })
  ).json()) as Approval;
  const id = started.proposal!.taskId!;
  const done = (await running.tasks.settled(id))!;
  assert.equal(done.status, 'done', done.error);
  assert.match(done.summary!, /## pi 方案甲[^]*## codex 方案乙/);

  // The first added agent follows what is there; it cannot join it halfway.
  let told = '';
  const add = { id, assignments: [{ ...together.assignments[1]!, title: '再来' }] };
  script(
    fauxAssistantMessage([fauxToolCall('assign_task', add)], { stopReason: 'toolUse' }),
    (context) => {
      told = JSON.stringify(context.messages);
      return fauxAssistantMessage([fauxText('只能接在后面。')]);
    },
  );
  await say('再让 codex 同时出一版');
  await idle();
  assert.match(told, /新加的第一个 agent 只能接在现在的后面/);
  assert.equal(running.gate.list().length, 0);
});

test('a proposal raised before a turn errors or aborts still binds onto a visible assistant message', async (t) => {
  const { running, script, say, api, idle } = await setup(t);
  running.gate.setMode('ask');
  script(
    fauxAssistantMessage(
      [
        fauxToolCall('start_task', {
          title: '中途异常的提案',
          goal: '先提提案，随后本轮异常中断',
        }),
        fauxToolCall('list_tasks', {}),
      ],
      { stopReason: 'toolUse' },
    ),
    // Second model step throws, forcing the turn's catch path if turn_end hasn't fired, or error recovery.
    () => {
      throw new Error('simulated upstream disconnect');
    },
  );

  await say('帮我开个任务');
  await idle();

  const [card] = running.gate.list();
  assert.ok(card, 'proposal card was raised before the failure');
  const view = (await (await api('/assistant')).json()) as AssistantState;
  const boundMsg = view.messages.find((m) => m.proposals?.some((p) => p.approvalId === card.id));
  assert.ok(
    boundMsg,
    'raised proposal must bind onto a visible ChatMessage instead of remaining NULL',
  );
});
