import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
  approvalCard,
  buildMarkdownCard,
  buildPostPayload,
  CARD_MAX_BYTES,
  confirmable,
  deliverMarkdown,
  extractQuokkaAttachments,
  formatOutboundText,
  hasMarkdownTable,
  isFallbackEligibleError,
  markdownToPlainText,
  normalizeFeishuMarkdown,
  OUTBOUND_TEXT_MAX,
  OUTBOUND_TEXT_MAX_BYTES,
  parseFile,
  parsePost,
  ResourceTooLargeError,
  settledCard,
  stripMentions,
  type ApiResult,
  type CardReply,
  type ConnectionEvents,
  type FeishuConfig,
  type FeishuHandlers,
  type IncomingMessage,
  type Register,
} from '@quokka/plugin-feishu';
import type { AuditPage, Settings } from '@quokka/protocol';
import type { Operation } from '../src/approvals/gate.ts';
import { startDaemon } from '../src/daemon.ts';
import { tempDir } from './helpers.ts';

interface Sent {
  to: string;
  text?: string;
  markdown?: { content: string; title?: string };
  image?: { bytes: Uint8Array; mimeType?: string };
  file?: { bytes: Uint8Array; fileName: string };
  card?: object;
  id: string;
}

interface FakeFeishuOptions {
  downloads?: Record<string, { bytes: Uint8Array; mimeType?: string }>;
  fileDownloads?: Record<string, { bytes: Uint8Array; mimeType?: string } | Error>;
  imageErrors?: Record<string, Error>;
  enableMarkdown?: boolean;
  enableOutboundMedia?: boolean;
  enableReactions?: boolean;
  rejectQuokkaCardScheme?: boolean;
  sendCardDelayMs?: number;
}

/** A fake Feishu: records what the bot sends and lets the test speak as people there. */
function fakeFeishu(
  downloadsOrOptions:
    Record<string, { bytes: Uint8Array; mimeType?: string }> | FakeFeishuOptions = {},
) {
  const isOpts =
    'downloads' in downloadsOrOptions ||
    'fileDownloads' in downloadsOrOptions ||
    'imageErrors' in downloadsOrOptions ||
    'enableMarkdown' in downloadsOrOptions ||
    'enableOutboundMedia' in downloadsOrOptions ||
    'enableReactions' in downloadsOrOptions ||
    'rejectQuokkaCardScheme' in downloadsOrOptions ||
    'sendCardDelayMs' in downloadsOrOptions;
  const opts: FakeFeishuOptions = isOpts
    ? (downloadsOrOptions as FakeFeishuOptions)
    : { downloads: downloadsOrOptions as Record<string, { bytes: Uint8Array; mimeType?: string }> };
  const downloads = opts.downloads ?? {};
  const fileDownloads = opts.fileDownloads ?? {};
  const imageErrors = opts.imageErrors ?? {};
  const sent: Sent[] = [];
  const updated: { id: string; card: object }[] = [];
  const reactions: { action: 'add' | 'remove'; messageId: string; emoji?: string; id: string }[] =
    [];
  const configs: FeishuConfig[] = [];
  let handlers: FeishuHandlers | undefined;
  let connEvents: ConnectionEvents | undefined;
  let closed = 0;
  let n = 0;
  let rn = 0;
  return {
    sent,
    updated,
    reactions,
    configs,
    closed: () => closed,
    triggerReconnecting: () => connEvents?.reconnecting?.(),
    triggerReady: () => connEvents?.ready(),
    connect: (config: FeishuConfig, h: FeishuHandlers, events: ConnectionEvents) => {
      configs.push(config);
      handlers = h;
      connEvents = events;
      events.ready();
      return {
        close: () => void closed++,
        sendText: async (to: string, text: string) => {
          const id = `m${++n}`;
          sent.push({ to, text, id });
          return id;
        },
        ...(opts.enableMarkdown
          ? {
              sendMarkdown: async (to: string, content: string, title?: string) => {
                const id = `m${++n}`;
                sent.push({
                  to,
                  text: content,
                  markdown: { content, ...(title ? { title } : {}) },
                  id,
                });
                return id;
              },
            }
          : {}),
        ...(opts.enableOutboundMedia
          ? {
              sendImage: async (to: string, bytes: Uint8Array, mimeType?: string) => {
                const id = `m${++n}`;
                sent.push({ to, image: { bytes, ...(mimeType ? { mimeType } : {}) }, id });
                return id;
              },
              sendFile: async (to: string, bytes: Uint8Array, fileName: string) => {
                const id = `m${++n}`;
                sent.push({ to, file: { bytes, fileName }, id });
                return id;
              },
            }
          : {}),
        sendCard: async (to: string, card: object) => {
          if (opts.sendCardDelayMs) {
            await new Promise((r) => setTimeout(r, opts.sendCardDelayMs));
          }
          if (opts.rejectQuokkaCardScheme && JSON.stringify(card).includes('quokka://')) {
            throw new Error('Feishu error 230099: invalid url scheme');
          }
          const id = `m${++n}`;
          sent.push({ to, card, id });
          return id;
        },
        updateCard: async (id: string, card: object) => void updated.push({ id, card }),
        downloadImage: async (_messageId: string, imageKey: string) => {
          if (imageErrors[imageKey]) throw imageErrors[imageKey]!;
          const found = downloads[imageKey];
          if (!found) throw new Error(`missing image ${imageKey}`);
          return found;
        },
        downloadFile: async (_messageId: string, fileKey: string) => {
          const found = fileDownloads[fileKey];
          if (!found) throw new Error(`missing file ${fileKey}`);
          if (found instanceof Error) throw found;
          return found;
        },
        ...(opts.enableReactions
          ? {
              addReaction: async (messageId: string, emojiType: string) => {
                const id = `r${++rn}`;
                reactions.push({ action: 'add', messageId, emoji: emojiType, id });
                return id;
              },
              removeReaction: async (messageId: string, reactionId: string) => {
                reactions.push({ action: 'remove', messageId, id: reactionId });
              },
            }
          : {}),
      };
    },
    say: (senderId: string, text: string, extra: Partial<IncomingMessage> = {}) =>
      handlers!.message({ chatType: 'p2p', senderType: 'user', senderId, text, ...extra }),
    sendRaw: (msg: IncomingMessage) => handlers!.message(msg),
    press: (operatorId: string, value: Record<string, unknown>): Promise<CardReply> =>
      handlers!.press({ operatorId, value }),
  };
}

async function setup(
  t: TestContext,
  register?: Register,
  downloads: Record<string, { bytes: Uint8Array; mimeType?: string }> | FakeFeishuOptions = {},
  stateDirOverride?: string,
) {
  const feishu = fakeFeishu(downloads);
  const faux = fauxProvider({ provider: 'faux' });
  const models = createModels();
  models.setProvider(faux.provider);
  const stateDir = stateDirOverride ?? join(tempDir(t), 'state');
  const running = await startDaemon({
    createBrief: false,
    stateDir,
    assistantRuntime: async () => ({
      label: 'pi · faux',
      thinking: 'off' as const,
      models,
      model: { ...faux.getModel(), input: ['text', 'image'] },
      apiKey: 'k',
    }),
    feishu: { connect: feishu.connect, ...(register ? { register } : {}) },
  });
  t.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const call = async (path: string, method = 'GET', body?: unknown) => {
    const response = await fetch(running.url + '/api' + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Settings };
  };
  const plugin = (settings: Settings) => settings.plugins.find((p) => p.id === 'feishu')!;
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 400 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(check(), 'timed out');
  };
  const script = (...steps: FauxResponseStep[]) => faux.setResponses(steps);
  return { running, feishu, call, plugin, until, script, stateDir };
}

/** Turn Feishu on, fill it in and bind `ou_me`. */
async function bound(
  t: TestContext,
  downloads: Record<string, { bytes: Uint8Array; mimeType?: string }> | FakeFeishuOptions = {},
) {
  const s = await setup(t, undefined, downloads);
  await s.call('/settings/plugins/feishu', 'PUT', { on: true });
  await s.call('/settings/plugins/feishu/config', 'PUT', {
    values: { appId: 'cli_1', appSecret: 's3cret' },
  });
  const opened = await s.call('/settings/plugins/feishu/binding', 'POST');
  const code = s.plugin(opened.body).binding!.code!;
  await s.feishu.say('ou_me', code);
  s.feishu.sent.length = 0;
  return s;
}

test('Feishu asks to be filled in, keeps the secret write-only, and connects once it is', async (t) => {
  const { running, feishu, call, plugin } = await setup(t);
  const on = await call('/settings/plugins/feishu', 'PUT', { on: true });
  const listed = plugin(on.body);
  assert.equal(listed.on, true);
  assert.equal(listed.health?.status, 'error');
  assert.match(listed.health?.detail ?? '', /App ID/);
  assert.equal(feishu.configs.length, 0, 'nothing connects without the app');
  assert.deepEqual(
    listed.fields?.map((f) => [f.key, f.kind, f.set]),
    [
      ['appId', 'text', false],
      ['appSecret', 'secret', false],
      ['domain', 'choice', false],
    ],
  );

  const saved = await call('/settings/plugins/feishu/config', 'PUT', {
    values: { appId: 'cli_1', appSecret: 's3cret', domain: 'lark' },
  });
  assert.equal(saved.status, 200);
  const secret = plugin(saved.body).fields!.find((f) => f.key === 'appSecret')!;
  assert.deepEqual(secret, { key: 'appSecret', label: 'App Secret', kind: 'secret', set: true });
  assert.equal(JSON.stringify(saved.body).includes('s3cret'), false, 'the secret never comes back');
  assert.deepEqual(feishu.configs, [{ appId: 'cli_1', appSecret: 's3cret', domain: 'lark' }]);
  assert.equal(plugin(saved.body).health?.status, 'ok');

  // An empty secret keeps the kept one; the plugin starts again with the new id.
  await call('/settings/plugins/feishu/config', 'PUT', {
    values: { appId: 'cli_2', appSecret: '' },
  });
  assert.deepEqual(feishu.configs[1], { appId: 'cli_2', appSecret: 's3cret', domain: 'lark' });
  assert.equal(feishu.closed(), 1, 'the old connection is closed');

  assert.equal(
    (await call('/settings/plugins/feishu/config', 'PUT', { values: { nope: 'x' } })).status,
    400,
  );
  assert.equal(
    (await call('/settings/plugins/feishu/config', 'PUT', { values: { domain: 'mars' } })).status,
    400,
  );
  const audit = (await (
    await fetch(running.url + '/api/audit', {
      headers: { authorization: `Bearer ${readFileSync(running.paths.apiToken, 'utf8').trim()}` },
    })
  ).json()) as AuditPage;
  assert.ok(audit.entries.every((e) => !JSON.stringify(e).includes('s3cret')));
});

test('only the person who sends the one-time code is answered', async (t) => {
  const { feishu, call, plugin, running } = await setup(t);
  assert.equal(
    (await call('/settings/plugins/feishu/binding', 'POST')).status,
    409,
    'off: no code',
  );
  await call('/settings/plugins/feishu', 'PUT', { on: true });
  await call('/settings/plugins/feishu/config', 'PUT', {
    values: { appId: 'cli_1', appSecret: 's3cret' },
  });
  await feishu.say('ou_me', 'hello');
  assert.match(feishu.sent.at(-1)!.text!, /还没绑定/);

  const opened = await call('/settings/plugins/feishu/binding', 'POST');
  const code = plugin(opened.body).binding!.code!;
  assert.match(code, /^\d{6}$/);
  await feishu.say('ou_me', '000000' === code ? '111111' : '000000');
  assert.equal(plugin((await call('/settings')).body).binding!.bound, undefined);
  await feishu.say('ou_me', ` ${code} `);
  assert.match(feishu.sent.at(-1)!.text!, /已绑定/);
  const after = plugin((await call('/settings')).body).binding!;
  assert.equal(after.bound, 'ou_me');
  assert.equal(after.code, undefined, 'the code works once');

  // Someone else on the tenant, even with the old code, gets nothing.
  const before = feishu.sent.length;
  await feishu.say('ou_other', code);
  await feishu.say('ou_other', '帮我推送');
  await feishu.say('ou_me', 'in a group', { chatType: 'group' });
  assert.equal(feishu.sent.length, before);
  assert.equal(running.ledger.chat.recent().length, 0, 'nothing reached the assistant');

  const removed = await call('/settings/plugins/feishu/binding', 'DELETE');
  assert.equal(plugin(removed.body).binding!.bound, undefined);
});

test('a code closes after a few wrong tries', async (t) => {
  const { feishu, call, plugin } = await setup(t);
  await call('/settings/plugins/feishu', 'PUT', { on: true });
  await call('/settings/plugins/feishu/config', 'PUT', {
    values: { appId: 'cli_1', appSecret: 's3cret' },
  });
  const code = plugin((await call('/settings/plugins/feishu/binding', 'POST')).body).binding!.code!;
  const wrong = code === '123456' ? '654321' : '123456';
  for (let i = 0; i < 5; i++) await feishu.say('ou_guess', wrong);
  await feishu.say('ou_guess', code);
  assert.equal(plugin((await call('/settings')).body).binding!.bound, undefined);
});

test('the bound person talks to the assistant; replies come back only to what they started', async (t) => {
  const { running, feishu, until, script } = await bound(t);
  script(fauxAssistantMessage([fauxText('现在没有需要你处理的事。')]));
  await feishu.say('ou_me', '有什么要我处理的吗？');
  await until(() => feishu.sent.some((m) => m.text === '现在没有需要你处理的事。'));
  assert.equal(running.ledger.chat.recent()[0]!.text, '有什么要我处理的吗？');

  // Started in the app: the reply stays in the app.
  script(fauxAssistantMessage([fauxText('好的。')]));
  const count = feishu.sent.length;
  await running.assistant.send('从网页说一句');
  await until(() => running.ledger.chat.recent().some((m) => m.text === '好的。'));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(feishu.sent.length, count);

  // A reminder always comes.
  const reminder = running.ledger.routines.create({
    title: '周报',
    kind: 'reminder',
    schedule: { type: 'daily', time: '17:00', days: [5], weekdays: false },
    text: '该交周报了',
  });
  running.ledger.routines.ran(reminder.id, {
    status: 'done',
    result: '已提醒',
    content: '该交周报了',
  });
  await until(() => feishu.sent.some((m) => m.text === '该交周报了'));
});

const push: Operation = {
  taskId: 'task-1',
  runtime: 'agy',
  actor: 'worker:agy',
  tool: 'git.push',
  effect: 'external-write',
  what: 'Push branch fix-ci to origin',
  where: 'owner/repo',
  preview: '1 file changed, 2 insertions(+)',
  reversible: true,
};

test('a card waiting on the user arrives in Feishu; the bound person approves it once there', async (t) => {
  const { running, feishu, until } = await bound(t);
  const asked = running.gate.request(push, { watched: true });
  await until(() => feishu.sent.some((m) => m.card));
  const card = JSON.stringify(feishu.sent.find((m) => m.card)!.card);
  assert.match(card, /Push branch fix-ci to origin/);
  assert.match(card, /批准一次/);
  assert.equal(card.includes('"always"'), false, 'only once or deny in Feishu');
  const id = running.gate.list()[0]!.id;

  const other = await feishu.press('ou_other', { approvalId: id, answer: 'once' });
  assert.equal(other.toast?.type, 'error');
  assert.equal(running.gate.list().length, 1, 'someone else cannot answer');

  const reply = await feishu.press('ou_me', { approvalId: id, answer: 'once' });
  assert.equal(reply.toast?.type, 'success');
  assert.match(JSON.stringify(reply.card), /已批准/);
  assert.equal((await asked).run, true);
  assert.equal(running.gate.read(id)!.decidedBy, 'user');
  const again = await feishu.press('ou_me', { approvalId: id, answer: 'deny' });
  assert.equal(again.toast?.type, 'error', 'an answered card cannot be answered again');
});

test('a card answered in the app changes in Feishu too', async (t) => {
  const { running, feishu, until } = await bound(t);
  const asked = running.gate.request(push, { watched: true });
  await until(() => feishu.sent.some((m) => m.card));
  running.gate.decide(running.gate.list()[0]!.id, 'deny');
  assert.equal((await asked).run, false);
  await until(() => feishu.updated.length === 1);
  assert.match(JSON.stringify(feishu.updated[0]!.card), /已拒绝/);
});

test('a confirm-floor card too long for Feishu cannot be confirmed there', async (t) => {
  const { running, feishu, until } = await bound(t);
  const long = 'x'.repeat(3500);
  const asked = running.gate.request(
    { ...push, tool: 'github.comment', effect: 'public', what: 'Post a comment', preview: long },
    { watched: true },
  );
  await until(() => feishu.sent.some((m) => m.card));
  const card = JSON.stringify(feishu.sent.find((m) => m.card)!.card);
  assert.equal(card.includes('"answer":"once"'), false);
  assert.match(card, /飞书里放不下/);
  const id = running.gate.list()[0]!.id;
  assert.match(card, new RegExp(`"android_url":"quokka://needs-you\\?approval=${id}"`));
  assert.match(card, new RegExp(`"ios_url":"quokka://needs-you\\?approval=${id}"`));
  const reply = await feishu.press('ou_me', { approvalId: id, answer: 'once' });
  assert.equal(reply.toast?.type, 'error');
  assert.equal(running.gate.list().length, 1);
  running.gate.decide(id, 'deny');
  await asked;
});

test('turning Feishu off closes the connection and keeps the binding for next time', async (t) => {
  const { feishu, call, plugin } = await bound(t);
  const off = await call('/settings/plugins/feishu', 'PUT', { on: false });
  assert.equal(plugin(off.body).on, false);
  assert.ok(feishu.closed() >= 1);
  assert.equal(plugin(off.body).binding!.bound, 'ou_me');
});

/** A fake scan: shows a link, then waits for the test to say how the user answered. */
function fakeScan() {
  let answer!: (result: { ok: true } | { ok: false; code: string }) => void;
  let aborted = false;
  const register: Register = ({ signal, show }) =>
    new Promise((resolve, reject) => {
      show('https://accounts.feishu.cn/oauth/v1/device/verify?code=abc', 600_000);
      signal.addEventListener('abort', () => {
        aborted = true;
        reject(Object.assign(new Error('Registration was aborted'), { code: 'abort' }));
      });
      answer = (result) =>
        result.ok
          ? resolve({ appId: 'cli_new', appSecret: 'n3w', domain: 'lark', openId: 'ou_me' })
          : reject(Object.assign(new Error('nope'), { code: result.code }));
    });
  return {
    register,
    answer: (r: Parameters<typeof answer>[0]) => answer(r),
    aborted: () => aborted,
  };
}

test('one scan creates the app, binds whoever scanned, turns Feishu on and says hello', async (t) => {
  const scan = fakeScan();
  const { running, feishu, call, plugin, until } = await setup(t, scan.register);
  const started = await call('/settings/plugins/feishu/setup', 'POST');
  assert.equal(started.status, 200);
  let listed = plugin(started.body);
  assert.equal(listed.setup?.running, true);
  assert.match(listed.setup?.url ?? '', /accounts\.feishu\.cn/, 'the link to scan is shown');
  assert.ok(listed.setup?.expiresAt);
  assert.equal(listed.on, false, 'nothing is on until the user confirms in Feishu');

  scan.answer({ ok: true });
  await until(() => feishu.sent.some((m) => m.to === 'ou_me' && /已连接/.test(m.text ?? '')));
  listed = plugin((await call('/settings')).body);
  assert.equal(listed.on, true);
  assert.equal(listed.binding?.bound, 'ou_me');
  assert.equal(listed.setup?.url, undefined);
  assert.equal(listed.setup?.running, undefined);
  assert.equal(listed.fields?.find((f) => f.key === 'appId')?.value, 'cli_new');
  assert.equal(listed.fields?.find((f) => f.key === 'appSecret')?.set, true);
  assert.equal(JSON.stringify(listed).includes('n3w'), false, 'the secret never comes back');
  assert.deepEqual(feishu.configs.at(-1), { appId: 'cli_new', appSecret: 'n3w', domain: 'lark' });

  // Said once: starting again does not say it again.
  await call('/settings/plugins/feishu', 'PUT', { on: false });
  await call('/settings/plugins/feishu', 'PUT', { on: true });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(feishu.sent.filter((m) => /已连接/.test(m.text ?? '')).length, 1);

  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const audit = (await (
    await fetch(running.url + '/api/audit', { headers: { authorization: `Bearer ${token}` } })
  ).json()) as AuditPage;
  const whats = audit.entries.map((e) => e.what);
  assert.ok(whats.includes('开始扫码设置插件 飞书'));
  assert.ok(whats.includes('扫码设置好了插件 飞书'));
  assert.ok(audit.entries.every((e) => !JSON.stringify(e).includes('n3w')));
});

test('a declined scan says so and keeps nothing; a cancelled one goes away quietly', async (t) => {
  const scan = fakeScan();
  const { call, plugin } = await setup(t, scan.register);
  await call('/settings/plugins/feishu/setup', 'POST');
  scan.answer({ ok: false, code: 'access_denied' });
  let seen: string | undefined;
  for (let i = 0; i < 200 && seen === undefined; i++) {
    seen = plugin((await call('/settings')).body).setup?.failed;
    if (seen === undefined) await new Promise((r) => setTimeout(r, 10));
  }
  assert.match(seen!, /取消了/);
  const listed = plugin((await call('/settings')).body);
  assert.equal(listed.on, false);
  assert.equal(listed.binding?.bound, undefined);
  assert.equal(listed.fields?.find((f) => f.key === 'appId')?.set, false);
  const cleared = await call('/settings/plugins/feishu/setup', 'DELETE');
  assert.equal(plugin(cleared.body).setup?.failed, undefined);

  await call('/settings/plugins/feishu/setup', 'POST');
  const cancelled = await call('/settings/plugins/feishu/setup', 'DELETE');
  assert.equal(scan.aborted(), true, 'the scan stops waiting');
  assert.equal(plugin(cancelled.body).setup?.running, undefined);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(plugin((await call('/settings')).body).setup?.failed, undefined);
});

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

test('Feishu forwards image messages to the main assistant and sends the reply back', async (t) => {
  const { running, feishu, until, script } = await bound(t, {
    img_v3_1: { bytes: PNG_1X1, mimeType: 'image/png' },
  });
  let sawImage = false;
  script((context) => {
    const user = context.messages.findLast((m) => m.role === 'user');
    sawImage =
      Array.isArray(user?.content) &&
      user.content.some((b) => b.type === 'image' && b.data === PNG_1X1.toString('base64'));
    return fauxAssistantMessage([fauxText('飞书发来的图片我看到了。')]);
  });
  await feishu.sendRaw({
    chatType: 'p2p',
    senderType: 'user',
    senderId: 'ou_me',
    messageId: 'om_123',
    text: '看看这张图',
    imageKeys: ['img_v3_1'],
  });
  await until(() => feishu.sent.some((m) => m.text === '飞书发来的图片我看到了。'));
  assert.equal(sawImage, true);
  assert.equal(running.ledger.chat.recent()[0]?.attachments?.length, 1);

  // Image-only message works too and still routes the reply back to Feishu.
  script(fauxAssistantMessage([fauxText('纯图片也收到了。')]));
  await feishu.sendRaw({
    chatType: 'p2p',
    senderType: 'user',
    senderId: 'ou_me',
    messageId: 'om_124',
    imageKeys: ['img_v3_1'],
  });
  await until(() => feishu.sent.some((m) => m.text === '纯图片也收到了。'));

  // More than 4 images is refused with a plain reply.
  await feishu.sendRaw({
    chatType: 'p2p',
    senderType: 'user',
    senderId: 'ou_me',
    messageId: 'om_125',
    imageKeys: ['a', 'b', 'c', 'd', 'e'],
  });
  assert.match(feishu.sent.at(-1)!.text!, /最多发 4 张图片/);
});

test('Feishu native replies map parent_id to the referenced Quokka message or approval card', async (t) => {
  const { running, feishu, until, script } = await bound(t);

  // 1. A brief arrives in Feishu; user replies natively to that Feishu message.
  const brief = running.ledger.routines.create({
    title: '早报',
    kind: 'brief',
    schedule: { type: 'daily', time: '09:00', weekdays: true },
    text: '',
  });
  running.ledger.routines.ran(brief.id, {
    status: 'done',
    result: '2 项需要你',
    content: '早报：今天有 2 个失败的 CI 需要处理。',
  });
  const briefRun = running.ledger.routines.get(brief.id)!.lastRunId!;
  await until(() => feishu.sent.some((m) => m.text?.includes('2 个失败的 CI')));
  const feishuBriefId = feishu.sent.find((m) => m.text?.includes('2 个失败的 CI'))!.id;

  let seenPrompt = '';
  script((ctx) => {
    seenPrompt = JSON.stringify(ctx.messages);
    return fauxAssistantMessage([fauxText('好的，我来先看这两个 CI。')]);
  });
  await feishu.sendRaw({
    chatType: 'p2p',
    senderType: 'user',
    senderId: 'ou_me',
    messageId: 'om_reply_brief',
    parentId: feishuBriefId,
    text: '先看第一个',
  });
  await until(() => feishu.sent.some((m) => m.text === '好的，我来先看这两个 CI。'));
  const userReply = running.ledger.chat.recent().find((m) => m.text === '先看第一个');
  assert.equal(userReply?.about?.kind, 'report');
  assert.equal(userReply?.about?.id, `${brief.id}/${briefRun}`);
  assert.match(seenPrompt, /2 个失败的 CI/);

  // 2. An approval card arrives in Feishu; user replies natively to the card to ask a question.
  const asked = running.gate.request(
    { ...push, what: '推送分支 fix-ci 到 origin', preview: 'git push origin fix-ci' },
    { watched: true },
  );
  await until(() => feishu.sent.some((m) => m.card !== undefined));
  const feishuCardId = feishu.sent.find((m) => m.card !== undefined)!.id;
  const approvalId = running.gate.list()[0]!.id;

  let seenCardPrompt = '';
  script((ctx) => {
    seenCardPrompt = JSON.stringify(ctx.messages);
    return fauxAssistantMessage([fauxText('这次推送只会提交 fix-ci 分支。')]);
  });
  await feishu.sendRaw({
    chatType: 'p2p',
    senderType: 'user',
    senderId: 'ou_me',
    messageId: 'om_reply_card',
    parentId: feishuCardId,
    text: '这个分支改了什么？',
  });
  await until(() => feishu.sent.some((m) => m.text === '这次推送只会提交 fix-ci 分支。'));
  const cardQuestion = running.ledger.chat.recent().find((m) => m.text === '这个分支改了什么？');
  assert.deepEqual(cardQuestion?.about, {
    kind: 'approval',
    id: approvalId,
    title: '推送分支 fix-ci 到 origin',
  });
  assert.match(seenCardPrompt, /approval card/);
  running.gate.decide(approvalId, 'deny');
  await asked;

  // 3. Unknown parentId degrades gracefully without failing.
  script(fauxAssistantMessage([fauxText('收到了。')]));
  await feishu.sendRaw({
    chatType: 'p2p',
    senderType: 'user',
    senderId: 'ou_me',
    messageId: 'om_unknown_parent',
    parentId: 'om_never_seen',
    text: '随便问一句',
  });
  await until(() => feishu.sent.some((m) => m.text === '收到了。'));
  const plain = running.ledger.chat.recent().find((m) => m.text === '随便问一句');
  assert.equal(plain?.about, undefined);
});

test('Feishu bounds long outbound replies with an app link and guards card byte limits', async (t) => {
  const { feishu, until, script } = await bound(t);

  // Long assistant reply is trimmed cleanly and carries the app hint without splitting surrogate pairs.
  const longReply = `${'这是一段很长的分析内容，'.repeat(400)}😀`;
  script(fauxAssistantMessage([fauxText(longReply)]));
  await feishu.say('ou_me', '写一份完整长报告');
  await until(() => feishu.sent.some((m) => m.text?.includes('完整内容请在 Quokka 查看')));
  const outbound = feishu.sent.at(-1)!.text!;
  assert.ok(outbound.length <= OUTBOUND_TEXT_MAX);
  assert.ok(outbound.includes('完整内容请在 Quokka 查看'));

  // Direct helper check: preserves surrogate pair boundary and passes through short strings.
  const emojiWall = '😀'.repeat(OUTBOUND_TEXT_MAX);
  const trimmedEmoji = formatOutboundText(emojiWall, 'https://example.test/chat');
  assert.ok(trimmedEmoji.endsWith('https://example.test/chat'));
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(trimmedEmoji));
  assert.equal(formatOutboundText('简短回复'), '简短回复');

  // Card byte budget & layout: long where/why switches to full-width fields; oversized confirm-floor
  // card cannot be confirmed in Feishu even when preview itself is under FLOOR_MAX.
  const longWhere = 'https://github.com/org/repo/pull/12345/files/' + 'segment/'.repeat(12);
  const normalCard = approvalCard(
    {
      id: 'a-long-where',
      taskId: 't1',
      runtime: 'agy',
      effect: 'external-write',
      what: '第一行标题\n第二行补充说明',
      where: longWhere,
      why: '需要跨出工作区边界执行操作并更新远端分支状态以完成本次修复',
      preview: 'git push origin fix-ci',
      reversible: true,
      confirmFloor: false,
      editable: false,
      answers: ['once', 'deny'],
      state: 'waiting',
      createdAt: new Date().toISOString(),
    },
    'https://example.test/needs-you',
  ) as {
    schema: string;
    header: { title: { content: string }; text_tag_list?: { text: { content: string } }[] };
    body: { elements: { tag: string; flex_mode?: string; text?: { content: string } }[] };
  };
  assert.equal(normalCard.schema, '2.0');
  assert.equal(normalCard.header.title.content.includes('\n'), false);
  assert.equal(normalCard.header.text_tag_list?.[0]?.text.content, '可以撤回');
  assert.equal(
    normalCard.body.elements[0]?.tag,
    'div',
    'long where/why uses stacked full-width divs',
  );
  assert.equal(normalCard.body.elements[1]?.text?.content, longWhere);

  const shortCard = approvalCard(
    {
      id: 'a-short-where',
      taskId: 't1',
      runtime: 'agy',
      effect: 'external-write',
      what: '推送分支',
      where: 'owner/repo',
      why: '同步远端',
      preview: 'git push origin fix-ci',
      reversible: true,
      confirmFloor: false,
      editable: false,
      answers: ['once', 'deny'],
      state: 'waiting',
      createdAt: new Date().toISOString(),
    },
    undefined,
  ) as {
    body: { elements: { tag: string; flex_mode?: string }[] };
  };
  assert.equal(shortCard.body.elements[0]?.tag, 'column_set');
  assert.equal(shortCard.body.elements[0]?.flex_mode, 'bisect');

  const oversizedFloor = {
    id: 'a-floor-bytes',
    taskId: 't1',
    runtime: 'assistant',
    effect: 'public' as const,
    what: '公开发布评论',
    where: '测'.repeat(9000),
    why: '会公开发布',
    preview: '短预览',
    reversible: false,
    confirmFloor: true,
    editable: true,
    answers: ['once' as const, 'deny' as const],
    state: 'waiting' as const,
    createdAt: new Date().toISOString(),
  };
  assert.equal(confirmable(oversizedFloor), false);
  const floorCard = approvalCard(oversizedFloor, 'https://example.test/needs-you');
  const floorJson = JSON.stringify(floorCard);
  assert.ok(Buffer.byteLength(floorJson, 'utf8') <= CARD_MAX_BYTES);
  assert.equal(floorJson.includes('"answer":"once"'), false);
  assert.match(floorJson, /在 Quokka 里打开/);

  const settled = settledCard({ ...oversizedFloor, state: 'denied' });
  assert.ok(Buffer.byteLength(JSON.stringify(settled), 'utf8') < 4000);
});

test('Feishu tags inbound messages with channel provenance while keeping visible text clean', async (t) => {
  const { running, feishu, until, script } = await bound(t);
  let seenUserContent = '';
  script((ctx) => {
    const user = ctx.messages.findLast((m) => m.role === 'user');
    seenUserContent =
      typeof user?.content === 'string' ? user.content : JSON.stringify(user?.content);
    return fauxAssistantMessage([fauxText('当前飞书插件不支持列出群组。')]);
  });
  await feishu.sendRaw({
    chatType: 'p2p',
    senderType: 'user',
    senderId: 'ou_me',
    messageId: 'om_channel_1',
    text: '我有哪些群组',
  });
  await until(() => feishu.sent.some((m) => m.text?.includes('不支持列出群组')));

  assert.match(seenUserContent, /\[channel: feishu\]/);
  assert.match(running.plugins.prompts().join('\n'), /Feishu channel:/);
  const stored = running.ledger.chat
    .recent()
    .find((m) => m.role === 'user' && m.text === '我有哪些群组');
  assert.ok(stored);
  assert.equal(stored.text.includes('[channel:'), false);
});

test('Feishu updates an approved card to void when stillCurrent fails after button press', async (t) => {
  const { running, feishu, until } = await bound(t);
  const asked = running.gate.request(push, {
    watched: true,
    stillCurrent: async () => false,
  });
  await until(() => feishu.sent.some((m) => m.card));
  const id = running.gate.list()[0]!.id;

  const reply = await feishu.press('ou_me', { approvalId: id, answer: 'once' });
  assert.equal(reply.toast?.type, 'success');
  assert.equal((await asked).run, false);
  await until(() => feishu.updated.some((u) => JSON.stringify(u.card).includes('作废')));
  assert.match(JSON.stringify(feishu.updated.at(-1)!.card), /作废/);
});

test('Feishu serializes card send and settlement updates so rapid decisions never leave zombie cards', async (t) => {
  const { running, feishu, until } = await bound(t, { sendCardDelayMs: 60 });
  const asked = running.gate.request(push, { watched: true });
  const id = running.gate.list()[0]!.id;
  // Decide immediately while sendCard is still in flight.
  running.gate.decide(id, 'deny');
  assert.equal((await asked).run, false);
  await until(() => feishu.updated.length === 1);
  assert.equal(feishu.sent.filter((m) => m.card).length, 1);
  assert.equal(feishu.updated[0]!.id, feishu.sent.find((m) => m.card)!.id);
  assert.match(JSON.stringify(feishu.updated[0]!.card), /已拒绝/);
});

test('Feishu reconciles voided cards after restart and sends waiting cards raised while offline', async (t) => {
  const stateDir = join(tempDir(t), 'state-restart');
  const first = await setup(t, undefined, {}, stateDir);
  await first.call('/settings/plugins/feishu', 'PUT', { on: true });
  await first.call('/settings/plugins/feishu/config', 'PUT', {
    values: { appId: 'cli_1', appSecret: 's3cret' },
  });
  const code = first.plugin((await first.call('/settings/plugins/feishu/binding', 'POST')).body)
    .binding!.code!;
  await first.feishu.say('ou_me', code);
  first.feishu.sent.length = 0;

  // Raise a waiting approval and let Feishu send its card before stopping the daemon.
  void first.running.gate.request(push, { watched: true });
  await first.until(() => first.feishu.sent.some((m) => m.card));
  const cardMsgId = first.feishu.sent.find((m) => m.card)!.id;
  await first.running.stop();

  // Start a new daemon on the same stateDir: gate.voidLeftovers() voids the card before plugins.start().
  const second = await setup(t, undefined, {}, stateDir);
  await second.until(() => second.feishu.updated.some((u) => u.id === cardMsgId));
  assert.match(JSON.stringify(second.feishu.updated.find((u) => u.id === cardMsgId)!.card), /作废/);

  // Turn Feishu off, raise a new waiting approval, then turn Feishu back on: reconcile sends it.
  await second.call('/settings/plugins/feishu', 'PUT', { on: false });
  const waitingWhileOff = second.running.gate.request(push, { watched: true });
  const waitingId = second.running.gate.list()[0]!.id;
  second.feishu.sent.length = 0;
  await second.call('/settings/plugins/feishu', 'PUT', { on: true });
  await second.until(() => second.feishu.sent.some((m) => m.card));
  assert.match(JSON.stringify(second.feishu.sent.find((m) => m.card)!.card), /Push branch/);
  second.running.gate.decide(waitingId, 'deny');
  await waitingWhileOff;
});

test('Feishu falls back to http(s)-only card links when custom quokka:// scheme is rejected', async (t) => {
  const { running, feishu, until } = await bound(t, { rejectQuokkaCardScheme: true });
  const long = 'x'.repeat(3500);
  const asked = running.gate.request(
    { ...push, tool: 'github.comment', effect: 'public', what: 'Post a comment', preview: long },
    { watched: true },
  );
  await until(() => feishu.sent.some((m) => m.card));
  const cardJson = JSON.stringify(feishu.sent.find((m) => m.card)!.card);
  assert.equal(cardJson.includes('quokka://'), false);
  assert.match(cardJson, /飞书里放不下/);
  running.gate.decide(running.gate.list()[0]!.id, 'deny');
  await asked;
});

test('Feishu delivers check reports in full from their run records, and a missed one-off check', async (t) => {
  const { running, feishu, until, script } = await bound(t, { enableMarkdown: true });
  // Put conversation on Web so `here` is false.
  script(fauxAssistantMessage([fauxText('网页端收到。')]));
  await running.assistant.send('从网页发消息');
  await until(() => running.ledger.chat.recent().some((m) => m.text === '网页端收到。'));
  feishu.sent.length = 0;

  // Create and run a scheduled check routine: trigger prompt must NOT be sent, report MUST be sent.
  const routine = running.ledger.routines.create({
    title: '每小时健康巡检',
    kind: 'check',
    schedule: { type: 'every', minutes: 60 },
    text: '检查所有仓库是否有失败的 CI 并总结',
  });
  script(fauxAssistantMessage([fauxText('## 巡检结果\n全部 CI 均通过。')]));
  const run = async (check: typeof routine) => {
    const outcome = await running.assistant.runRoutine(check);
    assert.ok(outcome !== 'busy');
    running.ledger.routines.ran(check.id, outcome);
  };
  await run(routine);
  await until(() => feishu.sent.some((m) => m.text?.includes('全部 CI 均通过')));
  assert.equal(
    feishu.sent.some((m) => m.text?.includes('检查所有仓库是否有失败的 CI')),
    false,
    'raw check trigger instruction is not echoed to Feishu',
  );
  const report = feishu.sent.find((m) => m.text?.includes('全部 CI 均通过'))!;
  assert.equal(report.markdown?.title, '每小时健康巡检');

  // Quiet-when-OK check: stays silent when OK, and delivers alert notice when an issue is found.
  const quietRoutine = running.ledger.routines.create({
    title: '线上异常巡检',
    kind: 'check',
    schedule: { type: 'every', minutes: 60 },
    text: '检查线上是否有告警',
    quietWhenOk: true,
  });
  feishu.sent.length = 0;
  script(fauxAssistantMessage([fauxText('[QUIET] 一切正常。')]));
  await run(quietRoutine);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(feishu.sent.length, 0, 'quiet-when-OK normal run stays silent in Feishu');

  script(fauxAssistantMessage([fauxText('发现 1 条线上 5xx 告警。')]));
  await run(quietRoutine);
  await until(() => feishu.sent.some((m) => m.text?.includes('发现 1 条线上 5xx 告警')));
  assert.equal(
    feishu.sent.find((m) => m.text?.includes('发现 1 条线上 5xx 告警'))?.markdown?.title,
    '线上异常巡检',
  );

  // A missed slot of a repeating check is not worth a message; a missed one-off check is.
  const missedAt = Date.now() - 3_600_000;
  const once = running.ledger.routines.create({
    title: '发布检查',
    kind: 'check',
    schedule: { type: 'once', at: new Date(missedAt).toISOString() },
    text: '看发布状态',
  });
  running.ledger.routines.missed(quietRoutine.id, missedAt, '离线期间错过，已跳过');
  running.ledger.routines.missed(once.id, missedAt, '未自动运行', Date.now(), '发布检查错过了。');
  await until(() => feishu.sent.some((m) => m.text?.includes('发布检查错过了')));
  assert.equal(
    feishu.sent.some((m) => m.text?.includes('已跳过')),
    false,
  );
});

test('Feishu deduplicates messageId, shows Typing reaction, supports file uploads, and cleans orphan attachments', async (t) => {
  const csvBytes = Buffer.from('name,score\nalice,95\n', 'utf8');
  const { running, feishu, until, script } = await bound(t, {
    enableReactions: true,
    fileDownloads: {
      file_csv_1: { bytes: csvBytes, mimeType: 'application/octet-stream' },
      file_big_1: new ResourceTooLargeError('file'),
    },
    imageErrors: {
      img_big_1: new ResourceTooLargeError('image'),
    },
  });

  // Duplicate message_id is ignored after first delivery.
  script(fauxAssistantMessage([fauxText('表格已收到。')]));
  const msg: IncomingMessage = {
    chatType: 'p2p',
    senderType: 'user',
    senderId: 'ou_me',
    messageId: 'om_csv_dup',
    text: '分析这个文件',
    files: [{ fileKey: 'file_csv_1', fileName: 'scores.csv' }],
  };
  await feishu.sendRaw(msg);
  await feishu.sendRaw(msg);
  await until(() => feishu.sent.some((m) => m.text === '表格已收到。'));
  await until(() => feishu.reactions.some((r) => r.action === 'remove'));
  assert.equal(
    running.ledger.chat.recent().filter((m) => m.text === '分析这个文件').length,
    1,
    'duplicate message_id delivered only once',
  );
  assert.equal(running.ledger.chat.recent()[0]?.attachments?.[0]?.filename, 'scores.csv');
  assert.equal(feishu.reactions[0]?.action, 'add');
  assert.equal(feishu.reactions[0]?.emoji, 'Typing');

  // Oversized image/file get specific size-limit messages.
  await feishu.sendRaw({
    chatType: 'p2p',
    senderType: 'user',
    senderId: 'ou_me',
    messageId: 'om_big_img',
    imageKeys: ['img_big_1'],
  });
  assert.match(feishu.sent.at(-1)!.text!, /超过 10 MB/);

  await feishu.sendRaw({
    chatType: 'p2p',
    senderType: 'user',
    senderId: 'ou_me',
    messageId: 'om_big_file',
    files: [{ fileKey: 'file_big_1', fileName: 'huge.pdf' }],
  });
  assert.match(feishu.sent.at(-1)!.text!, /超过 10 MB/);

  // Stale parentId pointing to a deleted/non-existent Quokka message degrades gracefully instead of 400.
  running.ledger.setSetting(
    'plugin.feishu.data.replyMap',
    JSON.stringify([['om_deleted_target', { messageId: 999999 }]]),
  );
  // Reload plugin to pick up manually injected replyMap.
  await running.plugins.turn('feishu', false);
  await running.plugins.turn('feishu', true);
  feishu.sent.length = 0;
  script(fauxAssistantMessage([fauxText('降级后正常收到。')]));
  await feishu.sendRaw({
    chatType: 'p2p',
    senderType: 'user',
    senderId: 'ou_me',
    messageId: 'om_stale_reply',
    parentId: 'om_deleted_target',
    text: '旧消息回复',
  });
  await until(() => feishu.sent.some((m) => m.text === '降级后正常收到。'));

  // Failed send (e.g. assistant 409 busy after uploadAttachment) cleans up orphan attachments immediately.
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((r) => (releaseSlow = r));
  script(async () => {
    await slowGate;
    return fauxAssistantMessage([fauxText('慢回复完成。')]);
  });
  await running.assistant.send('占住回复中');
  try {
    const countBefore = (
      running.ledger.db.prepare('SELECT COUNT(*) AS n FROM chat_attachment').get() as { n: number }
    ).n;
    await feishu.sendRaw({
      chatType: 'p2p',
      senderType: 'user',
      senderId: 'ou_me',
      messageId: 'om_busy_upload',
      text: '分析这个文件',
      files: [{ fileKey: 'file_csv_1', fileName: 'scores.csv' }],
    });
    assert.match(feishu.sent.at(-1)!.text!, /正在回复/);
    const countAfter = (
      running.ledger.db.prepare('SELECT COUNT(*) AS n FROM chat_attachment').get() as { n: number }
    ).n;
    assert.equal(countAfter, countBefore, 'uploaded orphan attachment was cleaned up on 409');
  } finally {
    releaseSlow();
  }
  await until(() => running.ledger.chat.recent().some((m) => m.text === '慢回复完成。'));
});

test('Feishu coalesces multi-turn tool preludes and forwards assistant-generated attachments', async (t) => {
  const { running, feishu, until, script } = await bound(t, {
    enableMarkdown: true,
    enableOutboundMedia: true,
  });
  script(
    fauxAssistantMessage([fauxText('我先查一下当前状态。'), fauxToolCall('get_status', {})]),
    fauxAssistantMessage([fauxText('状态正常，一切就绪。')]),
  );
  await feishu.say('ou_me', '现在状态怎么样？', { messageId: 'om_multi_1' });
  await until(() => feishu.sent.some((m) => m.text === '状态正常，一切就绪。'));
  assert.equal(
    feishu.sent.some((m) => m.text?.includes('我先查一下当前状态')),
    false,
    'intermediate tool-prelude turn is not spammed to Feishu',
  );

  // Assistant message with an attached generated image is delivered via sendImage.
  const uploaded = running.assistant.uploadAttachment(PNG_1X1, 'image/png', 'chart.png');
  running.ledger.chat.append({
    role: 'assistant',
    body: { role: 'assistant', content: [], stopReason: 'stop' },
    text: '图表已生成。',
    attachmentIds: [uploaded.id],
  });
  await until(() => feishu.sent.some((m) => m.image !== undefined));
  assert.equal(feishu.sent.find((m) => m.image)?.image?.mimeType, 'image/png');
});

test('Feishu persists here across restart, routes approval notices, and updates reconnecting health', async (t) => {
  const { running, feishu, call, plugin, until, script } = await bound(t);
  script(fauxAssistantMessage([fauxText('在飞书收到。')]));
  await feishu.say('ou_me', '你好', { messageId: 'om_persist_1' });
  await until(() => feishu.sent.some((m) => m.text === '在飞书收到。'));

  // Turning plugin off and back on preserves `here = true`.
  await call('/settings/plugins/feishu', 'PUT', { on: false });
  await call('/settings/plugins/feishu', 'PUT', { on: true });
  feishu.sent.length = 0;
  running.ledger.chat.append({
    role: 'notice',
    body: { text: '后台任务已完成。', timestamp: Date.now() },
    text: '后台任务已完成。',
  });
  await until(() => feishu.sent.some((m) => m.text === '后台任务已完成。'));

  // Approving a card in Feishu while `here === false` still routes the outcome notice back to Feishu.
  script(fauxAssistantMessage([fauxText('网页收到。')]));
  await running.assistant.send('切回网页');
  await until(() => running.ledger.chat.recent().some((m) => m.text === '网页收到。'));
  feishu.sent.length = 0;
  const asked = running.gate.request(push, { watched: true });
  await until(() => feishu.sent.some((m) => m.card));
  const approvalId = running.gate.list()[0]!.id;
  await feishu.press('ou_me', { approvalId, answer: 'once' });
  await asked;
  running.ledger.chat.append({
    role: 'notice',
    body: { text: '推送分支 fix-ci 已完成。', timestamp: Date.now() },
    text: '推送分支 fix-ci 已完成。',
    taskIds: ['task-1'],
  });
  await until(() => feishu.sent.some((m) => m.text === '推送分支 fix-ci 已完成。'));

  // Reconnecting callback updates health status and emits settings.changed.
  let settingsChanged = 0;
  const unsub = running.ledger.events.subscribe((ev) => {
    if (ev.data.type === 'settings.changed') settingsChanged++;
  });
  t.after(unsub);
  feishu.triggerReconnecting();
  assert.equal(plugin((await call('/settings')).body).health?.status, 'error');
  assert.match(plugin((await call('/settings')).body).health?.detail ?? '', /重新连接/);
  assert.ok(settingsChanged >= 1);
  feishu.triggerReady();
  assert.equal(plugin((await call('/settings')).body).health?.status, 'ok');
});

test('Feishu gets a task ending once, though the app shows every one', async (t) => {
  const { running, feishu, until, script } = await bound(t);
  script(fauxAssistantMessage([fauxText('在飞书收到。')]));
  await feishu.say('ou_me', '你好', { messageId: 'om_repeat_1' });
  await until(() => feishu.sent.some((m) => m.text === '在飞书收到。'));
  feishu.sent.length = 0;

  const task = running.ledger.tasks.create({
    title: '对比方案',
    goal: 'g',
    runtime: 'codex',
    repository: '',
  });
  for (const summary of ['第一轮结论', '第二轮结论'])
    running.assistant.notifyTaskEnded(
      running.ledger.tasks.update(task.id, { status: 'done', summary }),
    );
  running.ledger.chat.append({ role: 'notice', body: {}, text: '后面的另一条' });
  await until(() => feishu.sent.some((m) => m.text === '后面的另一条'));

  assert.deepEqual(
    feishu.sent.map((m) => m.text),
    ['任务「对比方案」已完成：第一轮结论', '后面的另一条'],
  );
  assert.equal(running.ledger.chat.recent().filter((m) => m.taskIds?.includes(task.id)).length, 2);
});

test('Feishu parses rich post links/code blocks, strips mentions, and renders replyTo & proposal cards', () => {
  const post = parsePost(
    JSON.stringify({
      zh_cn: {
        title: '排查记录',
        content: [
          [
            { tag: 'text', text: '请看 ' },
            { tag: 'a', text: 'PR #42', href: 'https://github.com/org/repo/pull/42' },
            { tag: 'at', user_name: 'Alice' },
          ],
          [{ tag: 'code_block', language: 'ts', text: 'const x = 1;\n' }],
          [{ tag: 'img', image_key: 'img_k1' }],
        ],
      },
    }),
  );
  assert.match(post.text ?? '', /排查记录/);
  assert.match(post.text ?? '', /\[PR #42\]\(https:\/\/github\.com\/org\/repo\/pull\/42\)/);
  assert.match(post.text ?? '', /@Alice/);
  assert.match(post.text ?? '', /```ts\nconst x = 1;\n```/);
  assert.deepEqual(post.imageKeys, ['img_k1']);

  assert.equal(
    stripMentions('@_user_1 帮我看一下 @_user_2 的提交', [
      { key: '@_user_1', name: 'Quokka', mentioned_type: 'app' },
      { key: '@_user_2', name: 'Bob', id: { open_id: 'ou_bob' } },
    ]),
    '帮我看一下 @Bob 的提交',
  );
  assert.deepEqual(parseFile(JSON.stringify({ file_key: 'fk_1', file_name: 'report.pdf' })), [
    { fileKey: 'fk_1', fileName: 'report.pdf' },
  ]);

  const card = approvalCard(
    {
      id: 'a-prop',
      taskId: 'assistant',
      runtime: 'agy',
      effect: 'local-write',
      what: '开始任务：修复构建',
      where: 'org/repo',
      why: '需要确认启动',
      preview: '修复 CI',
      reversible: true,
      confirmFloor: false,
      answers: ['once', 'revise', 'deny'],
      state: 'waiting',
      createdAt: new Date().toISOString(),
      replyTo: { author: 'reviewer', text: 'Please fix the flaky test before merging.' },
      proposal: {
        approvalId: 'a-prop',
        title: '修复构建',
        runtime: 'agy',
        where: 'org/repo',
        summary: '修复 CI',
        goal: '修复 CI',
        willAsk: [],
        state: 'waiting',
      },
    },
    undefined,
  );
  const cardJson = JSON.stringify(card);
  assert.match(cardJson, /回复 reviewer/);
  assert.match(cardJson, /Please fix the flaky test/);
  assert.match(cardJson, /开始任务/);
  assert.match(cardJson, /先不用/);

  const revised = settledCard({
    id: 'a-prop',
    taskId: 'assistant',
    runtime: 'agy',
    effect: 'local-write',
    what: '开始任务：修复构建',
    where: 'org/repo',
    why: '需要确认启动',
    preview: '修复 CI',
    reversible: true,
    confirmFloor: false,
    answers: ['once', 'revise', 'deny'],
    state: 'void',
    answer: 'revise',
    createdAt: new Date().toISOString(),
  });
  assert.match(JSON.stringify(revised), /已要求修改/);
});

test('Feishu normalizes Markdown, rewrites links/HTML, builds table cards, and cleans plain-text fallback', () => {
  // Single-newline prose, Setext headings, H1–H3 demotion, duplicate title removal, and block spacing.
  const raw = [
    '# 早报',
    '第一行摘要',
    '第二行摘要<br>带换行',
    '小节标题',
    '---',
    '- 列表一',
    '- 列表二',
    '引用前文字',
    '> 引用第一行',
    '> 引用第二行',
    '<details><summary>展开详情</summary><b>加粗</b>与<user@example.com></details>',
    '```ts',
    '# 保留代码块里的标题和 <br> 和 [相对](/tasks/1)',
    '```',
    '行内代码 `<b>不转义</b> /tasks/1` 与 [任务](/tasks/t1) 和 [本地](file:///etc/passwd)',
    '![外链图](https://example.com/a.png) ![飞书图](img_v3_abc123)',
  ].join('\n');

  const normalized = normalizeFeishuMarkdown(raw, {
    title: '早报',
    appLink: (p) => `https://app.example.test${p}`,
  });

  // Redundant leading `# 早报` matching title is removed.
  assert.equal(normalized.startsWith('#### 早报'), false);
  // Adjacent prose lines and `<br>` are promoted to hard breaks (`\n\n`).
  assert.ok(normalized.includes('第一行摘要\n\n第二行摘要\n\n带换行'));
  // Setext `---` heading is converted and demoted to H5, separated from the list with `\n\n`.
  assert.ok(normalized.includes('##### 小节标题\n\n- 列表一\n- 列表二'));
  // Blockquotes are separated from surrounding prose while keeping lines inside tight.
  assert.ok(normalized.includes('引用前文字\n\n> 引用第一行\n> 引用第二行'));
  // HTML tags and email autolinks are converted cleanly.
  assert.ok(normalized.includes('**展开详情**'));
  assert.ok(normalized.includes('**加粗**与user@example.com'));
  // Code blocks and inline code are protected verbatim.
  assert.ok(normalized.includes('# 保留代码块里的标题和 <br> 和 [相对](/tasks/1)'));
  assert.ok(normalized.includes('`<b>不转义</b> /tasks/1`'));
  // Relative `/tasks/t1` resolves via appLink; invalid `file://` drops to label; external image becomes link; Feishu img_ key preserved.
  assert.ok(normalized.includes('[任务](https://app.example.test/tasks/t1)'));
  assert.ok(normalized.includes('和 本地'));
  assert.equal(normalized.includes('file:///etc/passwd'), false);
  assert.ok(normalized.includes('[外链图](https://example.com/a.png)'));
  assert.ok(normalized.includes('![飞书图](img_v3_abc123)'));

  // Without appLink (remote access off), relative `/tasks/...` degrades to plain label and `/api/...` never links out.
  const noRemote = normalizeFeishuMarkdown(
    '[查看](/tasks/t1) [接口](/api/assistant/attachments/a1)',
    {
      appLink: (p) => (p.startsWith('/tasks') ? undefined : `https://app.example.test${p}`),
    },
  );
  assert.equal(noRemote, '查看 接口');

  // Table detection ignores tables inside code blocks, converts `<br>` inside cells to ` / `, and splits >4 tables across Card 2.0 markdown elements.
  assert.equal(hasMarkdownTable('```md\n| a | b |\n| --- | --- |\n| 1 | 2 |\n```'), false);
  const tableMd = normalizeFeishuMarkdown(
    '表格如下\n| 项目 | 状态 |\n| --- | --- |\n| CI<br>测试 | 通过 |\n说明文字',
  );
  assert.equal(hasMarkdownTable(tableMd), true);
  assert.ok(
    tableMd.includes(
      '表格如下\n\n| 项目 | 状态 |\n| --- | --- |\n| CI / 测试 | 通过 |\n\n说明文字',
    ),
  );

  const fiveTables = Array.from(
    { length: 5 },
    (_, i) => `#### 表 ${i + 1}\n\n| 列 | 值 |\n| --- | --- |\n| k${i} | v${i} |`,
  ).join('\n\n');
  const mdCard = buildMarkdownCard(fiveTables, '巡检汇总') as {
    schema: string;
    config: { width_mode: string; summary?: { content: string } };
    header?: { title: { content: string } };
    body: { elements: { tag: string; content: string }[] };
  };
  assert.equal(mdCard.schema, '2.0');
  assert.equal(mdCard.config.width_mode, 'fill');
  assert.equal(mdCard.header?.title.content, '巡检汇总');
  assert.equal(mdCard.body.elements.length, 2, 'splits >4 tables across two markdown elements');
  assert.ok(mdCard.body.elements.every((el) => el.tag === 'markdown'));

  // Plain-text fallback unescapes `brief.ts`-style backslash escapes and strips Markdown syntax while keeping code intact.
  const briefPlain = markdownToPlainText(
    '### 需要你\n- **任务** foo\\_bar \\[tag\\] [详情](https://example.test/t1)\n\n```\nkeep\\_slash\n```',
    '每日简报',
  );
  assert.ok(briefPlain.startsWith('每日简报\n\n'));
  assert.ok(briefPlain.includes('任务 foo_bar [tag] 详情 (https://example.test/t1)'));
  assert.ok(briefPlain.includes('keep\\_slash'));
});

test('formatOutboundText closes open code fences and trims broken links or tables before truncation footer', () => {
  // Cut inside a fenced code block: closes ``` cleanly before appending the footer.
  const longCode = `说明文字\n\n\`\`\`ts\n${'const value = 1234567890;\n'.repeat(200)}\`\`\``;
  const trimmedCode = formatOutboundText(longCode, 'https://example.test/chat');
  assert.ok(trimmedCode.length <= OUTBOUND_TEXT_MAX);
  assert.ok(Buffer.byteLength(trimmedCode, 'utf8') <= OUTBOUND_TEXT_MAX_BYTES);
  assert.ok(trimmedCode.endsWith('https://example.test/chat'));
  const fenceLines = trimmedCode.split('\n').filter((line) => /^`{3,}/.test(line.trim()));
  assert.equal(fenceLines.length, 2, 'opening code fence is balanced with a closing fence');
  assert.ok(
    trimmedCode.indexOf('\n```\n\n…') > 0,
    'closing fence appears before the truncation ellipsis and footer',
  );

  // Cut on a dangling Markdown link near the end: trims partial `[label](https://...` before footer.
  const padded = `${'a'.repeat(OUTBOUND_TEXT_MAX - 90)} [半截链接](https://example.test/${'x'.repeat(200)})`;
  const trimmedLink = formatOutboundText(padded, 'https://example.test/chat');
  assert.equal(trimmedLink.includes('[半截链接]('), false);
  assert.ok(trimmedLink.endsWith('https://example.test/chat'));

  // Cut on a lone table header or header+delimiter: drops the incomplete table fragment.
  const loneTableTail = `${'正文段落。'.repeat(580)}\n\n| 列一 | 列二 |\n| --- | --- |\n| ${'数据'.repeat(100)} |`;
  const trimmedTable = formatOutboundText(loneTableTail);
  assert.ok(trimmedTable.length <= OUTBOUND_TEXT_MAX);
  assert.equal(/\n\| --- \| --- \|\s*…/.test(trimmedTable), false);
});

test('deliverMarkdown builds bilingual posts, routes tables to Card 2.0, and degrades cleanly on HTTP 4xx throws', async () => {
  // Bilingual `post` payload by default; falls back to domain locale when >26 KB.
  const smallPost = buildPostPayload('hello', '标题', 'feishu') as Record<string, unknown>;
  assert.ok('zh_cn' in smallPost && 'en_us' in smallPost);
  const hugeBody = '中'.repeat(5000); // ~15 KB single locale, ~30 KB bilingual
  const feishuLarge = buildPostPayload(hugeBody, undefined, 'feishu') as Record<string, unknown>;
  assert.deepEqual(Object.keys(feishuLarge), ['zh_cn']);
  const larkLarge = buildPostPayload(hugeBody, undefined, 'lark') as Record<string, unknown>;
  assert.deepEqual(Object.keys(larkLarge), ['en_us']);

  // Table message: tries Card 2.0 (`interactive`), falls back to `post` on Axios HTTP 400, then `text` on Feishu code 230001.
  const calls: { msgType: string; content: object }[] = [];
  const axios400 = Object.assign(new Error('Request failed with status code 400'), {
    response: { status: 400, data: { code: 230001, msg: 'invalid card' } },
  });
  const id = await deliverMarkdown('ou_me', '| A | B |\n| --- | --- |\n| 1 | 2 |', '报表', {
    domain: 'feishu',
    create: async (_to, msgType, content): Promise<ApiResult> => {
      calls.push({ msgType, content });
      if (msgType === 'interactive') throw axios400;
      if (msgType === 'post') return { code: 230002, msg: 'post rejected' };
      return { code: 0, data: { message_id: 'om_fallback_text' } };
    },
  });
  assert.equal(id, 'om_fallback_text');
  assert.deepEqual(
    calls.map((c) => c.msgType),
    ['interactive', 'post', 'text'],
  );
  assert.equal((calls[0]!.content as { schema?: string }).schema, '2.0');
  assert.match((calls[2]!.content as { text: string }).text, /^报表\n\n/);

  // Auth / permission / rate-limit / network errors must NOT be swallowed into plain text.
  assert.equal(isFallbackEligibleError({ response: { status: 401 } }), false);
  assert.equal(isFallbackEligibleError({ response: { status: 403 } }), false);
  assert.equal(isFallbackEligibleError({ response: { status: 429 } }), false);
  assert.equal(isFallbackEligibleError({ code: 99991400 }), false);
  assert.equal(isFallbackEligibleError(new Error('ECONNRESET')), false);

  await assert.rejects(
    deliverMarkdown('ou_me', '**hi**', undefined, {
      domain: 'feishu',
      create: async () => {
        throw Object.assign(new Error('rate limited'), { response: { status: 429 } });
      },
    }),
    /rate limited/,
  );
});

test('Feishu strips inline attachments in assistant replies, sends Markdown notices, routes tracked synthesis, and preserves v1 card settlement', async (t) => {
  const { running, feishu, until, script } = await bound(t, {
    enableMarkdown: true,
    enableOutboundMedia: true,
  });

  // 1. Assistant reply with inline `/api/assistant/attachments/<id>` image + file and relative `/tasks/...` link.
  const img = running.assistant.uploadAttachment(PNG_1X1, 'image/png', 'plot.png');
  const txt = running.assistant.uploadAttachment(Buffer.from('ok\n'), 'text/plain', 'report.txt');
  const extractedCheck = extractQuokkaAttachments(
    `见图 ![曲线](/api/assistant/attachments/${img.id}) 与 [报告](/api/assistant/attachments/${txt.id})`,
  );
  assert.deepEqual(extractedCheck.attachmentIds, [img.id, txt.id]);
  assert.equal(extractedCheck.text.includes('/api/assistant/attachments/'), false);

  script(
    fauxAssistantMessage([
      fauxText(
        `已完成分析：\n![曲线](/api/assistant/attachments/${img.id})\n下载 [报告](/api/assistant/attachments/${txt.id})，查看 [任务](/tasks/t9)`,
      ),
    ]),
  );
  await feishu.say('ou_me', '给我图表和报告', { messageId: 'om_att_reply' });
  await until(
    () =>
      feishu.sent.some((m) => m.markdown !== undefined) &&
      feishu.sent.some((m) => m.image !== undefined) &&
      feishu.sent.some((m) => m.file !== undefined),
  );
  const mdReply = feishu.sent.find((m) => m.markdown !== undefined)!;
  assert.equal(mdReply.markdown!.content.includes('/api/assistant/attachments/'), false);
  assert.equal(mdReply.markdown!.content.includes('(/tasks/t9)'), false);
  assert.ok(mdReply.markdown!.content.includes('下载 报告，查看 任务'));
  assert.equal(feishu.sent.find((m) => m.file !== undefined)?.file?.fileName, 'report.txt');

  // 2. Notice messages use sendMarkdown (not raw sendText).
  feishu.sent.length = 0;
  running.ledger.chat.append({
    role: 'notice',
    body: { text: '任务「修复构建」已完成：**3 项通过**，详见 `ci.log`', timestamp: Date.now() },
    text: '任务「修复构建」已完成：**3 项通过**，详见 `ci.log`',
    taskIds: ['task-md-notice'],
  });
  await until(() => feishu.sent.some((m) => m.markdown !== undefined));
  const noticeMsg = feishu.sent.find((m) => m.markdown !== undefined)!;
  assert.match(noticeMsg.markdown!.content, /\*\*3 项通过\*\*/);

  // 3. Tracked task synthesis (`role: 'assistant'` with `taskIds`) still reaches Feishu even when `here === false`.
  const asked = running.gate.request(push, { watched: true });
  await until(() => feishu.sent.some((m) => m.card !== undefined));
  const approvalId = running.gate.list()[0]!.id;
  await feishu.press('ou_me', { approvalId, answer: 'once' });
  await asked;
  // Switch conversation to Web so `here` becomes false.
  script(fauxAssistantMessage([fauxText('网页端收到。')]));
  await running.assistant.send('切到网页聊天');
  await until(() => running.ledger.chat.recent().some((m) => m.text === '网页端收到。'));
  feishu.sent.length = 0;

  running.ledger.chat.append({
    role: 'assistant',
    body: { role: 'assistant', content: [], stopReason: 'stop' },
    text: '分支 `fix-ci` 已推送，所有检查均已通过。',
    taskIds: ['task-1'],
  });
  await until(() => feishu.sent.some((m) => m.markdown?.content.includes('已推送')));

  // 4. Legacy pre-upgrade Card 1.0 persisted entry settles with Card JSON 1.0 (not 2.0) on press/update.
  const legacyApproval = {
    id: 'a-legacy-v1',
    taskId: 't1',
    runtime: 'agy',
    effect: 'external-write' as const,
    what: '旧版卡片审批',
    where: 'owner/repo',
    why: '兼容性验证',
    preview: 'git push',
    reversible: true,
    confirmFloor: false,
    answers: ['once' as const, 'deny' as const],
    state: 'approved' as const,
    createdAt: new Date().toISOString(),
  };
  const settledV1 = settledCard(legacyApproval, { schemaVersion: 1 }) as {
    schema?: string;
    elements?: { tag: string }[];
  };
  assert.equal(settledV1.schema, undefined);
  assert.equal(settledV1.elements?.[1]?.tag, 'note');
  const settledV2 = settledCard(legacyApproval) as {
    schema?: string;
    body?: { elements: { tag: string }[] };
  };
  assert.equal(settledV2.schema, '2.0');
  assert.equal(settledV2.body?.elements[1]?.tag, 'div');

  // Inject a legacy persisted `card.*` entry (no `schema` field) for a waiting approval and settle it via gate.
  const askedLegacy = running.gate.request(
    { ...push, what: '旧版卡片重新结算' },
    { watched: true },
  );
  await until(() =>
    feishu.sent.some(
      (m) => m.card !== undefined && JSON.stringify(m.card).includes('旧版卡片重新结算'),
    ),
  );
  const legacyId = running.gate.list()[0]!.id;
  running.ledger.setSetting(
    `plugin.feishu.data.card.${legacyId}`,
    JSON.stringify({ messageId: 'om_legacy_card_1', state: 'waiting' }),
  );
  feishu.updated.length = 0;
  running.gate.decide(legacyId, 'deny');
  await askedLegacy;
  await until(() => feishu.updated.some((u) => u.id === 'om_legacy_card_1'));
  const legacyUpdate = feishu.updated.find((u) => u.id === 'om_legacy_card_1')!.card as {
    schema?: string;
    elements?: unknown[];
  };
  assert.equal(legacyUpdate.schema, undefined, 'legacy V1 card settles using V1 schema');
  assert.ok(Array.isArray(legacyUpdate.elements));
});

test('extractQuokkaAttachments extracts both conversation attachments and safe task image routes', () => {
  const md = [
    '图表如下：',
    '![附件](/api/assistant/attachments/att-1)',
    '![任务图](/api/tasks/task-99/image?path=plots%2Frev.png)',
    '![非法穿越](/api/tasks/task-99/image?path=..%2Fsecret.png)',
    '`![代码里不提取](/api/tasks/task-99/image?path=plots%2Fcode.png)`',
  ].join('\n');
  const extracted = extractQuokkaAttachments(md);
  assert.deepEqual(extracted.attachmentIds, ['att-1']);
  assert.deepEqual(extracted.taskImages, [{ taskId: 'task-99', path: 'plots/rev.png' }]);
  assert.match(extracted.text, /图表如下/);
  assert.doesNotMatch(extracted.text, /plots%2Frev\.png/);
  assert.match(extracted.text, /plots%2Fcode\.png/);
});
