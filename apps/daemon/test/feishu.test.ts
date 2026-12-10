import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  type FauxResponseStep,
} from '@earendil-works/pi-ai';
import {
  approvalCard,
  CARD_MAX_BYTES,
  confirmable,
  formatOutboundText,
  OUTBOUND_TEXT_MAX,
  settledCard,
  type CardReply,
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
  card?: object;
  id: string;
}

/** A fake Feishu: records what the bot sends and lets the test speak as people there. */
function fakeFeishu(downloads: Record<string, { bytes: Uint8Array; mimeType?: string }> = {}) {
  const sent: Sent[] = [];
  const updated: { id: string; card: object }[] = [];
  const configs: FeishuConfig[] = [];
  let handlers: FeishuHandlers | undefined;
  let closed = 0;
  let n = 0;
  return {
    sent,
    updated,
    configs,
    closed: () => closed,
    connect: (config: FeishuConfig, h: FeishuHandlers, events: { ready(): void }) => {
      configs.push(config);
      handlers = h;
      events.ready();
      return {
        close: () => void closed++,
        sendText: async (to: string, text: string) => {
          const id = `m${++n}`;
          sent.push({ to, text, id });
          return id;
        },
        sendCard: async (to: string, card: object) => {
          const id = `m${++n}`;
          sent.push({ to, card, id });
          return id;
        },
        updateCard: async (id: string, card: object) => void updated.push({ id, card }),
        downloadImage: async (_messageId: string, imageKey: string) => {
          const found = downloads[imageKey];
          if (!found) throw new Error(`missing image ${imageKey}`);
          return found;
        },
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
  downloads: Record<string, { bytes: Uint8Array; mimeType?: string }> = {},
) {
  const feishu = fakeFeishu(downloads);
  const faux = fauxProvider({ provider: 'faux' });
  const models = createModels();
  models.setProvider(faux.provider);
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(tempDir(t), 'state'),
    gate: { fullAccess: () => ({ available: true }) },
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
  return { running, feishu, call, plugin, until, script };
}

/** Turn Feishu on, fill it in and bind `ou_me`. */
async function bound(
  t: TestContext,
  downloads: Record<string, { bytes: Uint8Array; mimeType?: string }> = {},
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
  running.ledger.chat.append({
    role: 'notice',
    body: { text: '该交周报了', timestamp: Date.now() },
    text: '该交周报了',
    routineId: 'r1',
    routineTitle: '周报',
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
  const brief = running.ledger.chat.append({
    role: 'notice',
    body: { text: '早报：今天有 2 个失败的 CI 需要处理。', timestamp: Date.now() },
    text: '早报：今天有 2 个失败的 CI 需要处理。',
    routineId: 'r-brief',
    routineTitle: '早报',
    routineKind: 'brief',
  });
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
  assert.equal(userReply?.about?.kind, 'message');
  assert.equal(userReply?.about?.id, String(brief.id));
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
  ) as { header: { title: { content: string } }; elements: { fields?: { is_short: boolean }[] }[] };
  assert.equal(normalCard.header.title.content.includes('\n'), false);
  assert.equal(normalCard.elements[0]?.fields?.[0]?.is_short, false);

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
