// A stand-in for `claude -p --input-format stream-json --output-format stream-json`. It plays the
// scenario in FAKE_CLAUDE_SCENARIO; the message shapes are copied from Claude Code 2.1.345.
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

type Json = Record<string, unknown>;

interface ScenarioCall {
  id: string;
  name: string;
  input: Json;
  /** Ask for permission first. */
  ask?: boolean;
  output?: string;
  failed?: boolean;
}

interface Scenario {
  recordFile?: string;
  models?: Json[];
  thinking?: string;
  calls?: ScenarioCall[];
  reply?: string;
  /** Overrides on the final `result` message. */
  result?: Json;
  /** The `error` on the assistant message, such as `authentication_failed`. */
  error?: string;
  /** Emit a subagent assistant message with an error before main finishes. */
  subagentError?: string;
  /** Emit stray `result` messages carrying `parent_tool_use_id` or a foreign `session_id` mid-turn. */
  straySubagentResults?: boolean;
  /** Report another permission mode than the one asked for. */
  mode?: string;
  /** The session to resume is gone. */
  resumeMissing?: boolean;
  /** Override session_id emitted in system/init (to simulate silent fresh-session drift on --resume). */
  initSessionId?: string;
  /** Stall before emitting system/init (to test startupTimeoutMs). */
  hangStartup?: boolean;
  /** Write an interactive workspace trust prompt on stderr and stall before init. */
  trustGate?: boolean;
  /** Exit without a result. */
  crash?: boolean;
  /** Work until interrupted. */
  busy?: boolean;
}

const scenario = JSON.parse(process.env['FAKE_CLAUDE_SCENARIO'] ?? '{}') as Scenario;
const args = process.argv.slice(2);
const option = (name: string) => args[args.indexOf(name) + 1];
const sessionId =
  scenario.initSessionId ?? (args.includes('--resume') ? option('--resume') : 'session-1');
const received: Json[] = [];
const waiting = new Map<string, (response: Json) => void>();
const send = (message: Json) => process.stdout.write(`${JSON.stringify(message)}\n`);

function save() {
  if (scenario.recordFile)
    writeFileSync(
      scenario.recordFile,
      JSON.stringify({
        args,
        received,
        token: process.env['QUOKKA_MCP_TOKEN'],
        nested: process.env['CLAUDECODE'],
      }),
    );
}

function result(extra: Json) {
  send({
    type: 'result',
    subtype: 'success',
    is_error: false,
    stop_reason: 'end_turn',
    session_id: sessionId,
    usage: { input_tokens: 7, output_tokens: 3 },
    ...extra,
  });
}

async function play() {
  if (scenario.trustGate) {
    process.stderr.write('Do you trust the files in this folder? Press Enter to continue.\n');
    return;
  }
  if (scenario.hangStartup) {
    return;
  }
  if (scenario.resumeMissing) {
    const errors = [`No conversation found with session ID: ${sessionId}`];
    result({ subtype: 'error_during_execution', is_error: true, errors });
    return;
  }
  send({
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    model: option('--model') ?? 'claude-test',
    permissionMode: scenario.mode ?? option('--permission-mode'),
  });
  if (scenario.crash) {
    process.stderr.write('boom\n');
    process.exit(3);
  }
  const assistant = (id: string, block: Json, extra: Json = {}) =>
    send({ type: 'assistant', message: { id, content: [block] }, ...extra });
  if (scenario.thinking) assistant('m0', { type: 'thinking', thinking: scenario.thinking });
  for (const call of scenario.calls ?? []) {
    assistant('m1', { type: 'tool_use', id: call.id, name: call.name, input: call.input });
    let allowed = true;
    if (call.ask) {
      const answer = await new Promise<Json>((resolve) => {
        waiting.set(`ask-${call.id}`, resolve);
        send({
          type: 'control_request',
          request_id: `ask-${call.id}`,
          request: {
            subtype: 'can_use_tool',
            tool_name: call.name,
            input: call.input,
            tool_use_id: call.id,
            permission_suggestions: [{ type: 'setMode', mode: 'bypassPermissions' }],
          },
        });
      });
      allowed = answer['behavior'] === 'allow';
    }
    const content = allowed ? (call.output ?? 'ok') : 'denied';
    send({
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: call.id,
            content,
            is_error: !allowed || call.failed === true,
          },
        ],
      },
    });
  }
  if (scenario.busy) return;
  const reply = scenario.reply ?? 'Done.';
  send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm2' } } });
  send({
    type: 'stream_event',
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } },
  });
  // A subagent's words, which are not the reply.
  assistant(
    'm3',
    { type: 'text', text: 'subagent note' },
    {
      parent_tool_use_id: 'x',
      ...(scenario.subagentError ? { error: scenario.subagentError } : {}),
    },
  );
  if (scenario.straySubagentResults) {
    result({ result: 'subagent early result', parent_tool_use_id: 'x' });
    result({ result: 'foreign session result', session_id: 'session-other' });
  }
  assistant(
    'm2',
    { type: 'text', text: reply },
    scenario.error === undefined ? {} : { error: scenario.error },
  );
  result({ result: reply, ...scenario.result });
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line) as Json;
  received.push(message);
  save();
  if (message['type'] === 'user') void play();
  if (message['type'] === 'control_response') {
    const response = message['response'] as Json;
    waiting.get(String(response['request_id']))?.(response['response'] as Json);
  }
  if (message['type'] === 'control_request') {
    const request = message['request'] as Json;
    const response = {
      subtype: 'success',
      request_id: message['request_id'],
      response: request['subtype'] === 'initialize' ? { models: scenario.models ?? [] } : {},
    };
    send({ type: 'control_response', response });
    if (request['subtype'] === 'interrupt')
      result({ subtype: 'error_during_execution', is_error: true, stop_reason: 'tool_use' });
  }
});
