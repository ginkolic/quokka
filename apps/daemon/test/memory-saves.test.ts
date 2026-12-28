// Evidence per fact, what age does to an entry, and saving what the user asked for (PRODUCT 3.4).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai';
import type { AssistantRuntime } from '../src/assistant/config.ts';
import { startDaemon } from '../src/daemon.ts';
import { parseDreamPlan } from '../src/memory/dream.ts';
import { factId } from '../src/memory/facts.ts';
import { asksToRemember } from '../src/memory/request.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { tempDir } from './helpers.ts';

const DAY = 24 * 60 * 60_000;
const T0 = Date.UTC(2026, 10, 1, 10);
const chat = (id: string) => [{ kind: 'chat' as const, id }];

function open(t: { after(fn: () => unknown): void }) {
  const ledger = Ledger.open(join(tempDir(t as never), 'ledger.sqlite'));
  t.after(() => ledger.close());
  return ledger.memory;
}

test('one observation is never evidence for another at the same URI', (t) => {
  const memory = open(t);
  const uri = 'repos/acme/app';
  const node = memory.observe({
    uri,
    facts: [{ text: '用 pnpm 跑测试', sourceRefs: chat('1') }],
    now: T0,
  })!;
  memory.observe({
    uri,
    facts: [{ text: '喜欢小提交', sourceRefs: chat('2') }],
    now: T0 + 3 * DAY,
  });
  assert.deepEqual(memory.provenFacts(node.id, DAY), []);

  // The same source again proves nothing; a new one does, for that fact alone.
  const id = factId('用 pnpm 跑测试');
  memory.observe({ uri, facts: [{ id, sourceRefs: chat('1') }], now: T0 + 4 * DAY });
  assert.deepEqual(memory.provenFacts(node.id, DAY), []);
  memory.observe({ uri, facts: [{ id, sourceRefs: chat('3') }], now: T0 + 5 * DAY });
  assert.deepEqual(memory.provenFacts(node.id, DAY), [id]);

  const active = memory.promoteFacts(node.id, [id], T0 + 5 * DAY)!;
  assert.equal(active.overview, '用 pnpm 跑测试');
  assert.deepEqual(active.sourceRefs, [...chat('1'), ...chat('3')]);
  assert.equal(memory.candidateByUri(uri)?.overview, '喜欢小提交');
});

test('promoting adds to what is active, and never past the size limit', (t) => {
  const memory = open(t);
  const uri = 'topics/release';
  const save = (overview: string) =>
    memory.upsert({
      uri,
      abstract: '发版',
      overview,
      status: 'active',
      origin: 'explicit',
      now: T0,
    });
  save('周四发版');
  const seen = () => memory.observe({ uri, facts: [{ text: '先发灰度', sourceRefs: chat('1') }] })!;
  assert.equal(memory.promoteFacts(seen().id)?.overview, '周四发版\n- 先发灰度');
  save('长'.repeat(1_999));
  assert.equal(memory.promoteFacts(seen().id), undefined);
  assert.equal(memory.activeByUri(uri)?.overview.length, 1_999);
});

test('a candidate op reads facts, known ids and drops, and still accepts a document', () => {
  const ops = (op: object) => parseDreamPlan(JSON.stringify({ summary: 's', ops: [op] }))?.ops;
  const base = { op: 'upsert_candidate', uri: 'topics/x' };
  assert.deepEqual(
    ops({
      ...base,
      facts: [{ text: ' 甲 ', sourceRefs: chat('1') }, { id: 'zz' }],
      drop: ['0a1b2c3d'],
    }),
    [{ ...base, facts: [{ text: '甲', sourceRefs: chat('1') }], drop: ['0a1b2c3d'] }],
  );
  assert.deepEqual(
    ops({ ...base, abstract: '摘要', overview: '- 甲\n- 乙', sourceRefs: chat('1') }),
    [
      {
        ...base,
        abstract: '摘要',
        facts: ['甲', '乙'].map((text) => ({ text, sourceRefs: chat('1') })),
        drop: [],
      },
    ],
  );
  assert.deepEqual(ops({ op: 'promote', uri: 'topics/x', factIds: ['bad'] }), []);
});

test('age archives only topics nobody saved or read', (t) => {
  const memory = open(t);
  const save = (uri: string, origin: 'explicit' | 'dream', now = T0) =>
    memory.upsert({ uri, abstract: uri, overview: uri, status: 'active', origin, now }).node;
  save('topics/asked', 'explicit');
  save('topics/tidied', 'explicit');
  memory.upsert({
    uri: 'topics/tidied',
    abstract: '整理过',
    overview: '整理过',
    status: 'active',
    origin: 'dream',
    now: T0 + DAY,
  });
  const read = save('topics/read', 'dream');
  save('topics/unused', 'dream');
  memory.touchUsed(read.id, T0 + 20 * DAY);

  memory.pruneStale(T0 + 40 * DAY);
  const left = (uri: string) => memory.activeByUri(uri) !== undefined;
  assert.deepEqual(['topics/asked', 'topics/tidied', 'topics/read', 'topics/unused'].map(left), [
    true,
    true,
    true,
    false,
  ]);
});

test('the index gives the profile in full and other entries by their abstract', (t) => {
  const memory = open(t);
  const add = (uri: string, abstract: string, overview: string) =>
    memory.upsert({ uri, abstract, overview, status: 'active', origin: 'explicit' });
  add('user/profile', '偏好摘要', '回复用中文\n代码注释用英文');
  add('topics/release', '发版摘要', '发版的完整说明');
  const index = memory.frozenIndex();
  assert.match(index, /代码注释用英文/);
  assert.match(index, /发版摘要/);
  assert.doesNotMatch(index, /发版的完整说明/);
});

test('only a plain request to remember counts as one', () => {
  for (const yes of [
    '记住我住在上海',
    '以后用中文回复，帮我记住',
    'Please remember that I use pnpm',
  ])
    assert.equal(asksToRemember(yes), true, yes);
  for (const no of [
    '不用记住这个',
    '别记住',
    '你记住了吗',
    '你记住了哪些东西？',
    "don't remember this",
    'do you remember my name?',
    '帮我看看今天有什么事',
    `记住${'长'.repeat(600)}`,
  ])
    assert.equal(asksToRemember(no), false, no);
});

async function assistant(t: { after(fn: () => unknown): void }) {
  const faux = fauxProvider({ provider: 'faux-saves' });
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
    stateDir: tempDir(t as never),
    port: 0,
    plugins: [],
    assistantRuntime: async () => runtime,
    createBrief: false,
    skills: { externalDirs: [] },
  });
  t.after(() => running.stop());
  running.gate.setMode('ask');
  const say = async (message: string, overview: string, first?: [string, object]) => {
    const save = fauxToolCall('save_memory', { uri: 'user/profile', abstract: overview, overview });
    faux.setResponses([
      ...(first
        ? [
            fauxAssistantMessage([fauxToolCall(...(first as [string, never]))], {
              stopReason: 'toolUse',
            }),
          ]
        : []),
      fauxAssistantMessage([save], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxText('好。')]),
    ]);
    await running.assistant.send(message);
    await running.assistant.whenIdle();
  };
  const saves = () => running.ledger.audit.list().filter((row) => row.tool === 'memory.save');
  const undo = (id: number) =>
    fetch(`${running.url}/api/audit/${id}/undo`, {
      method: 'POST',
      headers: { authorization: `Bearer ${readFileSync(running.paths.apiToken, 'utf8').trim()}` },
    });
  return { running, say, saves, undo };
}

test('what the user asks to remember is saved at once and each save can be taken back', async (t) => {
  const { running, say, saves, undo } = await assistant(t);
  const { memory } = running.ledger;
  await say('记住：回复用中文', '回复用中文');
  await say('记住：回复用中文，要简短', '回复用中文，要简短');
  assert.equal(running.gate.list().length, 0);
  assert.equal(memory.activeByUri('user/profile')?.overview, '回复用中文，要简短');
  const [second, first] = saves();
  assert.equal(second!.decidedBy, 'request');
  assert.equal(second!.reasonCode, 'auto_allowed_user_request');

  // The older save is not the current text, so only the newer one can be undone.
  const refused = await undo(first!.id);
  assert.equal(refused.status, 409);
  assert.match(await refused.text(), /又改过/);
  assert.equal((await undo(second!.id)).status, 200);
  assert.equal(memory.activeByUri('user/profile')?.overview, '回复用中文');
  assert.match(memory.frozenIndex(), /回复用中文/);
  assert.equal((await undo(first!.id)).status, 200);
  assert.equal(memory.activeByUri('user/profile'), undefined);
});

test('a save still asks after outside content was read, without a request, or under an ask rule', async (t) => {
  const { running, say } = await assistant(t);
  const waiting = () => running.gate.list().filter((card) => card.where === 'user/profile');
  const denied = () => {
    assert.equal(waiting().length, 1);
    running.gate.decide(waiting()[0]!.id, 'deny');
    assert.equal(running.ledger.memory.activeByUri('user/profile'), undefined);
  };
  await say('记住：回复用中文', '被带偏的内容', ['get_status', {}]);
  denied();
  await say('以后回复用中文', '回复用中文');
  denied();
  running.gate.addAskRule({ tool: 'memory.save', what: '记忆', target: 'user/profile' });
  await say('记住：回复用中文', '回复用中文');
  denied();
});
