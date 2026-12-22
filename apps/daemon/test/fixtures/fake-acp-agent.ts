// A scripted ACP agent for tests: it asks to run one command, and when allowed, writes a file and
// commits it in its working directory, as a coding agent would. FAKE_AGENT_HANG makes it wait
// after asking until it is cancelled. FAKE_AGENT_CHILD names a file to write the id of a
// long-running child it starts, as a dev server or test watcher would be.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import {
  agent,
  ndJsonStream,
  PROTOCOL_VERSION,
  type RequestPermissionResponse,
} from '@agentclientprotocol/sdk';

const stream = ndJsonStream(
  Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
  Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
);
let cwd = process.cwd();
let mode = 'default';
let cancelled: () => void = () => {};
const skipPermissions = process.argv.includes('--dangerously-skip-permissions');

if (process.env.FAKE_AGENT_CHILD) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    // Node ends its own children with it on Windows (a job object); an agent written in anything
    // else does not, so the child leaves that job. On Unix it stays in the agent's process group.
    detached: process.platform === 'win32',
    windowsHide: true,
  });
  writeFileSync(process.env.FAKE_AGENT_CHILD, String(child.pid));
}

const app = agent({ name: 'fake' })
  .onRequest('initialize', () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: {},
    authMethods: [],
  }))
  .onRequest('session/new', ({ params }) => {
    cwd = params.cwd;
    return {
      sessionId: 'fake-session',
      modes: {
        currentModeId: 'auto',
        availableModes: [
          { id: 'default', name: 'Default' },
          { id: 'auto', name: 'Auto' },
        ],
      },
      models: {
        currentModelId: 'fake-default-model',
        availableModels: [{ modelId: 'fake-default-model', name: 'Fake Default' }],
      },
    };
  })
  .onRequest('session/set_mode', ({ params }) => {
    mode = params.modeId;
    return {};
  })
  .onNotification('session/cancel', () => cancelled())
  .onRequest('session/prompt', async ({ params, client }) => {
    const sessionId = params.sessionId;
    const updateFor = (targetSessionId: string, u: object) =>
      client.notify('session/update', { sessionId: targetSessionId, update: u as never });
    const update = (u: object) => updateFor(sessionId, u);
    if (process.env.FAKE_AGENT_NARRATION) {
      await update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: process.env.FAKE_AGENT_NARRATION },
      });
    }
    if (process.env.FAKE_AGENT_SUBAGENT) {
      await update({
        sessionUpdate: 'plan',
        entries: [{ content: 'Main plan step', priority: 'medium', status: 'in_progress' }],
      });
      await update({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Main thought.' },
      });
    }
    const toolCall = {
      toolCallId: 'call-1',
      title: 'npm test',
      kind: 'execute' as const,
      status: 'pending' as const,
      rawInput: { CommandLine: 'npm test' },
    };
    await update({ sessionUpdate: 'tool_call', ...toolCall });
    let allowed = skipPermissions;
    if (!skipPermissions) {
      const answer = client.request('session/request_permission', {
        sessionId,
        toolCall,
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'always', name: 'Always', kind: 'allow_always' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      });
      const outcome: RequestPermissionResponse | 'cancelled' = await Promise.race([
        answer as Promise<RequestPermissionResponse>,
        new Promise<'cancelled'>((resolve) => (cancelled = () => resolve('cancelled'))),
      ]);
      if (outcome === 'cancelled') return { stopReason: 'cancelled' };
      allowed = outcome.outcome.outcome === 'selected' && outcome.outcome.optionId === 'allow';
    }
    if (process.env.FAKE_AGENT_SUBAGENT && allowed) {
      const subId = 'sub-session-1';
      await update({
        sessionUpdate: 'subagent_update',
        sessionId: subId,
        title: 'Helper subagent',
        state: { state: 'running' },
      });
      await updateFor(subId, {
        sessionUpdate: 'plan',
        entries: [{ content: 'Subagent internal plan', priority: 'medium', status: 'in_progress' }],
      });
      await updateFor(subId, {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Subagent hidden thought.' },
      });
      await updateFor(subId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Subagent hidden reply.' },
      });
      // Reuse the same toolCallId ('call-1') inside the subagent session to verify non-colliding
      // permission routing, step IDs, and settlement.
      const subToolCall = {
        toolCallId: 'call-1',
        title: 'pnpm lint',
        kind: 'execute' as const,
        status: 'pending' as const,
        rawInput: { CommandLine: 'pnpm lint' },
      };
      await updateFor(subId, { sessionUpdate: 'tool_call', ...subToolCall });
      if (!skipPermissions) {
        await client.request('session/request_permission', {
          sessionId: subId,
          toolCall: subToolCall,
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        });
      }
      await updateFor(subId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'lint ok' } }],
      });
      await updateFor(subId, {
        sessionUpdate: 'usage_update',
        used: 60,
        size: 1000,
        _meta: { usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } },
      });
    }
    if (!allowed) {
      await update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'failed' });
      await update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `Could not run the tests (mode ${mode}).` },
      });
      return { stopReason: 'end_turn' };
    }
    if (process.env.FAKE_AGENT_HANG) await new Promise<void>((resolve) => (cancelled = resolve));
    await update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: '1 passing' } }],
    });
    // In a task's folder of several repositories, commit in each one AGENTS.md says may change.
    const agents = join(cwd, 'AGENTS.md');
    const dirs =
      !existsSync(join(cwd, '.git')) && existsSync(agents)
        ? [
            ...readFileSync(agents, 'utf8').matchAll(/^- `([^`]+)\/`: .*You may change it\.$/gm),
          ].map((m) => join(cwd, m[1]!))
        : [cwd];
    for (const dir of dirs) {
      writeFileSync(join(dir, 'fix.txt'), 'fixed\n');
      execFileSync('git', ['add', 'fix.txt'], { cwd: dir });
      execFileSync(
        'git',
        [
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@example.com',
          'commit',
          '-qm',
          'fix: the flaky test',
        ],
        { cwd: dir },
      );
    }
    await update({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `Fixed the flaky test (mode ${mode}).` },
    });
    return {
      stopReason: 'end_turn',
      usage: {
        inputTokens: 120,
        cachedReadTokens: 800,
        outputTokens: 40,
        thoughtTokens: 30,
        totalTokens: 990,
      },
    };
  });

await app.connectWith(stream, () => new Promise(() => {}));
