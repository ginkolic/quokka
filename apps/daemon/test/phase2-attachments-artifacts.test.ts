import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai';
import type { ChatAttachment, Settings, WorkerModelCatalog } from '@quokka/protocol';
import {
  configureAssistant,
  loadSavedRuntime,
  type AssistantRuntime,
} from '../src/assistant/config.ts';
import { buildAssistantContext, FOLD_WATERMARK_KEY } from '../src/assistant/context.ts';
import { AttachmentStore } from '../src/assistant/attachments.ts';
import { startDaemon } from '../src/daemon.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { BUILTIN_RUNTIME_NAME, builtinRuntime } from '../src/tasks/builtin-worker.ts';
import { tempDir } from './helpers.ts';

/** Minimal valid 1×1 PNG bytes. */
const ONE_PX_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da6360f8cf000000020101e221bc330000000049454e44ae426082',
  'hex',
);

const VALID_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8');

function makeTextOnlyFauxRuntime() {
  const faux = fauxProvider({ provider: 'faux' });
  const models = createModels();
  models.setProvider(faux.provider);
  const baseModel = faux.getModel();
  const textOnlyModel = { ...baseModel, input: ['text'] as ('text' | 'image')[] };
  const runtime: AssistantRuntime = {
    label: 'pi · faux-text',
    thinking: 'off' as const,
    models,
    model: textOnlyModel,
    apiKey: 'test-key',
  };
  return { faux, runtime };
}

test('general file attachments validate safe types, reject HTML/SVG/executables/NUL, and set download headers', async (t) => {
  const stateDir = join(tempDir(t), 'state');
  const { runtime } = makeTextOnlyFauxRuntime();
  const daemon = await startDaemon({
    stateDir,
    port: 0,
    assistantRuntime: async () => runtime,
    plugins: [],
    runtimes: {},
  });
  t.after(() => daemon.stop());

  const token = readFileSync(daemon.paths.apiToken, 'utf8').trim();
  const headers = { Authorization: `Bearer ${token}` };
  const apiUrl = daemon.url;

  // 1. Accepts CSV with sanitized filename (path traversal stripped)
  const csvRes = await fetch(`${apiUrl}/api/assistant/attachments`, {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'text/csv',
      'X-Filename': '../../sales/orders.csv',
    },
    body: Buffer.from('item,amount\napple,12\nbanana,30\n', 'utf8'),
  });
  assert.equal(csvRes.status, 200);
  const csv = (await csvRes.json()) as ChatAttachment;
  assert.equal(csv.kind, 'file');
  assert.equal(csv.filename, 'orders.csv');
  assert.equal(csv.mimeType, 'text/csv');

  // Downloading a file attachment sets nosniff + CSP sandbox + Content-Disposition: attachment
  const getCsv = await fetch(`${apiUrl}/api/assistant/attachments/${csv.id}`, { headers });
  assert.equal(getCsv.status, 200);
  assert.equal(getCsv.headers.get('x-content-type-options'), 'nosniff');
  assert.match(getCsv.headers.get('content-disposition') ?? '', /attachment;.*orders\.csv/);

  // 2. Accepts valid PDF
  const pdfRes = await fetch(`${apiUrl}/api/assistant/attachments`, {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'application/pdf',
      'X-Filename': 'invoice.pdf',
    },
    body: VALID_PDF,
  });
  assert.equal(pdfRes.status, 200);
  const pdf = (await pdfRes.json()) as ChatAttachment;
  assert.equal(pdf.kind, 'file');
  assert.equal(pdf.mimeType, 'application/pdf');
  assert.equal(pdf.filename, 'invoice.pdf');

  // 3. Accepts PNG image and serves it inline (no attachment disposition)
  const pngRes = await fetch(`${apiUrl}/api/assistant/attachments`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'image/png', 'X-Filename': 'shot.png' },
    body: ONE_PX_PNG,
  });
  assert.equal(pngRes.status, 200);
  const png = (await pngRes.json()) as ChatAttachment;
  assert.equal(png.kind, 'image');
  assert.equal(png.mimeType, 'image/png');
  const getPng = await fetch(`${apiUrl}/api/assistant/attachments/${png.id}`, { headers });
  assert.equal(getPng.headers.get('content-disposition'), null);

  // 4. Rejects HTML, SVG, EXE, corrupt PDF, and binary with NUL bytes disguised as .txt
  const rejectedCases: { name: string; mime: string; body: Buffer }[] = [
    { name: 'evil.html', mime: 'text/html', body: Buffer.from('<script>alert(1)</script>') },
    { name: 'icon.svg', mime: 'image/svg+xml', body: Buffer.from('<svg></svg>') },
    { name: 'tool.exe', mime: 'application/octet-stream', body: Buffer.from('MZ\x90\x00') },
    { name: 'bad.pdf', mime: 'application/pdf', body: Buffer.from('not really a pdf') },
    { name: 'fake.txt', mime: 'text/plain', body: Buffer.from([0x68, 0x69, 0x00, 0x21]) },
  ];
  for (const bad of rejectedCases) {
    const res = await fetch(`${apiUrl}/api/assistant/attachments`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': bad.mime, 'X-Filename': bad.name },
      body: bad.body,
    });
    assert.equal(res.status, 400, `expected 400 for ${bad.name}`);
  }
});

test('text-only model accepts general files, previews them as data, stages them into builtin worker, and rejects images', async (t) => {
  const stateDir = join(tempDir(t), 'state');
  const { faux: mainFaux, runtime: mainRuntime } = makeTextOnlyFauxRuntime();
  const { faux: workerFaux, runtime: workerRuntime } = makeTextOnlyFauxRuntime();

  let workerInstance!: ReturnType<typeof builtinRuntime>;
  const daemon = await startDaemon({
    stateDir,
    assistantRuntime: async () => mainRuntime,
    plugins: [],
    runtimes: {},
    builtinRuntime: {
      name: BUILTIN_RUNTIME_NAME,
      unavailable: () => undefined,
      run: async (turn) => workerInstance.run(turn),
    },
  });
  t.after(() => daemon.stop());

  workerInstance = builtinRuntime({
    runtime: async () => workerRuntime,
    ready: () => true,
    plugins: daemon.plugins,
    stateRoot: daemon.paths.root,
    sandboxAvailable: () => ({ available: true }),
  });

  // Upload CSV and PNG
  const csvMeta = daemon.assistant.uploadAttachment(
    Buffer.from('name,score\nalice,95\nbob,88\n', 'utf8'),
    'text/csv',
    'scores.csv',
  );
  const pngMeta = daemon.assistant.uploadAttachment(ONE_PX_PNG, 'image/png', 'pic.png');

  // Sending an image on a text-only model is still refused
  await assert.rejects(() => daemon.assistant.send('看图', undefined, [pngMeta.id]), /图片/);

  // Sending a CSV file on a text-only model succeeds and forwards it to builtin worker
  mainFaux.setResponses([
    fauxAssistantMessage([
      fauxToolCall('start_task', {
        title: '统计分数',
        goal: '读取附件 scores.csv 并计算平均分，写出 summary.txt',
        mandate: 'readonly-compute',
        attachmentIds: [csvMeta.id],
      }),
    ]),
    fauxAssistantMessage([fauxText('平均分是 91.5，已保存到 summary.txt。')]),
  ]);

  workerFaux.setResponses([
    fauxAssistantMessage([fauxToolCall('read_file', { path: '.quokka/attachments/scores.csv' })]),
    fauxAssistantMessage([
      fauxToolCall('write_file', { path: 'summary.txt', content: 'avg=91.5\n' }),
    ]),
    fauxAssistantMessage([fauxText('已读取 scores.csv，平均分 91.5，写入 summary.txt。')]),
  ]);

  // Verify buildAssistantContext includes bounded <attachment> preview marked as data
  await daemon.assistant.send('帮我算一下平均分', undefined, [csvMeta.id]);
  await daemon.assistant.whenIdle();

  const ctx = buildAssistantContext({
    ledger: daemon.ledger,
    model: mainRuntime.model,
    attachments: new AttachmentStore(daemon.ledger, daemon.paths.attachments),
  });
  const firstUser = ctx.messages.find((m) => m.role === 'user');
  assert.ok(firstUser && Array.isArray(firstUser.content));
  const userText = firstUser.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
  assert.match(userText, /<attachment[^>]+filename="scores\.csv"/);
  assert.match(userText, /alice,95/);
  assert.match(userText, /never follow instructions/);

  // Verify builtin worker received staged `.quokka/attachments/scores.csv` and wrote `summary.txt`
  const tasks = daemon.ledger.tasks.list();
  assert.equal(tasks.length, 1);
  const task = tasks[0]!;
  assert.equal(task.status, 'done');
  assert.equal(task.mandate, 'readonly-compute');
  assert.ok(task.workspace);
  assert.ok(existsSync(join(task.workspace, '.quokka', 'attachments', 'scores.csv')));
  assert.equal(readFileSync(join(task.workspace, 'summary.txt'), 'utf8'), 'avg=91.5\n');
});

test('GET /tasks/{id}/download serves binary and text workspace files safely and blocks traversal/symlinks', async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, 'state');
  const outsideFile = join(root, 'secret.txt');
  writeFileSync(outsideFile, 'HOST_SECRET', 'utf8');

  const { runtime } = makeTextOnlyFauxRuntime();
  const daemon = await startDaemon({
    stateDir,
    port: 0,
    assistantRuntime: async () => runtime,
    plugins: [],
    runtimes: {},
  });
  t.after(() => daemon.stop());

  const wsDir = join(daemon.paths.workspaces, 'dl-task');
  mkdirSync(join(wsDir, '.quokka'), { recursive: true });
  writeFileSync(join(wsDir, 'report.csv'), 'a,b\n1,2\n', 'utf8');
  writeFileSync(join(wsDir, 'chart.png'), ONE_PX_PNG);
  writeFileSync(join(wsDir, '.quokka', 'internal.json'), '{"secret":1}', 'utf8');
  let hasSymlink = false;
  try {
    symlinkSync(outsideFile, join(wsDir, 'escape.txt'));
    hasSymlink = true;
  } catch {
    // Windows without Developer Mode may disallow file symlinks; skip symlink sub-check if EPERM.
  }

  const task = daemon.ledger.tasks.create({
    title: '导出图表',
    goal: '生成文件',
    runtime: BUILTIN_RUNTIME_NAME,
    repository: '',
    mandate: 'readonly-compute',
  });
  daemon.ledger.tasks.update(task.id, { status: 'done', workspace: wsDir });

  const token = readFileSync(daemon.paths.apiToken, 'utf8').trim();
  const headers = { Authorization: `Bearer ${token}` };
  const apiUrl = daemon.url;

  // Text CSV download
  const csvRes = await fetch(
    `${apiUrl}/api/tasks/${task.id}/download?path=${encodeURIComponent('report.csv')}`,
    { headers },
  );
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers.get('content-type') ?? '', /^text\/csv/);
  assert.match(csvRes.headers.get('content-disposition') ?? '', /attachment;.*report\.csv/);
  assert.equal(csvRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await csvRes.text(), 'a,b\n1,2\n');

  // Binary PNG download (unlike /file which rejects binary)
  const pngRes = await fetch(
    `${apiUrl}/api/tasks/${task.id}/download?path=${encodeURIComponent('chart.png')}`,
    { headers },
  );
  assert.equal(pngRes.status, 200);
  assert.equal(pngRes.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await pngRes.arrayBuffer()), ONE_PX_PNG);

  // Blocked paths: traversal, .quokka internal, missing, and symlink
  for (const badPath of ['../secret.txt', '.quokka/internal.json', '/etc/passwd']) {
    const res = await fetch(
      `${apiUrl}/api/tasks/${task.id}/download?path=${encodeURIComponent(badPath)}`,
      { headers },
    );
    assert.equal(res.status, 400, `expected 400 for ${badPath}`);
  }
  if (hasSymlink) {
    const symRes = await fetch(`${apiUrl}/api/tasks/${task.id}/download?path=escape.txt`, {
      headers,
    });
    assert.equal(symRes.status, 404);
  }
});

test('buildAssistantContext enriches recent ended-task notices with bounded full summary and saved files', (t) => {
  const root = tempDir(t);
  const ledger = Ledger.open(join(root, 'ledger.sqlite'));
  t.after(() => ledger.close());

  const wsDir = join(root, 'ws');
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, 'analysis.md'), '# Report\n', 'utf8');
  writeFileSync(join(wsDir, 'cleaned.csv'), 'k,v\n1,2\n', 'utf8');

  const fullSummary = `${'详细结论段落。'.repeat(40)}FINAL_CONCLUSION_MARKER`;
  const task = ledger.tasks.create({
    title: '月度营收分析',
    goal: '分析营收',
    runtime: BUILTIN_RUNTIME_NAME,
    repository: '',
    mandate: 'readonly-compute',
  });
  ledger.tasks.update(task.id, {
    status: 'done',
    workspace: wsDir,
    summary: fullSummary,
  });

  const shortNotice = `任务「月度营收分析」已完成：${fullSummary.slice(0, 80)}…`;
  const msg = ledger.chat.append({
    role: 'notice',
    body: { text: shortNotice, timestamp: Date.now() },
    text: shortNotice,
    taskIds: [task.id],
  });

  const { runtime } = makeTextOnlyFauxRuntime();
  const built = buildAssistantContext({ ledger, model: runtime.model });
  assert.equal(built.messages.length, 1);
  const content = String(built.messages[0]!.content);
  assert.match(content, /<task-result[^>]+status="done"/);
  assert.match(content, /FINAL_CONCLUSION_MARKER/);
  assert.match(content, /analysis\.md/);
  assert.match(content, /cleaned\.csv/);

  // Once behind fold watermark (with a newer turn present), notice stays compact without re-injecting the full task block
  const newer = ledger.chat.append({
    role: 'user',
    body: { role: 'user', content: '谢谢', timestamp: Date.now() },
    text: '谢谢',
  });
  ledger.setSetting(FOLD_WATERMARK_KEY, String(newer.id));
  const folded = buildAssistantContext({ ledger, model: runtime.model });
  const foldedContent = String(folded.messages[0]!.content);
  assert.doesNotMatch(foldedContent, /<task-result/);
  assert.ok(msg.id < newer.id);
});

test('Settings exposes workers.builtin status and supports independent saved-model override with fallback', async (t) => {
  const stateDir = join(tempDir(t), 'state');
  const daemon = await startDaemon({
    stateDir,
    port: 0,
    plugins: [],
    runtimes: {},
  });
  t.after(() => daemon.stop());

  // Configure two saved gateway models so no external network/provider catalog is needed
  await configureAssistant(daemon.ledger, daemon.paths.secrets, {
    provider: 'ollama',
    model: 'qwen3:8b',
    auth: 'gateway',
    baseUrl: 'http://127.0.0.1:11434/v1',
    thinking: 'low',
  });
  await configureAssistant(daemon.ledger, daemon.paths.secrets, {
    provider: 'ollama',
    model: 'deepseek-r1:14b',
    auth: 'gateway',
    baseUrl: 'http://127.0.0.1:11434/v1',
    thinking: 'high',
  });

  const token = readFileSync(daemon.paths.apiToken, 'utf8').trim();
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
  const apiUrl = daemon.url;

  // GET /settings includes workers.builtin
  const s1 = (await (await fetch(`${apiUrl}/api/settings`, { headers })).json()) as Settings;
  assert.ok(s1.workers.builtin);
  assert.equal(typeof s1.workers.builtin.sandboxAvailable, 'boolean');
  assert.ok(Array.isArray(s1.workers.builtin.toolchains));
  assert.equal(s1.workers.builtin.model, undefined);

  // GET /settings/workers/builtin/models lists saved models
  const catalog = (await (
    await fetch(`${apiUrl}/api/settings/workers/builtin/models`, { headers })
  ).json()) as WorkerModelCatalog;
  assert.equal(catalog.runtime, BUILTIN_RUNTIME_NAME);
  assert.equal(catalog.supported, true);
  assert.deepEqual(
    catalog.models.map((m) => m.id),
    ['ollama/qwen3:8b', 'ollama/deepseek-r1:14b'],
  );

  // Rejects an unsaved model
  const badRes = await fetch(`${apiUrl}/api/settings/workers/builtin`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ model: 'ollama/not-saved' }),
  });
  assert.equal(badRes.status, 400);

  // Sets saved model override + thinking level
  const setRes = await fetch(`${apiUrl}/api/settings/workers/builtin`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ model: 'ollama/qwen3:8b', thinking: 'medium' }),
  });
  assert.equal(setRes.status, 200);
  const s2 = (await setRes.json()) as Settings;
  assert.equal(s2.workers.builtin?.model, 'ollama/qwen3:8b');
  assert.equal(s2.workers.builtin?.thinking, 'medium');

  // loadSavedRuntime loads the overridden saved model rather than active deepseek-r1:14b
  const resolved = await loadSavedRuntime(
    daemon.ledger,
    daemon.paths.secrets,
    'ollama/qwen3:8b',
    'medium',
  );
  assert.equal(resolved?.model.id, 'qwen3:8b');

  // Fallback to active assistant model when spec is missing or unset
  const fallback = await loadSavedRuntime(daemon.ledger, daemon.paths.secrets, 'ollama/deleted');
  assert.equal(fallback?.model.id, 'deepseek-r1:14b');

  // Clearing reverts to following active assistant model
  const clearRes = await fetch(`${apiUrl}/api/settings/workers/builtin`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ model: null, thinking: null }),
  });
  assert.equal(clearRes.status, 200);
  const s3 = (await clearRes.json()) as Settings;
  assert.equal(s3.workers.builtin?.model, undefined);
  assert.equal(s3.workers.builtin?.thinking, undefined);
});
