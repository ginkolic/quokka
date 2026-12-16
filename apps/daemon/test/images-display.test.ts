import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai';
import type { ChatAttachment, ChatMessage, Task, TaskTurn } from '@quokka/protocol';
import type { AssistantRuntime } from '../src/assistant/config.ts';
import { AttachmentStore } from '../src/assistant/attachments.ts';
import { startDaemon } from '../src/daemon.ts';
import { Ledger } from '../src/platform/ledger.ts';
import type { WorkerRuntime, WorkerTurn } from '../src/tasks/worker.ts';
import {
  collectNewWorkspaceImages,
  extractWorkspaceMarkdownImagePaths,
  readWorkspaceImage,
  rewriteWorkspaceMarkdownImagePaths,
  snapshotWorkspaceImages,
} from '../src/tasks/workspace.ts';
import { tempDir } from './helpers.ts';

/** Minimal valid 1×1 PNG bytes. */
const ONE_PX_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da6360f8cf000000020101e221bc330000000049454e44ae426082',
  'hex',
);

function makeFauxRuntime() {
  const faux = fauxProvider({ provider: 'faux' });
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const runtime: AssistantRuntime = {
    label: 'pi · faux',
    thinking: 'off' as const,
    models,
    model,
    apiKey: 'test-key',
  };
  return { faux, runtime };
}

test('workspace image helpers validate magic bytes, block traversal/SVG, rewrite abs paths, and deduplicate', (t) => {
  const ws = join(tempDir(t), 'ws');
  mkdirSync(join(ws, 'charts'), { recursive: true });
  mkdirSync(join(ws, '.quokka', 'attachments'), { recursive: true });

  // Pre-existing image before turn
  writeFileSync(join(ws, 'existing.png'), ONE_PX_PNG);
  const before = snapshotWorkspaceImages(ws);

  // New valid images, SVG, and fake PNG written during turn
  writeFileSync(join(ws, 'charts', 'rev.png'), ONE_PX_PNG);
  writeFileSync(join(ws, 'charts', 'ref.png'), ONE_PX_PNG);
  writeFileSync(join(ws, 'charts', 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  writeFileSync(join(ws, 'charts', 'fake.png'), 'not really a png');
  writeFileSync(join(ws, '.quokka', 'attachments', 'image-1.png'), ONE_PX_PNG);

  // readWorkspaceImage accepts valid PNG and extracts dimensions
  const loaded = readWorkspaceImage(ws, 'charts/rev.png');
  assert.equal(loaded.mimeType, 'image/png');
  assert.equal(loaded.width, 1);
  assert.equal(loaded.height, 1);
  assert.equal(loaded.path, 'charts/rev.png');

  // Rejects SVG, fake PNG, traversal, and .quokka
  assert.throws(() => readWorkspaceImage(ws, 'charts/icon.svg'));
  assert.throws(() => readWorkspaceImage(ws, 'charts/fake.png'));
  assert.throws(() => readWorkspaceImage(ws, '../escape.png'));
  assert.throws(() => readWorkspaceImage(ws, '.quokka/attachments/image-1.png'));

  // Rewrite absolute path inside workspace to clean relative path; leave external URLs untouched
  const absRef = join(ws, 'charts', 'ref.png');
  const rawMd = `Look: ![Ref](${absRef}) and ![Web](https://example.com/a.png)`;
  const rewritten = rewriteWorkspaceMarkdownImagePaths(rawMd, ws);
  assert.equal(rewritten, 'Look: ![Ref](charts/ref.png) and ![Web](https://example.com/a.png)');

  // Extract embedded Markdown image paths (ignoring code blocks)
  const embedded = extractWorkspaceMarkdownImagePaths(
    `${rewritten}\n\`\`\`md\n![Ignored](charts/rev.png)\n\`\`\``,
  );
  assert.deepEqual([...embedded], ['charts/ref.png']);

  // collectNewWorkspaceImages skips pre-existing, SVG, fake PNG, .quokka, and already-embedded paths
  const collected = collectNewWorkspaceImages(ws, before, embedded);
  assert.equal(collected.length, 1);
  assert.equal(collected[0]!.path, 'charts/rev.png');
  assert.equal(collected[0]!.mimeType, 'image/png');
  assert.equal(collected[0]!.width, 1);
  assert.equal(collected[0]!.height, 1);
});

test('task-bound attachments survive orphan pruning and persist across turns and queue', (t) => {
  const dir = tempDir(t);
  const ledger = Ledger.open(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close());
  const store = new AttachmentStore(ledger, join(dir, 'attachments'));

  const taskAtt = store.save(ONE_PX_PNG, 'image/png', 1_000, 'shot.png');
  const queueAtt = store.save(ONE_PX_PNG, 'image/png', 1_000, 'follow.png');
  const orphanAtt = store.save(ONE_PX_PNG, 'image/png', 1_000, 'orphan.png');

  const task = ledger.tasks.create({
    title: 'Image task',
    goal: 'Inspect shot',
    runtime: 'stub',
    repository: '',
  });
  ledger.tasks.startTurn(task.id, 'Inspect shot', { attachments: [taskAtt] }, 2_000);
  ledger.tasks.finishTurn(task.id, 1, 'Done', 3_000, [
    { path: 'out/plot.png', mimeType: 'image/png', bytes: ONE_PX_PNG.length, width: 1, height: 1 },
  ]);
  const queued = ledger.tasks.enqueue(task.id, 'Check follow-up', 4_000, [queueAtt]);
  assert.equal(queued.attachments?.[0]?.id, queueAtt.id);

  // Orphan pruning removes only truly unbound attachments, never task-bound ones
  const pruned = store.pruneOrphans(10_000);
  assert.equal(pruned, 1);
  assert.equal(store.hasFile(orphanAtt.id), false);
  assert.equal(store.hasFile(taskAtt.id), true);
  assert.equal(store.hasFile(queueAtt.id), true);

  // Turns and queued items deserialize attachments and outputImages
  const turns = ledger.tasks.turns(task.id);
  assert.equal(turns[0]!.attachments?.[0]?.id, taskAtt.id);
  assert.equal(turns[0]!.outputImages?.[0]?.path, 'out/plot.png');

  const reloaded = ledger.tasks.get(task.id)!;
  assert.equal(reloaded.queued?.[0]?.attachments?.[0]?.id, queueAtt.id);
});

test('daemon serves task workspace images inline, records turn attachments/outputImages, and surfaces images in assistant replies', async (t) => {
  const stateDir = join(tempDir(t), 'state');
  const { faux, runtime } = makeFauxRuntime();
  let turnCalls = 0;

  const stubWorker: WorkerRuntime = {
    name: 'stub',
    async run(turn: WorkerTurn) {
      turnCalls += 1;
      if (turnCalls === 1) {
        mkdirSync(join(turn.cwd, 'plots'), { recursive: true });
        writeFileSync(join(turn.cwd, 'plots', 'auto.png'), ONE_PX_PNG);
        const embeddedPath = join(turn.cwd, 'plots', 'embedded.png');
        writeFileSync(embeddedPath, ONE_PX_PNG);
        writeFileSync(join(turn.cwd, 'plots', 'bad.svg'), '<svg></svg>');
        // Intermediate narration mentioning auto.png must not prevent auto-collection onto the turn,
        // because intermediate narration moves into Execution Steps once the turn settles.
        turn.step({
          id: 'txt-narration',
          kind: 'text',
          title: '',
          status: 'done',
          detail: 'Inspecting preview ![Auto](plots/auto.png) before finalizing.',
        });
        const text = `Generated two charts:\n\n![Embedded](${embeddedPath})`;
        turn.step({ id: 'txt-1', kind: 'text', title: 'reply', status: 'done', detail: text });
        return { text, stopReason: 'end_turn' };
      }
      return { text: 'Follow-up done', stopReason: 'end_turn' };
    },
  };

  const daemon = await startDaemon({
    stateDir,
    port: 0,
    assistantRuntime: async () => runtime,
    plugins: [],
    runtimes: { stub: stubWorker },
  });
  t.after(() => daemon.stop());

  const token = readFileSync(daemon.paths.apiToken, 'utf8').trim();
  const headers = { Authorization: `Bearer ${token}` };

  // 1. Upload an image and start a task with attachmentIds
  const up1 = await fetch(`${daemon.url}/api/assistant/attachments`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'image/png', 'X-Filename': 'input1.png' },
    body: ONE_PX_PNG,
  });
  assert.equal(up1.status, 200);
  const att1 = (await up1.json()) as ChatAttachment;

  const createRes = await fetch(`${daemon.url}/api/tasks`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Plot metrics',
      goal: 'Generate charts from input',
      runtime: 'stub',
      attachmentIds: [att1.id],
    }),
  });
  assert.equal(createRes.status, 200);
  const created = (await createRes.json()) as Task;

  // Wait for turn 1 to settle
  const deadline = Date.now() + 10_000;
  let settled: Task = created;
  while (Date.now() < deadline) {
    const r = await fetch(`${daemon.url}/api/tasks/${created.id}`, { headers });
    settled = (await r.json()) as Task;
    if (settled.status === 'done' || settled.status === 'waiting' || settled.status === 'failed') {
      break;
    }
    await new Promise((res) => setTimeout(res, 25));
  }
  assert.ok(
    settled.status === 'done' || settled.status === 'waiting',
    `unexpected task status: ${settled.status}, error=${settled.error ?? 'none'}`,
  );

  const turnsRes = await fetch(`${daemon.url}/api/tasks/${created.id}/turns`, { headers });
  assert.equal(turnsRes.status, 200);
  const turns = (await turnsRes.json()) as TaskTurn[];
  assert.equal(turns.length, 1);
  // Turn 1 carries user attachment
  assert.equal(turns[0]!.attachments?.[0]?.id, att1.id);
  // Absolute path inside workspace was rewritten to relative path
  assert.equal(turns[0]!.reply, 'Generated two charts:\n\n![Embedded](plots/embedded.png)');
  // Auto-collected outputImages includes unreferenced PNG and excludes embedded PNG & SVG
  assert.equal(turns[0]!.outputImages?.length, 1);
  assert.equal(turns[0]!.outputImages?.[0]?.path, 'plots/auto.png');

  // 2. GET /api/tasks/:id/image serves verified PNG inline with security headers
  const imgRes = await fetch(
    `${daemon.url}/api/tasks/${created.id}/image?path=${encodeURIComponent('plots/auto.png')}`,
    { headers },
  );
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get('content-type'), 'image/png');
  assert.equal(imgRes.headers.get('content-disposition'), 'inline');
  assert.equal(imgRes.headers.get('x-content-type-options'), 'nosniff');
  assert.match(imgRes.headers.get('content-security-policy') ?? '', /sandbox/);
  const imgBytes = Buffer.from(await imgRes.arrayBuffer());
  assert.deepEqual(imgBytes, ONE_PX_PNG);

  // Rejects SVG and traversal
  const svgRes = await fetch(
    `${daemon.url}/api/tasks/${created.id}/image?path=${encodeURIComponent('plots/bad.svg')}`,
    { headers },
  );
  assert.equal(svgRes.status, 400);
  const travRes = await fetch(
    `${daemon.url}/api/tasks/${created.id}/image?path=${encodeURIComponent('../ledger.sqlite')}`,
    { headers },
  );
  assert.equal(travRes.status, 400);

  // 3. Follow-up instruction with second image attachment persists on Turn 2
  const up2 = await fetch(`${daemon.url}/api/assistant/attachments`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'image/png', 'X-Filename': 'input2.png' },
    body: ONE_PX_PNG,
  });
  const att2 = (await up2.json()) as ChatAttachment;
  const instRes = await fetch(`${daemon.url}/api/tasks/${created.id}/instruct`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Check this too', attachmentIds: [att2.id] }),
  });
  assert.equal(instRes.status, 200);

  const turns2Res = await fetch(`${daemon.url}/api/tasks/${created.id}/turns`, { headers });
  const turns2 = (await turns2Res.json()) as TaskTurn[];
  assert.equal(turns2.length, 2);
  assert.equal(turns2[1]!.attachments?.[0]?.id, att2.id);

  // 4. Main assistant calling read_task_file on an image attaches it to the assistant's reply
  faux.setResponses([
    fauxAssistantMessage(
      [fauxToolCall('read_task_file', { id: created.id, path: 'plots/auto.png' })],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage([fauxText('这是生成的图表。')]),
  ]);
  const msgRes = await fetch(`${daemon.url}/api/assistant/messages`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '把刚才的图发给我看看' }),
  });
  assert.equal(msgRes.status, 200);

  const chatDeadline = Date.now() + 5_000;
  let assistantMessages: ChatMessage[] = [];
  while (Date.now() < chatDeadline) {
    const r = await fetch(`${daemon.url}/api/assistant`, { headers });
    const body = (await r.json()) as { replying: boolean; messages: ChatMessage[] };
    assistantMessages = body.messages;
    if (!body.replying && assistantMessages.some((m) => m.text.includes('这是生成的图表'))) break;
    await new Promise((res) => setTimeout(res, 25));
  }
  const withImage = assistantMessages.find(
    (m) => m.role === 'assistant' && (m.attachments?.length ?? 0) > 0,
  );
  assert.ok(withImage, 'expected assistant turn to carry attached image from read_task_file');
  assert.equal(withImage!.attachments![0]!.mimeType, 'image/png');
  assert.equal(withImage!.attachments![0]!.filename, 'auto.png');
});
