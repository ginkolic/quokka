// A scripted ACP agent that keeps its session history across processes (in a file in its working
// directory) and, like real agents, replays that whole history as session updates on
// `session/load`. Each prompt answers with a plan, a completed fetch and edit, a usage update and
// "Reply N.". One replayed message chunk is sent just after the load response, before the client's
// model change is answered, so it reaches the client after the load but before the next prompt.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { agent, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';

const stream = ndJsonStream(
  Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
  Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
);
const SESSION = 'replay-session';
let cwd = process.cwd();
const historyFile = () => join(cwd, '.fake-acp-history.json');
const loadHistory = (): object[] =>
  existsSync(historyFile()) ? (JSON.parse(readFileSync(historyFile(), 'utf8')) as object[]) : [];

const configOptions = (model: string) => [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select' as const,
    currentValue: model,
    options: [
      { value: 'fake-a', name: 'A' },
      { value: 'fake-b', name: 'B' },
    ],
  },
];
let model = 'fake-a';
const modes = {
  currentModeId: 'default',
  availableModes: [
    { id: 'default', name: 'Default' },
    { id: 'auto', name: 'Auto' },
  ],
};

const supportResume = process.env['FAKE_AGENT_SUPPORT_RESUME'] === '1';

const app = agent({ name: 'fake-replay' })
  .onRequest('initialize', () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: true,
      ...(supportResume ? { sessionCapabilities: { resume: {} } } : {}),
    },
    authMethods: [],
  }))
  .onRequest('session/new', ({ params }) => {
    cwd = params.cwd;
    return { sessionId: SESSION, modes, configOptions: configOptions(model) };
  })
  .onRequest('session/resume', ({ params }) => {
    cwd = params.cwd;
    return { modes, configOptions: configOptions(model) };
  })
  .onRequest('session/load', async ({ params, client }) => {
    if (supportResume) {
      throw new Error('session/load should not be called when session/resume is advertised');
    }
    cwd = params.cwd;
    const history = loadHistory();
    for (const u of history)
      await client.notify('session/update', { sessionId: SESSION, update: u as never });
    const lastChunk = history.findLast(
      (u) => (u as { sessionUpdate?: string }).sessionUpdate === 'agent_message_chunk',
    );
    if (lastChunk)
      setImmediate(() => {
        void client.notify('session/update', { sessionId: SESSION, update: lastChunk as never });
      });
    return { modes, configOptions: configOptions(model) };
  })
  .onRequest('session/set_mode', () => ({}))
  .onRequest('session/set_config_option', ({ params }) => {
    model = String(params.value);
    return { configOptions: configOptions(model) };
  })
  .onRequest('session/prompt', async ({ params, client }) => {
    const history = loadHistory();
    const n =
      history.filter(
        (u) => (u as { sessionUpdate?: string }).sessionUpdate === 'user_message_chunk',
      ).length + 1;
    const prompt = params.prompt.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
    const updates: object[] = [
      {
        sessionUpdate: 'plan',
        entries: [{ content: `Step ${n}`, priority: 'medium', status: 'completed' }],
      },
      {
        sessionUpdate: 'tool_call',
        toolCallId: `fetch-${n}`,
        title: `https://example.com/page-${n}`,
        kind: 'fetch',
        status: 'completed',
        rawInput: { url: `https://example.com/page-${n}` },
      },
      {
        sessionUpdate: 'tool_call',
        toolCallId: `edit-${n}`,
        title: `notes-${n}.md`,
        kind: 'edit',
        status: 'completed',
        locations: [{ path: join(cwd, `notes-${n}.md`) }],
      },
      { sessionUpdate: 'usage_update', used: 15, size: 1000 },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Reply ${n}.` } },
    ];
    for (const u of updates)
      await client.notify('session/update', { sessionId: params.sessionId, update: u as never });
    writeFileSync(
      historyFile(),
      JSON.stringify([
        ...history,
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: prompt } },
        ...updates,
      ]),
    );
    return {
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    };
  });

await app.connectWith(stream, () => new Promise(() => {}));
