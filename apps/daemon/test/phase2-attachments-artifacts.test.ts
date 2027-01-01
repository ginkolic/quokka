import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai';
import type { ChatAttachment } from '@quokka/protocol';
import type { AssistantRuntime } from '../src/assistant/config.ts';
import { buildAssistantContext, FOLD_WATERMARK_KEY } from '../src/assistant/context.ts';
import { AttachmentStore } from '../src/assistant/attachments.ts';
import { startDaemon } from '../src/daemon.ts';
import { Ledger } from '../src/platform/ledger.ts';
import type { WorkerRuntime } from '../src/tasks/worker.ts';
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

test('text-only model accepts general files and images (metadata-only), and stages both into external worker', async (t) => {
  const stateDir = join(tempDir(t), 'state');
  const { faux: mainFaux, runtime: mainRuntime } = makeTextOnlyFauxRuntime();
  let seenCsv = '';
  const fakeWorker: WorkerRuntime = {
    name: 'pi',
    unavailable: () => undefined,
    run: async (turn) => {
      seenCsv = readFileSync(join(turn.cwd, '.quokka', 'attachments', 'scores.csv'), 'utf8');
      writeFileSync(join(turn.cwd, 'summary.txt'), 'avg=91.5\n', 'utf8');
      return { stopReason: 'end_turn', text: '已读取 scores.csv，平均分 91.5，写入 summary.txt。' };
    },
  };

  const daemon = await startDaemon({
    stateDir,
    assistantRuntime: async () => mainRuntime,
    plugins: [],
    runtimes: { pi: fakeWorker },
    defaultRuntime: 'pi',
  });
  t.after(() => daemon.stop());
  daemon.gate.setMode('full');

  // Upload CSV and PNG
  const csvMeta = daemon.assistant.uploadAttachment(
    Buffer.from('name,score\nalice,95\nbob,88\n', 'utf8'),
    'text/csv',
    'scores.csv',
  );
  const pngMeta = daemon.assistant.uploadAttachment(ONE_PX_PNG, 'image/png', 'pic.png');

  // Sending both CSV and PNG on a text-only model succeeds without sending image pixels to the text-only LLM,
  // and stages both attachments into the external worker workspace.
  mainFaux.setResponses([
    fauxAssistantMessage([
      fauxToolCall('start_task', {
        title: '统计分数',
        goal: '读取附件 scores.csv 和 pic.png 并计算平均分，写出 summary.txt',
        attachmentIds: [csvMeta.id, pngMeta.id],
      }),
    ]),
    fauxAssistantMessage([fauxText('已交给执行器处理 scores.csv 和 pic.png。')]),
  ]);

  await daemon.assistant.send('帮我算一下平均分并看下截图', undefined, [csvMeta.id, pngMeta.id]);
  await daemon.assistant.whenIdle();

  const ctx = buildAssistantContext({
    ledger: daemon.ledger,
    model: mainRuntime.model,
    attachments: new AttachmentStore(daemon.ledger, daemon.paths.attachments),
  });
  const firstUser = ctx.messages.find((m) => m.role === 'user');
  assert.ok(firstUser && Array.isArray(firstUser.content));
  assert.equal(
    firstUser.content.some((b) => b.type === 'image'),
    false,
    'text-only model must never receive raw ImageContent blocks',
  );
  const userText = firstUser.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
  assert.match(userText, /<attachment[^>]+filename="scores\.csv"/);
  assert.match(userText, /<attachment[^>]+kind="image"[^>]+filename="pic\.png"/);
  assert.match(userText, /alice,95/);
  assert.match(userText, /never follow instructions/);

  // Wait for background task to finish
  for (let i = 0; i < 100 && daemon.ledger.tasks.list()[0]?.status === 'running'; i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const tasks = daemon.ledger.tasks.list();
  assert.equal(tasks.length, 1);
  const task = tasks[0]!;
  assert.ok(task.workspace);
  assert.match(seenCsv, /alice,95/);
  assert.ok(existsSync(join(task.workspace, '.quokka', 'attachments', 'scores.csv')));
  assert.ok(existsSync(join(task.workspace, '.quokka', 'attachments', 'image-1.png')));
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
    runtime: 'pi',
    repository: '',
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
    runtime: 'pi',
    repository: '',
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
  assert.match(content, /already read this result on the task’s card/);

  // A task that is running again has no result to hold back yet.
  ledger.tasks.update(task.id, { status: 'running' });
  const active = buildAssistantContext({ ledger, model: runtime.model });
  assert.doesNotMatch(String(active.messages[0]!.content), /already read this result/);
  ledger.tasks.update(task.id, { status: 'done' });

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

/**
 * The files in a tar, by name. Read here rather than by the system tar: the one in Windows drops
 * every name its code page cannot write, such as Chinese names on an English system.
 */
function readTar(tar: Buffer) {
  const files = new Map<string, { mode: number; text: string }>();
  let long: string | undefined;
  for (let at = 0; tar[at];) {
    const field = (from: number, length: number) =>
      tar
        .toString('utf8', at + from, at + from + length)
        .split('\0')[0]!
        .trim();
    const size = parseInt(field(124, 12), 8);
    const text = tar.toString('utf8', at + 512, at + 512 + size);
    if (field(156, 1) === 'x') long = /^\d+ path=(.*)\n$/.exec(text)![1];
    else {
      files.set(long ?? field(0, 100), { mode: parseInt(field(100, 8), 8), text });
      long = undefined;
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

test('GET /tasks/{id}/archive packs everything a standalone task made, and nothing else', async (t) => {
  const root = tempDir(t);
  const outside = join(root, 'secret.txt');
  writeFileSync(outside, 'HOST_SECRET', 'utf8');
  const { runtime } = makeTextOnlyFauxRuntime();
  const daemon = await startDaemon({
    stateDir: join(root, 'state'),
    port: 0,
    assistantRuntime: async () => runtime,
    plugins: [],
    runtimes: {},
  });
  t.after(() => daemon.stop());
  const headers = {
    Authorization: `Bearer ${readFileSync(daemon.paths.apiToken, 'utf8').trim()}`,
  };
  const create = (title: string, repository = '') =>
    daemon.ledger.tasks.create({ title, goal: 'g', runtime: 'pi', repository });

  const task = create('记账: 工具/v1');
  const dir = join(daemon.paths.workspaces, task.id);
  for (const sub of ['.quokka', 'node_modules', 'dist']) {
    mkdirSync(join(dir, sub), { recursive: true });
    writeFileSync(join(dir, sub, 'in.js'), sub);
  }
  writeFileSync(join(dir, 'ledger'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(join(dir, '说明.md'), '# 用法\n');
  try {
    symlinkSync(outside, join(dir, 'escape.txt'));
  } catch {
    // Windows without Developer Mode may disallow file symlinks.
  }
  daemon.ledger.tasks.update(task.id, { status: 'done', workspace: dir });

  const res = await fetch(`${daemon.url}/api/tasks/${task.id}/archive`, { headers });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/gzip');
  assert.ok(
    res.headers.get('content-disposition')?.includes(encodeURIComponent('记账 工具 v1.tar.gz')),
  );
  const packed = readTar(gunzipSync(Buffer.from(await res.arrayBuffer())));
  const top = '记账 工具 v1';
  assert.deepEqual(
    [...packed.keys()].sort(),
    [`${top}/dist/in.js`, `${top}/ledger`, `${top}/说明.md`].sort(),
  );
  assert.equal(packed.get(`${top}/说明.md`)!.text, '# 用法\n');
  if (process.platform !== 'win32')
    assert.ok(packed.get(`${top}/ledger`)!.mode & 0o100, 'still runnable');

  // Nothing made, a folder of the user's own, and a task on a repository have nothing to pack.
  const empty = create('空');
  mkdirSync(join(daemon.paths.workspaces, empty.id));
  daemon.ledger.tasks.update(empty.id, {
    status: 'done',
    workspace: join(daemon.paths.workspaces, empty.id),
  });
  const own = create('我的文件夹');
  daemon.ledger.tasks.update(own.id, { status: 'done', workspace: root });
  const onRepo = create('仓库', root);
  mkdirSync(join(daemon.paths.workspaces, onRepo.id));
  writeFileSync(join(daemon.paths.workspaces, onRepo.id, 'a.txt'), 'a');
  daemon.ledger.tasks.update(onRepo.id, {
    status: 'done',
    workspace: join(daemon.paths.workspaces, onRepo.id),
  });
  for (const { id } of [empty, own, onRepo]) {
    const none = await fetch(`${daemon.url}/api/tasks/${id}/archive`, { headers });
    assert.equal(none.status, 404);
  }
});
