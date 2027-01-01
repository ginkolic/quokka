// The daemon's command line: start, stop, web, assistant, devices, backup and restore.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { t } from '@quokka/strings';
import {
  defaultStateDir,
  readApiToken,
  readStopToken,
  statePaths,
  STATE_LAYOUT,
} from './platform/state.ts';
import { UserError } from './shared/errors.ts';
import type { Device, DevicesSetup } from '@quokka/protocol';

/**
 * The model's API key, never from the command line where shell history and process lists keep it:
 * typed without echo on a terminal, or piped in. Empty keeps the key already set.
 */
async function readKey(optional = false): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of input) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8').trim();
  }
  process.stdout.write(t(optional ? 'assistant.cli.keyPromptOptional' : 'assistant.cli.keyPrompt'));
  input.setRawMode(true);
  input.resume();
  let key = '';
  try {
    for await (const chunk of input) {
      for (const char of String(chunk)) {
        if (char === '\r' || char === '\n') return key.trim();
        if (char === '\u0003') throw new UserError(t('assistant.cli.cancelled'));
        if (char === '\u007f' || char === '\b') key = key.slice(0, -1);
        else key += char;
      }
    }
    return key.trim();
  } finally {
    input.setRawMode(false);
    input.pause();
    process.stdout.write('\n');
  }
}

type Command = 'start' | 'stop' | 'web' | 'assistant' | 'devices' | 'trace' | 'backup' | 'restore';
const COMMANDS: readonly Command[] = [
  'start',
  'stop',
  'web',
  'assistant',
  'devices',
  'trace',
  'backup',
  'restore',
];

type TraceAction = 'list' | 'show' | 'cache' | 'export';

/** Where the API listens unless --port says otherwise. */
const DEFAULT_PORT = 4747;

function usage(): UserError {
  return new UserError(t('cli.usage'));
}

export function parseCliArgs(args: string[]) {
  const [command, ...rest] = args;
  if (!COMMANDS.includes(command as Command)) throw usage();
  try {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      strict: true,
      options: {
        state: { type: 'string' },
        output: { type: 'string', short: 'o' },
        'with-workspaces': { type: 'boolean' },
        port: { type: 'string' },
        provider: { type: 'string' },
        model: { type: 'string' },
        thinking: { type: 'string' },
        'base-url': { type: 'string' },
        name: { type: 'string' },
        json: { type: 'boolean' },
        stdin: { type: 'boolean' },
        since: { type: 'string' },
        kind: { type: 'string' },
        task: { type: 'string' },
        scope: { type: 'string' },
        limit: { type: 'string' },
        failed: { type: 'boolean' },
        payload: { type: 'boolean' },
        wire: { type: 'boolean' },
        'meta-only': { type: 'boolean' },
      },
    });
    const isTrace = command === 'trace';
    let traceAction: TraceAction | undefined;
    let traceTarget: string | undefined;
    if (isTrace) {
      const sub = positionals[0] ?? 'list';
      if (sub === 'list' && positionals.length <= 1) {
        traceAction = 'list';
      } else if (sub === 'cache' && positionals.length === 1) {
        traceAction = 'cache';
      } else if (sub === 'show' && positionals.length === 2) {
        traceAction = 'show';
        traceTarget = positionals[1];
      } else if (sub === 'export' && positionals.length === 2) {
        traceAction = 'export';
        traceTarget = positionals[1];
      } else {
        throw usage();
      }
    }
    const wantsOutput = command === 'backup' || (isTrace && traceAction === 'export');
    const wantsArchive = command === 'restore';
    const issueSsh =
      command === 'devices' && positionals.length === 1 && positionals[0] === 'issue-ssh';
    // devices, devices remove <id>, or devices issue-ssh [--name ...] [--stdin] [--json]
    const devicesArgs =
      command === 'devices' &&
      (positionals.length === 0 ||
        (positionals.length === 2 && positionals[0] === 'remove') ||
        issueSsh);
    const traceOnlyUsed =
      values.since !== undefined ||
      values.kind !== undefined ||
      values.task !== undefined ||
      values.scope !== undefined ||
      values.limit !== undefined ||
      values.failed !== undefined ||
      values.payload !== undefined ||
      values.wire !== undefined ||
      values['meta-only'] !== undefined;
    const jsonAllowed =
      issueSsh ||
      (isTrace && (traceAction === 'list' || traceAction === 'show' || traceAction === 'cache'));
    if (
      (values.output !== undefined) !== wantsOutput ||
      (values['with-workspaces'] !== undefined && command !== 'backup') ||
      (traceOnlyUsed && !isTrace) ||
      (isTrace &&
        (values.kind !== undefined || values.task !== undefined || values.failed !== undefined) &&
        traceAction !== 'list') ||
      (isTrace && values.scope !== undefined && traceAction !== 'cache') ||
      (isTrace &&
        (values.since !== undefined || values.limit !== undefined) &&
        traceAction !== 'list' &&
        traceAction !== 'cache') ||
      (isTrace &&
        (values.payload !== undefined || values.wire !== undefined) &&
        traceAction !== 'show') ||
      (isTrace && values['meta-only'] !== undefined && traceAction !== 'export') ||
      (!isTrace &&
        (command === 'devices' ? !devicesArgs : positionals.length !== (wantsArchive ? 1 : 0))) ||
      ((values.name !== undefined || values.stdin !== undefined) && !issueSsh) ||
      (values.json !== undefined && !jsonAllowed) ||
      (values.port !== undefined &&
        (!['start', 'web', 'devices', 'assistant'].includes(command!) ||
          !/^\d{1,5}$/.test(values.port))) ||
      Number(values.port ?? 0) > 65535 ||
      ((values.provider !== undefined ||
        values.model !== undefined ||
        values.thinking !== undefined ||
        values['base-url'] !== undefined) &&
        command !== 'assistant') ||
      (values.provider === undefined) !== (values.model === undefined) ||
      ((values.thinking !== undefined || values['base-url'] !== undefined) &&
        values.provider === undefined)
    )
      throw usage();
    let traceLimit: number | undefined;
    if (values.limit !== undefined) {
      if (!/^\d+$/.test(values.limit) || Number(values.limit) <= 0) {
        throw new UserError(t('cli.trace.badLimit'));
      }
      traceLimit = Number(values.limit);
    }
    return {
      command: command as Command,
      stateDir: values.state ?? defaultStateDir(),
      output: values.output,
      withWorkspaces: values['with-workspaces'] === true,
      archive: positionals[0],
      removeDevice:
        command === 'devices' && positionals[0] === 'remove' ? positionals[1] : undefined,
      issueSsh,
      deviceName: values.name,
      jsonOutput: values.json === true,
      readStdin: values.stdin === true,
      port: values.port === undefined ? DEFAULT_PORT : Number(values.port),
      provider: values.provider,
      model: values.model,
      thinking: values.thinking,
      baseUrl: values['base-url'],
      traceAction,
      traceTarget,
      traceSince: values.since,
      traceKind: values.kind,
      traceTask: values.task,
      traceScope: values.scope,
      traceLimit,
      traceFailed: values.failed === true,
      tracePayload: values.payload === true,
      traceWire: values.wire === true,
      traceMetaOnly: values['meta-only'] === true,
    };
  } catch (err) {
    if (err instanceof UserError) throw err;
    throw usage();
  }
}

async function main(args: string[]): Promise<void> {
  const options = parseCliArgs(args);
  const paths = statePaths(options.stateDir);
  switch (options.command) {
    case 'start': {
      const { startDaemon } = await import('./daemon.ts');
      const daemon = await startDaemon({
        stateDir: paths.root,
        port: options.port,
      });
      // Handlers first: once "started" is printed, a signal must stop the daemon cleanly.
      for (const signal of ['SIGINT', 'SIGTERM'] as const)
        process.once(signal, () => void daemon.stop());
      console.log(t('cli.started', { url: daemon.url, root: paths.root }));
      console.log(t('cli.signIn', { url: daemon.signInUrl() }));
      await daemon.stopped;
      console.log(t('cli.stopped'));
      return;
    }
    case 'stop': {
      const { stopDaemon } = await import('./platform/state-lock.ts');
      const stopped = await stopDaemon(paths.root, () => readStopToken(paths));
      console.log(stopped ? t('cli.stopped') : t('cli.notRunning'));
      return;
    }
    case 'web': {
      const { signInPath } = await import('./api/web-session.ts');
      // The link is made here from the token on disk; the daemon on that port checks it.
      const url = `http://127.0.0.1:${options.port}${signInPath(readApiToken(paths))}`;
      console.log(t('cli.signIn', { url }));
      return;
    }
    case 'assistant': {
      await assistantCommand(paths, options.port, {
        provider: options.provider,
        model: options.model,
        thinking: options.thinking,
        baseUrl: options.baseUrl,
      });
      return;
    }
    case 'devices': {
      if (options.issueSsh) {
        await issueSshDeviceCommand(paths, options.port, {
          name: options.deviceName,
          json: options.jsonOutput,
          stdin: options.readStdin,
        });
        return;
      }
      await devicesCommand(paths, options.port, options.removeDevice);
      return;
    }
    case 'trace': {
      await traceCommand(paths, options);
      return;
    }
    case 'backup': {
      const { backupToFile } = await import('./platform/backup.ts');
      const manifest = await backupToFile(paths.root, STATE_LAYOUT, options.output!, {
        include: options.withWorkspaces ? ['workspaces'] : [],
      });
      console.log(t('cli.backedUp', { path: options.output!, files: manifest.files }));
      return;
    }
    case 'restore': {
      const { restoreBackup } = await import('./platform/restore.ts');
      const result = await restoreBackup(options.archive!, paths.root, STATE_LAYOUT);
      console.log(t('cli.restored', { root: result.root }));
      if (result.kept) console.log(t('cli.restoreKept', { kept: result.kept }));
      return;
    }
  }
}

/**
 * Show or update the assistant's model: through the running daemon first so connected clients
 * receive `settings.changed`, falling back to the ledger directly when no daemon is running.
 */
async function assistantCommand(
  paths: ReturnType<typeof statePaths>,
  port: number,
  options: {
    provider: string | undefined;
    model: string | undefined;
    thinking: string | undefined;
    baseUrl: string | undefined;
  },
): Promise<void> {
  const { GATEWAYS, configureAssistant, describeAssistant, isThinkingLevel } =
    await import('./assistant/config.ts');
  const { provider, model, thinking, baseUrl } = options;
  if (thinking !== undefined && !isThinkingLevel(thinking))
    throw new UserError(t('assistant.badThinking', { thinking }));
  const isGateway =
    provider !== undefined && (Boolean(GATEWAYS[provider]) || baseUrl !== undefined);
  const key = provider !== undefined && model !== undefined ? await readKey(isGateway) : undefined;
  let token: string | undefined;
  try {
    token = readApiToken(paths);
  } catch {
    // Never started, so nothing is running either.
  }
  if (token !== undefined) {
    try {
      const response =
        provider !== undefined && model !== undefined
          ? await fetch(`http://127.0.0.1:${port}/api/settings/assistant`, {
              method: 'PUT',
              headers: {
                authorization: `Bearer ${token}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                provider,
                model,
                ...(isGateway ? { auth: 'gateway' } : {}),
                ...(baseUrl !== undefined ? { baseUrl } : {}),
                ...(key ? { key } : {}),
                ...(thinking === undefined ? {} : { thinking }),
              }),
            })
          : await fetch(`http://127.0.0.1:${port}/api/settings`, {
              headers: { authorization: `Bearer ${token}` },
            });
      if (response.status >= 400 && response.status < 500) {
        const problem = (await response.json().catch(() => undefined)) as
          { message?: string } | undefined;
        if (problem?.message) throw new UserError(problem.message);
      }
      if (response.ok) {
        const settings = (await response.json()) as {
          assistant: {
            provider?: string;
            model?: string;
            thinking?: string;
            auth?: string;
            baseUrl?: string;
            hasKey: boolean;
            gatewayKeys?: string[];
          };
        };
        const a = settings.assistant;
        if (!a.provider || !a.model) console.log(t('assistant.cli.notSet'));
        else if (a.auth === 'gateway') {
          const runtime = `pi · ${a.provider}/${a.model}`;
          const level = t(`thinking.${(a.thinking ?? 'lowest') as 'lowest'}`);
          if (!a.baseUrl)
            console.log(t('assistant.cli.currentGatewayNoUrl', { runtime, thinking: level }));
          else
            console.log(
              t(
                a.gatewayKeys?.includes(a.provider)
                  ? 'assistant.cli.currentGatewayWithKey'
                  : 'assistant.cli.currentGateway',
                { runtime, url: a.baseUrl, thinking: level },
              ),
            );
        } else {
          console.log(
            t(a.hasKey ? 'assistant.cli.current' : 'assistant.cli.currentNoKey', {
              runtime: `pi · ${a.provider}/${a.model}`,
              thinking: t(`thinking.${(a.thinking ?? 'lowest') as 'lowest'}`),
            }),
          );
        }
        return;
      }
    } catch (err) {
      if (err instanceof UserError) throw err;
      // Not running: fall back to the ledger directly.
    }
  }
  const { Ledger } = await import('./platform/ledger.ts');
  const ledger = Ledger.open(paths.ledger);
  try {
    if (provider !== undefined && model !== undefined) {
      await configureAssistant(ledger, paths.secrets, {
        provider,
        model,
        ...(isGateway ? { auth: 'gateway' as const } : {}),
        ...(baseUrl !== undefined ? { baseUrl } : {}),
        ...(key ? { key } : {}),
        ...(thinking === undefined ? {} : { thinking }),
      });
    }
    console.log(describeAssistant(ledger, paths.secrets));
  } finally {
    ledger.close();
  }
}

/**
 * Read optional `{ name, kind }` JSON from non-TTY stdin when invoked over SSH, so arbitrary
 * device names never have to be interpolated into a remote shell command.
 */
async function readStdinJson(): Promise<{ name?: unknown; kind?: unknown }> {
  if (process.stdin.isTTY) return {};
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as { name?: unknown; kind?: unknown };
    }
  } catch {
    throw new UserError(t('api.badBody'));
  }
  throw new UserError(t('api.badBody'));
}

/**
 * Issue a dedicated `qkd_` device credential through the running local daemon for an SSH-tunneled
 * desktop client. Requires the daemon to be running so issuance goes through the approval gate and
 * audit trail and notifies connected clients.
 */
async function issueSshDeviceCommand(
  paths: ReturnType<typeof statePaths>,
  port: number,
  options: { name: string | undefined; json: boolean; stdin: boolean },
): Promise<void> {
  const stdinPayload = options.stdin ? await readStdinJson() : {};
  const payload = {
    name: options.name ?? stdinPayload.name,
    kind: stdinPayload.kind ?? 'desktop',
  };
  let token: string;
  try {
    token = readApiToken(paths);
  } catch {
    throw new UserError(t('cli.notRunning'));
  }
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/api/devices/ssh`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new UserError(t('cli.notRunning'));
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => undefined)) as { message?: string } | undefined;
    throw new UserError(body?.message ?? t('api.unauthorized'));
  }
  const issued = (await response.json()) as { device: Device; token: string };
  if (options.json) {
    console.log(JSON.stringify(issued));
    return;
  }
  console.log(`${issued.device.id}  ${issued.device.name}`);
  console.log(issued.token);
}

/** One line per device, newest first. */
function describeDevice(device: Device): string {
  const seen = device.lastSeenAt
    ? t('cli.devices.seen', { at: new Date(device.lastSeenAt).toLocaleString() })
    : t('cli.devices.neverSeen');
  return t('cli.devices.row', { id: device.id, name: device.name, seen });
}

/**
 * List paired devices, or remove one: through the running daemon, which also ends the device's
 * open connections at once, or straight in the ledger when none is running, as for a lost phone.
 */
async function devicesCommand(
  paths: ReturnType<typeof statePaths>,
  port: number,
  remove: string | undefined,
): Promise<void> {
  const base = `http://127.0.0.1:${port}/api/devices`;
  let setup: DevicesSetup | undefined;
  let token: string | undefined;
  try {
    token = readApiToken(paths);
  } catch {
    // Never started, so nothing is running either.
  }
  try {
    if (token === undefined) throw new Error('not running');
    const url = remove === undefined ? base : `${base}/${encodeURIComponent(remove)}`;
    const response = await fetch(url, {
      method: remove === undefined ? 'GET' : 'DELETE',
      headers: { authorization: `Bearer ${token}` },
    });
    if (response.status === 404 && remove !== undefined)
      throw new UserError(t('cli.devices.notFound', { id: remove }));
    if (response.ok) setup = (await response.json()) as DevicesSetup;
  } catch (err) {
    if (err instanceof UserError) throw err;
    // Not running: the ledger is ours.
  }
  if (!setup) {
    const { Ledger } = await import('./platform/ledger.ts');
    const ledger = Ledger.open(paths.ledger);
    try {
      if (remove !== undefined) {
        const device = ledger.devices.get(remove);
        if (!device) throw new UserError(t('cli.devices.notFound', { id: remove }));
        const auditId = ledger.audit.record({
          taskId: 'user',
          actor: 'user',
          tool: 'devices.remove',
          effect: 'local-write',
          what: t('devices.op.remove', { name: device.name }),
          target: t('devices.where'),
          decision: 'allowed',
          decidedBy: 'user',
        });
        ledger.devices.remove(remove);
        ledger.audit.settle(auditId, 'done');
      }
      setup = { devices: ledger.devices.list(), connections: [] };
    } finally {
      ledger.close();
    }
  }
  if (remove !== undefined) console.log(t('cli.devices.removed'));
  console.log(
    setup.devices.length === 0
      ? t('cli.devices.none')
      : setup.devices.map(describeDevice).join('\n'),
  );
}

/**
 * Inspect and export local interaction traces under `<stateDir>/logs/traces/` without requiring a
 * running daemon (ARCHITECTURE 11).
 */
async function traceCommand(
  paths: ReturnType<typeof statePaths>,
  options: ReturnType<typeof parseCliArgs>,
): Promise<void> {
  const {
    analyzePromptCache,
    exportTraceBundle,
    findTraceSpans,
    formatCacheReport,
    formatTraceList,
    formatTraceTree,
    parseSinceDuration,
    readTraceSpans,
    summarizeTraces,
  } = await import('./platform/trace-reader.ts');
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { dirname } = await import('node:path');

  let sinceMs: number | undefined;
  if (options.traceSince !== undefined) {
    const dur = parseSinceDuration(options.traceSince);
    if (dur === undefined) {
      throw new UserError(t('cli.trace.badSince', { since: options.traceSince }));
    }
    sinceMs = Date.now() - dur;
  }

  switch (options.traceAction) {
    case 'list': {
      const spans = readTraceSpans(paths.traces, {
        ...(sinceMs === undefined ? {} : { sinceMs }),
        ...(options.traceTask ? { taskId: options.traceTask } : {}),
      });
      const summaries = summarizeTraces(spans, {
        ...(options.traceKind ? { kind: options.traceKind } : {}),
        failedOnly: options.traceFailed,
        limit: options.traceLimit ?? 30,
      });
      console.log(
        options.jsonOutput ? JSON.stringify(summaries, null, 2) : formatTraceList(summaries),
      );
      return;
    }
    case 'show': {
      const target = options.traceTarget!;
      const found = findTraceSpans(paths.traces, target);
      if (found.spans.length === 0) {
        throw new UserError(t('cli.trace.notFound', { id: target }));
      }
      if (options.jsonOutput) {
        const bundle = exportTraceBundle(paths.traces, target, {
          includePayloads: options.tracePayload,
          includeWire: options.traceWire,
        });
        console.log(JSON.stringify(bundle, null, 2));
      } else {
        console.log(
          formatTraceTree(paths.traces, found.spans, {
            showPayload: options.tracePayload,
            showWire: options.traceWire,
          }),
        );
      }
      return;
    }
    case 'cache': {
      const spans = readTraceSpans(paths.traces, {
        ...(sinceMs === undefined ? {} : { sinceMs }),
      });
      const rows = analyzePromptCache(spans, {
        ...(options.traceScope ? { scope: options.traceScope } : {}),
        limit: options.traceLimit ?? 30,
      });
      console.log(options.jsonOutput ? JSON.stringify(rows, null, 2) : formatCacheReport(rows));
      return;
    }
    case 'export': {
      const target = options.traceTarget!;
      const bundle = exportTraceBundle(paths.traces, target, {
        includePayloads: !options.traceMetaOnly,
        includeWire: !options.traceMetaOnly,
      });
      if (!bundle) {
        throw new UserError(t('cli.trace.notFound', { id: target }));
      }
      const outPath = resolve(options.output!);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify(bundle, null, 2)}\n`, { mode: 0o600 });
      console.log(t('cli.trace.exported', { spans: bundle.spans.length, path: outPath }));
      return;
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    () => process.exit(0),
    (err: unknown) => {
      if (err instanceof UserError) console.error(err.message);
      else console.error(err);
      process.exit(1);
    },
  );
}
