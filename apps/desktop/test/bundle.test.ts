// Regression tests for the esbuild code-split daemon bundle: verifies dynamic provider chunks
// (@earendil-works/pi-ai/providers/*) and lazy OAuth flow chunks load cleanly from dist/daemon/.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const daemonBundleDir = join(root, 'dist', 'daemon');
const daemonBundle = join(daemonBundleDir, 'daemon.mjs');

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
  });
}

test('bundled daemon loads dynamic provider models and accepts chat messages', async (t) => {
  if (!existsSync(daemonBundle)) {
    t.skip('dist/daemon/daemon.mjs not built yet');
    return;
  }

  const stateDir = mkdtempSync(join(tmpdir(), 'quokka-bundle-test-'));
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let stderr = '';

  const child = spawn(process.execPath, [daemonBundle], {
    env: {
      ...process.env,
      QUOKKA_STATE_DIR: stateDir,
      QUOKKA_PORT: String(port),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });

  try {
    let healthy = false;
    // Cold Windows CI runners can take >10s to scan and boot a freshly bundled daemon.mjs;
    // polling exits immediately once /api/health responds.
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      try {
        const res = await fetch(`${baseUrl}/api/health`);
        if (res.ok) {
          healthy = true;
          break;
        }
      } catch {
        // Still starting up.
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(healthy, `bundled daemon failed to become healthy:\n${stderr}`);

    const token = readFileSync(join(stateDir, 'secrets', 'api-token'), 'utf8').trim();
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    const modelsRes = await fetch(`${baseUrl}/api/settings/models?provider=deepseek`, { headers });
    assert.equal(modelsRes.status, 200, `models endpoint failed:\n${stderr}`);
    const models = (await modelsRes.json()) as { id: string }[];
    assert.ok(Array.isArray(models) && models.length > 0);

    const setRes = await fetch(`${baseUrl}/api/settings/assistant`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        provider: 'deepseek',
        model: models[0]!.id,
        key: 'sk-test-bundle-check',
      }),
    });
    assert.equal(setRes.status, 200, `set assistant failed:\n${stderr}`);

    const sendRes = await fetch(`${baseUrl}/api/assistant/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: 'ping' }),
    });
    assert.equal(sendRes.status, 200, `send message failed:\n${stderr}`);
    const sent = (await sendRes.json()) as { role: string; text: string };
    assert.equal(sent.role, 'user');
    assert.equal(sent.text, 'ping');

    await fetch(`${baseUrl}/api/assistant/stop`, { method: 'POST', headers });

    type AssistantSignInState = {
      provider: string;
      step: string;
      url?: string;
      detail?: string;
      question?: { kind: string; options?: { id: string }[] };
    };
    const pollSignIn = async (
      predicate: (signIn: AssistantSignInState | undefined) => boolean,
    ): Promise<AssistantSignInState | undefined> => {
      for (let i = 0; i < 60; i++) {
        const res = await fetch(`${baseUrl}/api/settings`, { headers });
        assert.equal(res.status, 200);
        const settings = (await res.json()) as {
          assistant: { signIn?: AssistantSignInState };
        };
        if (predicate(settings.assistant.signIn)) return settings.assistant.signIn;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`timed out polling subscription sign-in state:\n${stderr}`);
    };

    // Anthropic subscription sign-in: must reach interactive method selection and auth URL without
    // hitting missing-module errors on bundled OAuth chunks.
    const anthStart = await fetch(`${baseUrl}/api/settings/assistant/signin`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ provider: 'anthropic' }),
    });
    assert.equal(anthStart.status, 200, `anthropic signin start failed:\n${stderr}`);
    const anthPrompt = await pollSignIn(
      (s) => s?.provider === 'anthropic' && (s.question !== undefined || s.step === 'failed'),
    );
    assert.notEqual(
      anthPrompt?.step,
      'failed',
      `anthropic OAuth flow failed to load: ${anthPrompt?.detail ?? ''}`,
    );
    assert.equal(anthPrompt?.question?.kind, 'select');
    const anthAnswer = await fetch(`${baseUrl}/api/settings/assistant/signin`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ answer: 'copy_code' }),
    });
    assert.equal(anthAnswer.status, 200);
    const anthLink = await pollSignIn(
      (s) => s?.provider === 'anthropic' && (s.step === 'link' || s.step === 'failed'),
    );
    assert.equal(anthLink?.step, 'link', `anthropic OAuth link failed: ${anthLink?.detail ?? ''}`);
    assert.match(anthLink?.url ?? '', /^https:\/\/claude\.ai\/oauth\/authorize\?/);
    await fetch(`${baseUrl}/api/settings/assistant/signin`, { method: 'DELETE', headers });

    // OpenAI ChatGPT subscription sign-in: must load openai-chatgpt OAuth chunk and produce an
    // authorization URL (or a clean Port 1455 EADDRINUSE if another local login holds the port).
    const oaiStart = await fetch(`${baseUrl}/api/settings/assistant/signin`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ provider: 'openai' }),
    });
    assert.equal(oaiStart.status, 200, `openai signin start failed:\n${stderr}`);
    const oaiState = await pollSignIn((s) => s?.provider === 'openai' && s.step !== 'starting');
    if (oaiState?.step === 'failed') {
      assert.doesNotMatch(oaiState.detail ?? '', /Cannot find module|ERR_MODULE_NOT_FOUND/);
      assert.match(oaiState.detail ?? '', /Port 1455 is in use/);
    } else {
      assert.equal(oaiState?.step, 'link');
      assert.match(oaiState?.url ?? '', /^https:\/\/auth\.openai\.com\//);
    }
    await fetch(`${baseUrl}/api/settings/assistant/signin`, { method: 'DELETE', headers });
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 3000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('bundled daemon registers and emits every pi-ai OAuth flow chunk', async (t) => {
  if (!existsSync(daemonBundle)) {
    t.skip('dist/daemon/daemon.mjs not built yet');
    return;
  }

  const bundleSource = readFileSync(daemonBundle, 'utf8');
  const expectedFlows: Record<string, string> = {
    anthropic: 'anthropicOAuth',
    openaiChatGPT: 'openaiChatGPTOAuth',
    githubCopilot: 'githubCopilotOAuth',
    kimiCoding: 'kimiCodingOAuth',
    xai: 'xaiOAuth',
    openrouter: 'openRouterOAuth',
  };

  for (const [key, exportName] of Object.entries(expectedFlows)) {
    const match = bundleSource.match(
      new RegExp(
        `${key}:\\s*async\\s*\\(\\)\\s*=>\\s*\\(await import\\("(\\.\\/[^"]+\\.mjs)"\\)\\)\\.${exportName}`,
      ),
    );
    assert.ok(match?.[1], `daemon.mjs must register static lazy chunk for OAuth flow "${key}"`);
    const chunkPath = join(daemonBundleDir, match[1]);
    assert.equal(existsSync(chunkPath), true, `missing bundled OAuth chunk: ${match[1]}`);
    const mod = (await import(pathToFileURL(chunkPath).href)) as Record<string, unknown>;
    assert.equal(
      typeof (mod[exportName] as { login?: unknown } | undefined)?.login,
      'function',
      `bundled OAuth chunk ${match[1]} must export ${exportName}.login`,
    );
  }
});
