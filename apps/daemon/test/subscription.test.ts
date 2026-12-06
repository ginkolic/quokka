import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fauxProvider, type OAuthCredential, type Provider } from '@earendil-works/pi-ai';
import type { AuditPage, ModelChoice, Settings } from '@quokka/protocol';
import {
  PROVIDERS,
  SUBSCRIPTIONS,
  SignInStore,
  configureAssistant,
  describeAssistant,
  forgetModel,
  loadRuntime,
  readyLabel,
  savedModels,
  signInPath,
  signedInProviders,
} from '../src/assistant/config.ts';
import { startDaemon } from '../src/daemon.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { tempDir } from './helpers.ts';

const SIGNED_IN: OAuthCredential = {
  type: 'oauth',
  refresh: 'refresh-secret',
  access: 'access-secret',
  expires: Date.now() + 3_600_000,
};

function setup(t: TestContext) {
  const state = tempDir(t);
  const ledger = Ledger.open(join(state, 'ledger.sqlite'));
  t.after(() => ledger.close());
  return { ledger, secrets: join(state, 'secrets') };
}

test('the provider tables match what pi offers', async () => {
  for (const [id, factory] of Object.entries(PROVIDERS)) {
    const provider = await factory();
    assert.equal(provider.id, id);
    assert.ok(provider.auth.apiKey, `${id} takes an API key`);
  }
  for (const [id, factory] of Object.entries(SUBSCRIPTIONS)) {
    const provider = await factory();
    assert.equal(provider.id, id);
    assert.equal(provider.auth.oauth?.isSubscription, true, `${id} signs in to a subscription`);
  }
});

test('sign-ins are owner-only files, written one at a time, and only sign-ins', async (t) => {
  const { secrets } = setup(t);
  const store = new SignInStore(secrets);
  assert.equal(await store.read('anthropic'), undefined);
  await store.modify('anthropic', async () => SIGNED_IN);
  assert.deepEqual(await store.read('anthropic'), SIGNED_IN);
  if (process.platform !== 'win32')
    assert.equal(statSync(signInPath(secrets, 'anthropic')).mode & 0o777, 0o600);
  assert.deepEqual(await store.list(), [{ providerId: 'anthropic', type: 'oauth' }]);
  // Two refreshes at once: the second sees what the first wrote.
  const seen: string[] = [];
  await Promise.all(
    ['a', 'b'].map((tag) =>
      store.modify('anthropic', async (current) => {
        seen.push((current as OAuthCredential).access);
        return { ...SIGNED_IN, access: tag };
      }),
    ),
  );
  assert.deepEqual(seen, ['access-secret', 'a']);
  await assert.rejects(store.modify('anthropic', async () => ({ type: 'api_key', key: 'k' })));
  await assert.rejects(store.modify('openrouter', async () => SIGNED_IN));
  await store.delete('anthropic');
  assert.equal(existsSync(signInPath(secrets, 'anthropic')), false);
});

test('a model on a subscription runs on its sign-in, saved apart from the same model on a key', async (t) => {
  const { ledger, secrets } = setup(t);
  const model = 'claude-sonnet-4-5';
  const choices = (await import('../src/assistant/config.ts')).modelChoices;
  const id = (await choices('anthropic', 'subscription')).find((c) => c.id.includes('sonnet'))?.id;
  const target = { provider: 'anthropic', model: id ?? model };
  // Not signed in yet.
  await assert.rejects(
    configureAssistant(ledger, secrets, { ...target, auth: 'subscription' }),
    /还没登录 anthropic 订阅/,
  );
  // A key never goes with a subscription.
  await assert.rejects(
    configureAssistant(ledger, secrets, { ...target, auth: 'subscription', key: 'k' }),
  );
  await new SignInStore(secrets).modify('anthropic', async () => SIGNED_IN);
  assert.deepEqual(signedInProviders(secrets), ['anthropic']);
  await configureAssistant(ledger, secrets, { ...target, auth: 'subscription' });
  assert.equal(readyLabel(ledger, secrets), `anthropic 订阅/${target.model}`);
  assert.match(describeAssistant(ledger, secrets), /订阅已登录/);
  const runtime = await loadRuntime(ledger, secrets);
  assert.equal(runtime!.apiKey, undefined);
  // pi takes the request's auth from the sign-in, not from the environment.
  const auth = await runtime!.models.getAuth(runtime!.model);
  assert.ok(auth?.auth.apiKey ?? auth?.auth.headers);
  assert.ok(JSON.stringify(auth).includes('access-secret'));
  // The same model on a key is a second saved model.
  await configureAssistant(ledger, secrets, { ...target, key: 'sk-ant-1' });
  assert.deepEqual(
    savedModels(ledger).map((entry) => entry.auth ?? 'key'),
    ['subscription', 'key'],
  );
  assert.equal((await loadRuntime(ledger, secrets))!.apiKey, 'sk-ant-1');
  // Deleting the last model on the subscription signs out; the key stays.
  assert.deepEqual(forgetModel(ledger, secrets, { ...target, auth: 'subscription' }), {
    found: true,
    credentialRemoved: true,
  });
  assert.deepEqual(signedInProviders(secrets), []);
  assert.equal((await loadRuntime(ledger, secrets))!.apiKey, 'sk-ant-1');
});

async function daemon(t: TestContext) {
  const state = join(tempDir(t), 'state');
  const running = await startDaemon({ stateDir: state, createBrief: false });
  t.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const call = (path: string, method = 'GET', body?: unknown) =>
    fetch(running.url + '/api' + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { running, call };
}

/** A subscription whose sign-in shows a device code, then asks for a pasted code. */
function fakeSubscription(): Provider {
  const faux = fauxProvider({ provider: 'fake-sub' });
  return {
    ...faux.provider,
    auth: {
      oauth: {
        name: 'Fake subscription',
        isSubscription: true,
        login: async (interaction) => {
          interaction.notify({
            type: 'device_code',
            userCode: 'ABCD-1234',
            verificationUri: 'https://example.test/device',
          });
          const code = await interaction.prompt({ type: 'manual_code', message: 'Paste the code' });
          if (code !== 'right') throw new Error('wrong code');
          return { ...SIGNED_IN };
        },
        refresh: async (credential) => credential,
        toAuth: async (credential) => ({ apiKey: credential.access }),
      },
    },
  };
}

test('signing in from Settings shows the code, takes the pasted answer and keeps the sign-in', async (t) => {
  SUBSCRIPTIONS['fake-sub'] = async () => fakeSubscription();
  t.after(() => delete SUBSCRIPTIONS['fake-sub']);
  const { running, call } = await daemon(t);
  const view = async () => ((await (await call('/settings')).json()) as Settings).assistant;
  const waitFor = async (check: (a: Settings['assistant']) => boolean) => {
    for (let i = 0; i < 100; i++) {
      const assistant = await view();
      if (check(assistant)) return assistant;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('timed out');
  };
  assert.ok((await view()).subscriptions.includes('fake-sub'));
  assert.equal(
    (await call('/settings/assistant/signin', 'POST', { provider: 'nope' })).status,
    400,
  );
  // Nothing asked yet.
  assert.equal((await call('/settings/assistant/signin', 'PUT', { answer: 'x' })).status, 400);
  assert.equal(
    (await call('/settings/assistant/signin', 'POST', { provider: 'fake-sub' })).status,
    200,
  );
  let assistant = await waitFor((a) => a.signIn?.question !== undefined);
  assert.equal(assistant.signIn?.step, 'code');
  assert.equal(assistant.signIn?.code, 'ABCD-1234');
  assert.equal(assistant.signIn?.url, 'https://example.test/device');
  assert.equal(assistant.signIn?.question?.kind, 'code');
  // A wrong code fails the sign-in and keeps nothing.
  await call('/settings/assistant/signin', 'PUT', { answer: 'wrong' });
  assistant = await waitFor((a) => a.signIn?.step === 'failed');
  assert.equal(assistant.signIn?.reason, '没能登录。可以再试一次，或改用 API key。');
  assert.deepEqual(assistant.signedIn, []);
  // Again, with the right code.
  await call('/settings/assistant/signin', 'POST', { provider: 'fake-sub' });
  await waitFor((a) => a.signIn?.question !== undefined);
  await call('/settings/assistant/signin', 'PUT', { answer: 'right' });
  assistant = await waitFor((a) => a.signIn === undefined);
  assert.deepEqual(assistant.signedIn, ['fake-sub']);
  const kept = JSON.parse(readFileSync(signInPath(running.paths.secrets, 'fake-sub'), 'utf8'));
  assert.equal(kept.refresh, 'refresh-secret');
  // The sign-in is the user's own press, recorded without what it holds.
  const audit = JSON.stringify((await (await call('/audit')).json()) as AuditPage);
  assert.ok(audit.includes('助手登录 fake-sub 订阅'));
  assert.ok(!audit.includes('refresh-secret') && !audit.includes('access-secret'));
  assert.ok(!JSON.stringify(await view()).includes('secret'));
  // Cancelling clears a sign-in under way.
  await call('/settings/assistant/signin', 'POST', { provider: 'fake-sub' });
  await waitFor((a) => a.signIn?.question !== undefined);
  assert.equal((await call('/settings/assistant/signin', 'DELETE')).status, 200);
  assert.equal((await view()).signIn, undefined);
});

test('model choices are listed per subscription', async (t) => {
  const { call } = await daemon(t);
  const copilot = await call('/settings/models?provider=github-copilot&auth=subscription');
  assert.equal(copilot.status, 200);
  assert.ok(((await copilot.json()) as ModelChoice[]).length > 0);
  // Copilot has no API key to set up.
  assert.equal((await call('/settings/models?provider=github-copilot')).status, 400);
  assert.equal((await call('/settings/models?provider=anthropic&auth=card')).status, 400);
});

test('sign-in failure logs actionable hint for missing modules and redacts tokens', async (t) => {
  const err = Object.assign(
    new Error("Cannot find module 'openai-chatgpt.ts' with Bearer secret-token-123"),
    { code: 'ERR_MODULE_NOT_FOUND' },
  );
  SUBSCRIPTIONS['broken-sub'] = async () => {
    throw err;
  };
  t.after(() => delete SUBSCRIPTIONS['broken-sub']);
  const logged: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => logged.push(args.map(String).join(' '));
  t.after(() => {
    console.error = origError;
  });

  const { call } = await daemon(t);
  assert.equal(
    (await call('/settings/assistant/signin', 'POST', { provider: 'broken-sub' })).status,
    200,
  );
  let signIn: Settings['assistant']['signIn'];
  for (let i = 0; i < 100; i++) {
    signIn = ((await (await call('/settings')).json()) as Settings).assistant.signIn;
    if (signIn?.step === 'failed') break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(signIn?.step, 'failed');
  assert.equal(signIn?.detail?.includes('secret-token-123'), false);
  assert.equal(signIn?.detail?.includes('[REDACTED]'), true);
  assert.ok(
    logged.some(
      (line) =>
        line.includes('[signin:broken-sub]') &&
        line.includes('OAuth flow module missing from daemon bundle/installation') &&
        !line.includes('secret-token-123'),
    ),
  );
});
