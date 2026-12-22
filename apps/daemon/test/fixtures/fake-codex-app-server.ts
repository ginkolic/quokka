// A fake `codex app-server --stdio` speaking JSON-RPC 2.0 over NDJSON for unit and integration tests.
import { writeFileSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

interface FakeAction {
  kind: 'command' | 'fileChange' | 'permissions';
  id?: string;
  command?: string;
  cwd?: string;
  changes?: { path: string; diff?: string }[];
  reason?: string;
  grantRoot?: string;
  permissions?: Record<string, unknown>;
  /** When true, runs inside sandbox without sending a requestApproval RPC. */
  skipApproval?: boolean;
  commandActions?: Record<string, unknown>[];
  networkApprovalContext?: Record<string, unknown>;
  additionalPermissions?: Record<string, unknown>;
}

interface FakeSubagent {
  threadId: string;
  turnId: string;
  /** Runs a subagent fileChange approval using the given itemId to verify non-colliding approval routing. */
  fileChange?: { itemId: string; path: string; diff?: string };
  /** Runs an autonomous sandbox command in the subagent thread. */
  autonomousCommand?: { itemId: string; command: string };
  plan?: { step: string; status: string }[];
  thought?: string;
  reply?: string;
  /** Terminal status emitted on the subagent's `turn/completed` (defaults to `'completed'`). */
  status?: 'completed' | 'failed' | 'interrupted';
  errorMessage?: string;
  /** Optional `thread/tokenUsage/updated` payload for the subagent thread. */
  usage?: { inputTokens: number; cachedInputTokens?: number; outputTokens: number };
  /** When true, leaves the subagent running (emits `turn/started` without `turn/completed`). */
  keepRunning?: boolean;
}

interface FakeCodexScenario {
  models?: Record<string, unknown>[];
  config?: Record<string, unknown>;
  threadId?: string;
  failResume?: boolean;
  actions?: FakeAction[];
  /** Actions run after subagents finish, proving the app-server stayed alive. */
  postSubagentActions?: FakeAction[];
  subagents?: FakeSubagent[];
  /** Emit a stray `turn/completed` on the main thread with a different turnId mid-turn. */
  strayMainTurnCompletedId?: string;
  /** Main thread `turn/plan/updated` emitted after subagents. */
  mainPlan?: { step: string; status: string }[];
  /** Main thread reasoning text emitted before completion. */
  mainThought?: string;
  /** When true, emit interleaved main + duplicate main token usage updates around subagents. */
  emitInterleavedUsage?: boolean;
  reply?: string;
  failTurnMessage?: string;
  hang?: boolean;
  recordFile?: string;
}

const scenario: FakeCodexScenario = process.env['FAKE_CODEX_SCENARIO']
  ? (JSON.parse(process.env['FAKE_CODEX_SCENARIO']) as FakeCodexScenario)
  : {};

const emit = (obj: Record<string, unknown>) => {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
};

let serverReqSeq = 0;
const pendingServerReqs = new Map<number, (result: Record<string, unknown>) => void>();
const sendServerRequest = (method: string, params: Record<string, unknown>) =>
  new Promise<Record<string, unknown>>((resolve) => {
    const id = ++serverReqSeq;
    pendingServerReqs.set(id, resolve);
    emit({ jsonrpc: '2.0', id, method, params });
  });

const recorded: Record<string, unknown> = {
  requests: [],
  approvals: [],
};
const saveRecord = () => {
  if (scenario.recordFile) {
    writeFileSync(scenario.recordFile, JSON.stringify(recorded, null, 2));
  }
};

let activeThreadId = scenario.threadId ?? 'thr_test_1';
let activeModel = 'gpt-6-luna';
let activeEffort = 'medium';
let interrupted = false;

const defaultModels = scenario.models ?? [
  {
    id: 'gpt-6-luna',
    model: 'gpt-6-luna',
    displayName: 'GPT-6-Luna',
    hidden: false,
    isDefault: true,
    defaultReasoningEffort: 'medium',
    inputModalities: ['text', 'image'],
    supportedReasoningEfforts: [
      { reasoningEffort: 'low' },
      { reasoningEffort: 'medium' },
      { reasoningEffort: 'high' },
      { reasoningEffort: 'xhigh' },
      { reasoningEffort: 'max' },
    ],
  },
  {
    id: 'gpt-5.6-terra',
    model: 'gpt-5.6-terra',
    displayName: 'GPT-5.6-Terra',
    hidden: false,
    isDefault: false,
    defaultReasoningEffort: 'high',
    inputModalities: ['text', 'image'],
    supportedReasoningEfforts: [
      { reasoningEffort: 'low' },
      { reasoningEffort: 'high' },
      { reasoningEffort: 'ultra' },
    ],
  },
  {
    id: 'hidden-internal',
    model: 'hidden-internal',
    displayName: 'Hidden Model',
    hidden: true,
    isDefault: false,
    supportedReasoningEfforts: [],
  },
];

async function runAction(threadId: string, turnId: string, act: FakeAction, fallbackId: string) {
  const itemId = act.id ?? fallbackId;
  if (act.kind === 'command') {
    emit({
      jsonrpc: '2.0',
      method: 'item/started',
      params: {
        threadId,
        turnId,
        item: {
          id: itemId,
          type: 'commandExecution',
          command: act.command ?? 'echo hi',
          cwd: act.cwd ?? process.cwd(),
          ...(act.commandActions ? { commandActions: act.commandActions } : {}),
          status: 'inProgress',
        },
      },
    });
    let accepted = true;
    if (!act.skipApproval) {
      const res = await sendServerRequest('item/commandExecution/requestApproval', {
        kind: 'command',
        threadId,
        turnId,
        itemId,
        startedAtMs: Date.now(),
        environmentId: null,
        command: act.command ?? 'echo hi',
        cwd: act.cwd ?? process.cwd(),
        ...(act.reason ? { reason: act.reason } : {}),
        ...(act.networkApprovalContext
          ? { networkApprovalContext: act.networkApprovalContext }
          : {}),
        ...(act.additionalPermissions ? { additionalPermissions: act.additionalPermissions } : {}),
      });
      (recorded['approvals'] as unknown[]).push({ kind: 'command', threadId, itemId, res });
      saveRecord();
      accepted = res['decision'] === 'accept';
    }
    emit({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId,
        turnId,
        item: {
          id: itemId,
          type: 'commandExecution',
          command: act.command ?? 'echo hi',
          cwd: act.cwd ?? process.cwd(),
          ...(act.commandActions ? { commandActions: act.commandActions } : {}),
          status: accepted ? 'completed' : 'declined',
          aggregatedOutput: accepted ? 'ok' : 'denied',
        },
      },
    });
  } else if (act.kind === 'fileChange') {
    emit({
      jsonrpc: '2.0',
      method: 'item/started',
      params: {
        threadId,
        turnId,
        item: {
          id: itemId,
          type: 'fileChange',
          changes: act.changes ?? [],
          status: 'inProgress',
        },
      },
    });
    let accepted = true;
    if (!act.skipApproval) {
      const res = await sendServerRequest('item/fileChange/requestApproval', {
        threadId,
        turnId,
        itemId,
        startedAtMs: Date.now(),
        reason: act.reason ?? null,
        grantRoot: act.grantRoot ?? null,
      });
      (recorded['approvals'] as unknown[]).push({ kind: 'fileChange', threadId, itemId, res });
      saveRecord();
      accepted = res['decision'] === 'accept';
    }
    emit({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId,
        turnId,
        item: {
          id: itemId,
          type: 'fileChange',
          changes: act.changes ?? [],
          status: accepted ? 'completed' : 'declined',
        },
      },
    });
  } else if (act.kind === 'permissions') {
    const res = await sendServerRequest('item/permissions/requestApproval', {
      threadId,
      turnId,
      itemId,
      reason: act.reason ?? 'network access',
      permissions: act.permissions ?? { network: { enabled: true } },
    });
    (recorded['approvals'] as unknown[]).push({ kind: 'permissions', threadId, itemId, res });
    saveRecord();
  }
}

async function runSubagent(sub: FakeSubagent) {
  emit({
    jsonrpc: '2.0',
    method: 'turn/started',
    params: { threadId: sub.threadId, turn: { id: sub.turnId } },
  });
  if (sub.plan) {
    emit({
      jsonrpc: '2.0',
      method: 'turn/plan/updated',
      params: { threadId: sub.threadId, turnId: sub.turnId, plan: sub.plan },
    });
  }
  if (sub.thought) {
    emit({
      jsonrpc: '2.0',
      method: 'item/reasoning/summaryTextDelta',
      params: {
        threadId: sub.threadId,
        turnId: sub.turnId,
        itemId: 'sub_reason',
        delta: sub.thought,
      },
    });
    emit({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: sub.threadId,
        turnId: sub.turnId,
        item: { id: 'sub_reason', type: 'reasoning', summary: [sub.thought] },
      },
    });
  }
  if (sub.fileChange) {
    await runAction(
      sub.threadId,
      sub.turnId,
      {
        kind: 'fileChange',
        id: sub.fileChange.itemId,
        changes: [
          {
            path: sub.fileChange.path,
            ...(sub.fileChange.diff ? { diff: sub.fileChange.diff } : {}),
          },
        ],
      },
      sub.fileChange.itemId,
    );
  }
  if (sub.autonomousCommand) {
    await runAction(
      sub.threadId,
      sub.turnId,
      {
        kind: 'command',
        id: sub.autonomousCommand.itemId,
        command: sub.autonomousCommand.command,
        skipApproval: true,
      },
      sub.autonomousCommand.itemId,
    );
  }
  if (sub.usage) {
    emit({
      jsonrpc: '2.0',
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: sub.threadId,
        turnId: sub.turnId,
        tokenUsage: {
          total: sub.usage,
          last: sub.usage,
        },
      },
    });
  }
  if (sub.reply) {
    emit({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { threadId: sub.threadId, turnId: sub.turnId, itemId: 'msg_1', delta: sub.reply },
    });
    emit({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: sub.threadId,
        turnId: sub.turnId,
        item: { id: 'msg_1', type: 'agentMessage', text: sub.reply },
      },
    });
  }
  if (!sub.keepRunning) {
    const status = sub.status ?? 'completed';
    emit({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: {
        threadId: sub.threadId,
        turn: {
          id: sub.turnId,
          status,
          ...(sub.errorMessage ? { error: { message: sub.errorMessage } } : {}),
        },
      },
    });
  }
}

async function runTurn(threadId: string, turnId: string) {
  emit({ jsonrpc: '2.0', method: 'turn/started', params: { threadId, turn: { id: turnId } } });

  for (let i = 0; i < (scenario.actions ?? []).length; i++) {
    if (interrupted) break;
    await runAction(threadId, turnId, scenario.actions![i]!, `item_${i + 1}`);
  }

  if (scenario.emitInterleavedUsage) {
    emit({
      jsonrpc: '2.0',
      method: 'thread/tokenUsage/updated',
      params: {
        threadId,
        turnId,
        tokenUsage: {
          total: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 30 },
          last: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 30 },
        },
      },
    });
  }

  for (const sub of scenario.subagents ?? []) {
    if (interrupted) break;
    await runSubagent(sub);
  }

  if (scenario.strayMainTurnCompletedId && !interrupted) {
    emit({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: {
        threadId,
        turn: { id: scenario.strayMainTurnCompletedId, status: 'completed' },
      },
    });
  }

  if (scenario.emitInterleavedUsage && !interrupted) {
    // Re-emit identical main thread total after subagent usage to test per-thread dedup,
    // then emit a second main call.
    emit({
      jsonrpc: '2.0',
      method: 'thread/tokenUsage/updated',
      params: {
        threadId,
        turnId,
        tokenUsage: {
          total: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 30 },
          last: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 30 },
        },
      },
    });
    emit({
      jsonrpc: '2.0',
      method: 'thread/tokenUsage/updated',
      params: {
        threadId,
        turnId,
        tokenUsage: {
          total: { inputTokens: 250, cachedInputTokens: 70, outputTokens: 80 },
          last: { inputTokens: 150, cachedInputTokens: 50, outputTokens: 50 },
        },
      },
    });
  }

  if (scenario.postSubagentActions && !interrupted) {
    // Yield briefly so a buggy client that mistakenly closed stdin on subagent `turn/completed`
    // would already have killed this server before post-subagent work runs.
    await new Promise((r) => setTimeout(r, 40));
    for (let i = 0; i < scenario.postSubagentActions.length; i++) {
      if (interrupted) break;
      await runAction(threadId, turnId, scenario.postSubagentActions[i]!, `post_item_${i + 1}`);
    }
  }

  if (scenario.mainPlan && !interrupted) {
    emit({
      jsonrpc: '2.0',
      method: 'turn/plan/updated',
      params: { threadId, turnId, plan: scenario.mainPlan },
    });
  }

  if (scenario.mainThought && !interrupted) {
    emit({
      jsonrpc: '2.0',
      method: 'item/reasoning/summaryTextDelta',
      params: { threadId, turnId, itemId: 'main_reason', delta: scenario.mainThought },
    });
    emit({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId,
        turnId,
        item: { id: 'main_reason', type: 'reasoning', summary: [scenario.mainThought] },
      },
    });
  }

  if (scenario.hang && !interrupted) {
    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (interrupted) {
          clearInterval(check);
          resolve();
        }
      }, 20);
    });
  }

  if (interrupted) {
    emit({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId, turn: { id: turnId, status: 'interrupted' } },
    });
    return;
  }

  if (scenario.failTurnMessage) {
    emit({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: {
        threadId,
        turn: { id: turnId, status: 'failed', error: { message: scenario.failTurnMessage } },
      },
    });
    return;
  }

  const reply = scenario.reply ?? 'codex done';
  emit({
    jsonrpc: '2.0',
    method: 'item/agentMessage/delta',
    params: { threadId, turnId, itemId: 'msg_1', delta: reply },
  });
  emit({
    jsonrpc: '2.0',
    method: 'item/completed',
    params: { threadId, turnId, item: { id: 'msg_1', type: 'agentMessage', text: reply } },
  });
  emit({
    jsonrpc: '2.0',
    method: 'turn/completed',
    params: { threadId, turn: { id: turnId, status: 'completed' } },
  });
}

function handleMessage(msg: Record<string, unknown>) {
  if (msg['method'] === undefined && msg['id'] !== undefined) {
    const id = Number(msg['id']);
    const resolver = pendingServerReqs.get(id);
    if (resolver) {
      pendingServerReqs.delete(id);
      resolver((msg['result'] as Record<string, unknown>) ?? {});
    }
    return;
  }

  const method = String(msg['method'] ?? '');
  const id = msg['id'] as string | number | undefined;
  const params = (msg['params'] as Record<string, unknown>) ?? {};

  (recorded['requests'] as unknown[]).push({ method, params });
  saveRecord();

  if (method === 'initialized') return;
  if (id === undefined) return;

  if (method === 'initialize') {
    emit({ jsonrpc: '2.0', id, result: { userAgent: 'fake-codex/0.169.0' } });
    return;
  }
  if (method === 'model/list') {
    emit({ jsonrpc: '2.0', id, result: { data: defaultModels } });
    return;
  }
  if (method === 'config/read') {
    emit({
      jsonrpc: '2.0',
      id,
      result: {
        config: scenario.config ?? { model: 'gpt-6-luna', model_reasoning_effort: 'high' },
      },
    });
    return;
  }
  if (method === 'thread/start') {
    if (typeof params['model'] === 'string') activeModel = params['model'];
    emit({
      jsonrpc: '2.0',
      id,
      result: {
        thread: { id: activeThreadId },
        model: activeModel,
        reasoningEffort: activeEffort,
      },
    });
    return;
  }
  if (method === 'thread/resume') {
    if (scenario.failResume) {
      emit({ jsonrpc: '2.0', id, error: { code: -32000, message: 'thread not found' } });
      return;
    }
    if (typeof params['threadId'] === 'string') activeThreadId = params['threadId'];
    if (typeof params['model'] === 'string') activeModel = params['model'];
    emit({
      jsonrpc: '2.0',
      id,
      result: {
        thread: { id: activeThreadId },
        model: activeModel,
        reasoningEffort: activeEffort,
      },
    });
    return;
  }
  if (method === 'turn/start') {
    if (typeof params['model'] === 'string') activeModel = params['model'];
    if (typeof params['effort'] === 'string') activeEffort = params['effort'];
    const turnId = 'turn_1';
    emit({ jsonrpc: '2.0', id, result: { turn: { id: turnId } } });
    void runTurn(String(params['threadId'] ?? activeThreadId), turnId);
    return;
  }
  if (method === 'turn/interrupt') {
    interrupted = true;
    emit({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  emit({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method: ${method}` } });
}

const decoder = new StringDecoder('utf8');
let buffer = '';
process.stdin.on('data', (chunk: Buffer) => {
  buffer += decoder.write(chunk);
  for (;;) {
    const idx = buffer.indexOf('\n');
    if (idx < 0) break;
    const line = buffer.slice(0, idx).replace(/\r$/, '');
    buffer = buffer.slice(idx + 1);
    if (!line.trim()) continue;
    try {
      handleMessage(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // Ignore malformed lines in fixture.
    }
  }
});
process.stdin.on('end', () => {
  process.exit(0);
});
