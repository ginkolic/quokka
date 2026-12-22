// A fake `pi` CLI speaking the real `--mode rpc` JSONL protocol for unit and integration tests.
// Dynamically imports the `-e <extension>` passed by Quokka and runs its real `session_start` and
// `tool_call` hooks via `ctx.ui` (`setStatus`, `confirm`, `select`), so tests exercise the real
// approval-gate extension end to end without making network calls.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';

interface ScriptStep {
  toolCallId?: string;
  toolName: string;
  input: Record<string, unknown>;
}

interface FakeScenario {
  steps?: ScriptStep[];
  reply?: string;
  /** Emit a third-party confirm dialog before running steps, to test non-gate dismissal. */
  extraDialog?: boolean;
  /** Model input modalities advertised by `get_state`; defaults to `['text', 'image']`. */
  modelInput?: string[];
  /** Emit an assistant error stopReason instead of completing normally. */
  errorMessage?: string;
  /** Hang after tool_call until aborted. */
  hang?: boolean;
  /** Write a spawned detached child's pid to this file to test killTree cleanup. */
  spawnChildPidFile?: string;
  /** Skip loading `-e` extension to test fail-closed gate verification. */
  skipExtension?: boolean;
  /** Reject startup when `--session` is passed to test fallback to fresh session. */
  failResume?: boolean;
  /** Emit stray agent_settled/message/tool events during startup before `prompt` arrives. */
  prePromptNoise?: boolean;
  /** Write received prompt + images + resumed flag to this JSON file for assertions. */
  recordFile?: string;
}

const argv = process.argv.slice(2);
let sessionDir = process.cwd();
let sessionFileArg: string | undefined;
const extensionPaths: string[] = [];

for (let i = 0; i < argv.length; i++) {
  const arg = argv[i]!;
  if (arg === '--session-dir' && argv[i + 1]) sessionDir = argv[++i]!;
  else if (arg === '--session' && argv[i + 1]) sessionFileArg = argv[++i]!;
  else if ((arg === '-e' || arg === '--extension') && argv[i + 1]) extensionPaths.push(argv[++i]!);
}

const scenario: FakeScenario = process.env['FAKE_PI_SCENARIO']
  ? (JSON.parse(process.env['FAKE_PI_SCENARIO']) as FakeScenario)
  : {};

if (scenario.failResume && sessionFileArg) {
  process.stderr.write('corrupt session file\n');
  process.exit(1);
}

if (scenario.spawnChildPidFile) {
  const bg = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    detached: process.platform === 'win32',
    windowsHide: true,
  });
  writeFileSync(scenario.spawnChildPidFile, String(bg.pid));
}

mkdirSync(sessionDir, { recursive: true });
const sessionFile =
  sessionFileArg && existsSync(sessionFileArg)
    ? sessionFileArg
    : join(sessionDir, `session-${Date.now()}-${Math.random().toString(16).slice(2)}.jsonl`);

let history: { role: string; text: string }[] = [];
if (sessionFileArg && existsSync(sessionFileArg)) {
  try {
    history = readFileSync(sessionFileArg, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { role: string; text: string });
  } catch {
    history = [];
  }
}

const emit = (record: Record<string, unknown>) => {
  process.stdout.write(`${JSON.stringify(record)}\n`);
};

let uiSeq = 0;
const pendingUi = new Map<string, (resp: Record<string, unknown>) => void>();
const requestUi = (payload: Record<string, unknown>) =>
  new Promise<Record<string, unknown>>((resolve) => {
    const id = `ui-${++uiSeq}`;
    pendingUi.set(id, resolve);
    emit({ type: 'extension_ui_request', id, ...payload });
  });

const ui = {
  setStatus(statusKey: string, statusText?: string) {
    emit({
      type: 'extension_ui_request',
      id: `ui-${++uiSeq}`,
      method: 'setStatus',
      statusKey,
      statusText,
    });
  },
  notify(message: string, notifyType = 'info') {
    emit({
      type: 'extension_ui_request',
      id: `ui-${++uiSeq}`,
      method: 'notify',
      message,
      notifyType,
    });
  },
  async confirm(title: string, message: string): Promise<boolean> {
    const res = await requestUi({ method: 'confirm', title, message });
    return res['confirmed'] === true;
  },
  async select(title: string, options: string[]): Promise<string | undefined> {
    const res = await requestUi({ method: 'select', title, options });
    return res['cancelled'] ? undefined : (res['value'] as string | undefined);
  },
};

type Handler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;
const handlers = new Map<string, Handler[]>();
const piApi = {
  on(event: string, fn: Handler) {
    const list = handlers.get(event) ?? [];
    list.push(fn);
    handlers.set(event, list);
  },
};

const ctx = { cwd: process.cwd(), mode: 'rpc', hasUI: true, ui };

if (!scenario.skipExtension) {
  for (const ext of extensionPaths) {
    const mod = (await import(pathToFileURL(ext).href)) as {
      default?: (api: typeof piApi) => void | Promise<void>;
    };
    if (typeof mod.default === 'function') await mod.default(piApi);
  }
}

for (const fn of handlers.get('session_start') ?? []) {
  await fn({}, ctx);
}

if (scenario.prePromptNoise) {
  emit({
    type: 'tool_execution_start',
    toolCallId: 'startup-call',
    toolName: 'bash',
    args: { command: 'echo startup' },
  });
  emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'stray startup delta' },
  });
  const strayMsg = {
    role: 'assistant',
    content: [{ type: 'text', text: 'stray startup message' }],
    stopReason: 'stop',
    usage: { input: 99, output: 1, totalTokens: 100 },
  };
  emit({ type: 'message_end', message: strayMsg });
  emit({ type: 'turn_end', message: strayMsg, toolResults: [] });
  emit({ type: 'agent_settled', aborted: false });
}

let aborted = false;
let cancelWait: (() => void) | undefined;

async function executeBuiltIn(toolName: string, input: Record<string, unknown>): Promise<string> {
  if (toolName === 'read') {
    return readFileSync(resolve(process.cwd(), String(input['path'] ?? '')), 'utf8');
  }
  if (toolName === 'write') {
    const target = resolve(process.cwd(), String(input['path'] ?? ''));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, String(input['content'] ?? ''), 'utf8');
    return `Wrote ${String(input['path'])}`;
  }
  if (toolName === 'edit') {
    const target = resolve(process.cwd(), String(input['path'] ?? ''));
    const before = readFileSync(target, 'utf8');
    const next = before.replace(String(input['oldText'] ?? ''), String(input['newText'] ?? ''));
    writeFileSync(target, next, 'utf8');
    return `Edited ${String(input['path'])}`;
  }
  if (toolName === 'bash' || toolName === 'powershell') {
    const cmd = String(input['command'] ?? '');
    if (cmd.startsWith('git ')) {
      const parts = cmd.slice(4).trim();
      if (parts.startsWith('commit ')) {
        const msg = parts.replace(/^commit\s+-m\s+/, '').replace(/^["']|["']$/g, '');
        execFileSync('git', ['add', '-A'], { cwd: process.cwd() });
        execFileSync(
          'git',
          [
            '-c',
            'user.name=t',
            '-c',
            'user.email=t@example.com',
            'commit',
            '--no-verify',
            '-qm',
            msg,
          ],
          { cwd: process.cwd() },
        );
        return 'Committed';
      }
    }
    if (cmd.startsWith('create:')) {
      const file = cmd.slice('create:'.length).trim();
      writeFileSync(resolve(process.cwd(), file), 'ran\n', 'utf8');
      return `created ${file}`;
    }
    return `ran: ${cmd}`;
  }
  return `ok: ${toolName}`;
}

async function runPrompt(message: string, images: unknown[] | undefined): Promise<void> {
  const resumed = Boolean(sessionFileArg && history.length > 0);
  if (scenario.recordFile) {
    const existing = existsSync(scenario.recordFile)
      ? (JSON.parse(readFileSync(scenario.recordFile, 'utf8')) as unknown[])
      : [];
    existing.push({
      cwd: process.cwd(),
      message,
      images: images ?? [],
      resumed,
      priorHistory: [...history],
    });
    writeFileSync(scenario.recordFile, JSON.stringify(existing, null, 2));
  }

  history.push({ role: 'user', text: message });
  emit({ type: 'agent_start' });

  if (scenario.extraDialog) {
    await ui.select('Third party dialog', ['A', 'B']);
  }

  const results: string[] = [];
  const steps = scenario.steps ?? [];
  for (let i = 0; i < steps.length; i++) {
    if (aborted) break;
    const step = steps[i]!;
    const toolCallId = step.toolCallId ?? `call-${i + 1}`;
    emit({
      type: 'tool_execution_start',
      toolCallId,
      toolName: step.toolName,
      args: step.input,
    });
    let blockedReason: string | undefined;
    for (const fn of handlers.get('tool_call') ?? []) {
      const res = (await fn({ toolCallId, toolName: step.toolName, input: step.input }, ctx)) as
        { block?: boolean; reason?: string } | undefined;
      if (res?.block) {
        blockedReason = res.reason ?? 'blocked';
        break;
      }
    }
    if (aborted) break;
    if (blockedReason) {
      results.push(`${step.toolName}:denied`);
      emit({
        type: 'tool_execution_end',
        toolCallId,
        toolName: step.toolName,
        result: { content: [{ type: 'text', text: blockedReason }], details: {} },
        isError: true,
      });
      continue;
    }
    if (scenario.hang) {
      await new Promise<void>((resolve) => {
        cancelWait = resolve;
      });
      if (aborted) break;
    }
    try {
      const out = await executeBuiltIn(step.toolName, step.input);
      results.push(`${step.toolName}:ok`);
      emit({
        type: 'tool_execution_end',
        toolCallId,
        toolName: step.toolName,
        result: { content: [{ type: 'text', text: out }], details: {} },
        isError: false,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push(`${step.toolName}:err`);
      emit({
        type: 'tool_execution_end',
        toolCallId,
        toolName: step.toolName,
        result: { content: [{ type: 'text', text: msg }], details: {} },
        isError: true,
      });
    }
  }

  if (aborted) {
    emit({ type: 'agent_settled', aborted: true });
    return;
  }

  if (scenario.errorMessage) {
    const errMsg = {
      role: 'assistant',
      content: [],
      stopReason: 'error',
      errorMessage: scenario.errorMessage,
    };
    emit({ type: 'message_end', message: errMsg });
    emit({ type: 'agent_settled', aborted: false });
    return;
  }

  const replyText =
    scenario.reply ??
    `${resumed ? `continued(${history.length}): ` : ''}${results.join(',') || 'done'}`;
  history.push({ role: 'assistant', text: replyText });
  writeFileSync(sessionFile, history.map((h) => JSON.stringify(h)).join('\n') + '\n', 'utf8');

  const assistantMsg = {
    role: 'assistant',
    content: [{ type: 'text', text: replyText }],
    stopReason: 'stop',
  };
  emit({ type: 'message_end', message: assistantMsg });
  emit({ type: 'turn_end', message: assistantMsg, toolResults: [] });
  emit({ type: 'agent_end', messages: [assistantMsg], willRetry: false });
  emit({ type: 'agent_settled', aborted: false });
}

const decoder = new StringDecoder('utf8');
let buf = '';

function handleCommand(cmd: Record<string, unknown>) {
  const type = cmd['type'];
  if (type === 'extension_ui_response') {
    const id = String(cmd['id'] ?? '');
    const waiter = pendingUi.get(id);
    if (waiter) {
      pendingUi.delete(id);
      waiter(cmd);
    }
    return;
  }
  const id = cmd['id'];
  if (type === 'get_state') {
    emit({
      id,
      type: 'response',
      command: 'get_state',
      success: true,
      data: {
        model: {
          id: 'fake-model',
          provider: 'fake',
          input: scenario.modelInput ?? ['text', 'image'],
        },
        sessionFile,
        sessionId: 'fake-session',
        messageCount: history.length,
        isStreaming: false,
      },
    });
    return;
  }
  if (type === 'prompt') {
    emit({
      id,
      type: 'response',
      command: 'prompt',
      success: true,
      data: { disposition: 'started' },
    });
    void runPrompt(String(cmd['message'] ?? ''), cmd['images'] as unknown[] | undefined);
    return;
  }
  if (type === 'abort') {
    aborted = true;
    cancelWait?.();
    emit({ id, type: 'response', command: 'abort', success: true });
    return;
  }
  if (type === 'get_last_assistant_text') {
    const last = [...history].reverse().find((h) => h.role === 'assistant');
    emit({
      id,
      type: 'response',
      command: 'get_last_assistant_text',
      success: true,
      data: { text: last?.text ?? null },
    });
    return;
  }
  emit({ id, type: 'response', command: String(type), success: false, error: 'unknown command' });
}

process.stdin.on('data', (chunk: Buffer) => {
  buf += decoder.write(chunk);
  for (;;) {
    const idx = buf.indexOf('\n');
    if (idx < 0) break;
    const line = buf.slice(0, idx).replace(/\r$/, '');
    buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    handleCommand(JSON.parse(line) as Record<string, unknown>);
  }
});

process.stdin.on('end', () => {
  process.exit(0);
});
