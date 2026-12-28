// The daemon's API, as packages/protocol defines it, under /api on the loopback interface only, and
// the web app at /. On this machine a request carries the API token, or the session cookie a
// sign-in link set (see web-session.ts). Devices elsewhere come through a remote connection
// (Tailscale Serve), which also connects from 127.0.0.1, so only the Host tells them apart: on the
// connection's host, and on any request a proxy forwarded, only a paired device's credential is
// accepted. The Host header must name this machine or the connection's host, so a web page cannot
// reach the daemon through a DNS name that points at 127.0.0.1, and a request another site's page
// sends is refused by its Origin. Live events are server-sent events: they only flow one way, in
// seq order, and a reconnect's Last-Event-ID says where to pick up.
import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import type {
  ApprovalAnswer,
  ChatDraft,
  components,
  ConnectorName,
  Event,
  TaskDraft,
  TaskRepositoryChoice,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { ApprovalError, type ApprovalGate } from '../approvals/gate.ts';
import type { Ledger } from '../platform/ledger.ts';
import { tarChunks } from '../platform/tar.ts';
import { UserError } from '../shared/errors.ts';
import { isMultiRepo, publicTask } from '../tasks/store.ts';
import { REPOSITORY, type RepoTasks } from '../tasks/repo-tasks.ts';
import { resolveRepoSet } from '../tasks/repo-set.ts';
import {
  listChangedReposFiles,
  listChangedWorkspaceFiles,
  listWorkspaceFiles,
  readWorkspaceFile,
  readWorkspaceFileRaw,
  readWorkspaceImage,
  reposDiff,
  standaloneArchive,
  archiveName,
  workspaceDiff,
  type TaskAttachmentInput,
} from '../tasks/workspace.ts';
import type { TaskRunner } from '../tasks/runner.ts';
import { ActionError, type NeedsYouActions } from '../needs-you/actions.ts';
import { AssistantError, type MainAssistant } from '../assistant/assistant.ts';
import {
  ATTACHMENT_MAX_BYTES,
  ATTACHMENTS_PER_MESSAGE,
  isImageAttachment,
} from '../assistant/attachments.ts';
import { RoutineError, type RoutineControl } from '../routines/control.ts';
import { SettingsError, type SettingsControl } from '../settings/control.ts';
import { SkillError, type SkillControl } from '../skills/control.ts';
import { MCP_GATEWAY_PATH, type QuokkaMcpGateway } from '../mcp/gateway.ts';
import type { MemoryControl } from '../memory/control.ts';
import { MemoryError } from '../memory/dream.ts';
import { sendCompressible } from './compress.ts';
import { DEFAULT_WEB_ROOT, serveWebFile } from './web-files.ts';
import { serveMobileUpdates, type MobileUpdatesSync } from './mobile-updates.ts';
import { cookie, hasSession, sessionCookie, validSignIn } from './web-session.ts';
import { TooManyTries, type DevicesControl } from '../devices/control.ts';

type Problem = components['schemas']['Problem'];

const HOST = '127.0.0.1';
/** A paired browser's credential. */
const DEVICE_COOKIE = 'quokka_device';
const DEVICE_COOKIE_MAX_AGE_S = 365 * 24 * 60 * 60;
/** Headers a proxy adds; a request with any of them came from elsewhere. */
const PROXY_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'forwarded',
  'tailscale-user-login',
  'cf-connecting-ip',
] as const;

/** Who is asking: this machine, or a paired device by its id. */
interface Caller {
  device?: string;
}

const deviceCookie = (token: string) =>
  `${DEVICE_COOKIE}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${DEVICE_COOKIE_MAX_AGE_S}`;
/**
 * A comment line now and then, so idle proxies and clients do not drop the stream: well inside
 * Cloudflare's 100 seconds without a byte.
 */
export const HEARTBEAT_MS = 25_000;
/** Hard cap on queued outbound bytes per slow SSE socket before disconnecting to let EventSource resume via Last-Event-ID. */
export const SSE_MAX_BUFFERED_BYTES = 512 * 1024;
/** A message to the assistant: up to 8000 characters, three bytes each in the worst case. */
const MESSAGE_BODY = 32 * 1024;
/** An answer, with the edited content of a card such as a reply of up to 10 000 characters. */
const DECISION_BODY = 64 * 1024;

export interface ApiOptions {
  ledger: Ledger;
  gate: ApprovalGate;
  tasks: TaskRunner;
  /** Repository task launcher (GitHub/provider + multi-repo); optional in minimal test servers. */
  repoTasks?: RepoTasks;
  actions: NeedsYouActions;
  /** The main assistant; without it, /assistant is not found. */
  assistant?: MainAssistant;
  /** Routines; without them, /routines is not found. */
  routines?: RoutineControl;
  /** Settings and the audit trail; without them, /settings and /audit are not found. */
  settings?: SettingsControl;
  /** Long-term memory and Dreaming; without it, /memory is not found. */
  memory?: MemoryControl;
  /** Unified cross-agent skills; without it, /skills is not found. */
  skills?: SkillControl;
  /** Per-task loopback MCP Gateway for external workers; never exposed to remote connections. */
  mcpGateway?: QuokkaMcpGateway;
  /** Paired devices and the remote connections; without them, only this machine gets in. */
  devices?: DevicesControl;
  /** Random per start; /health answers with it, so a connection can be checked end to end. */
  instance?: string;
  token: string;
  /** 0 picks a free port. */
  port: number;
  /** The built web app; apps/web/dist by default. */
  webRoot?: string;
  /** How often a live stream sends a comment line; HEARTBEAT_MS by default, shorter in tests. */
  heartbeatMs?: number;
  /** Maximum buffered outbound bytes per SSE stream before closing a stalled client; SSE_MAX_BUFFERED_BYTES by default. */
  maxSseBufferBytes?: number;
  /** Dev-only: allow loopback /api/pair and /api/devices/pairing/local for emulator debugging. */
  devLocalPairing?: boolean;
  /** Candidate directories for self-hosted Expo OTA bundles (`metadata.json`). */
  mobileUpdatesDirs?: (string | undefined)[];
  /** Optional background syncer for rolling GitHub Release OTA bundles. */
  mobileUpdatesSync?: MobileUpdatesSync;
}

export interface ApiServer {
  /** Where the API listens, such as http://127.0.0.1:4747. */
  readonly url: string;
  /** Ends live streams and stops listening. */
  close(): Promise<void>;
}

export async function serveApi(options: ApiOptions): Promise<ApiServer> {
  const {
    ledger,
    gate,
    tasks,
    actions,
    assistant,
    routines,
    settings,
    memory,
    skills,
    mcpGateway,
    devices,
  } = options;
  const expected = Buffer.from(`Bearer ${options.token}`);
  /** Each open stream's end, with the device that opened it. */
  const streams = new Map<() => void, string | undefined>();
  let port = options.port;
  const stopListening = devices?.onRemoved((id) => {
    for (const [end, device] of streams) if (device === id) end();
  });

  const webRoot = options.webRoot ?? DEFAULT_WEB_ROOT;
  /** Who is asking: this machine (no device) or a paired device; undefined for nobody known. */
  const callerOf = (req: IncomingMessage, remote: boolean): Caller | undefined => {
    const header = req.headers.authorization ?? '';
    const given = Buffer.from(header);
    if (!remote && given.length === expected.length && timingSafeEqual(given, expected)) return {};
    const via = remote
      ? (devices?.viaOf(req.headers.host, req.headers) ?? 'remote')
      : req.headers['x-quokka-via'] === 'ssh'
        ? 'ssh'
        : 'local';
    const token = header.startsWith('Bearer ') ? header.slice(7) : cookie(req, DEVICE_COOKIE);
    const device = token === undefined ? undefined : devices?.authenticate(token, via);
    if (device !== undefined) return { device };
    if (!remote && hasSession(req, options.token, port)) return {};
    return undefined;
  };
  const origins = () => [`http://${HOST}:${port}`, `http://localhost:${port}`];

  const server = createServer((req, res) => {
    try {
      const host = req.headers.host;
      const local = origins().includes(`http://${host}`);
      const remoteOrigins = devices?.remoteOrigins() ?? [];
      const viaConnection = remoteOrigins.includes(`https://${host}`);
      if (!local && !viaConnection) return problem(res, 400, t('api.badHost'));
      // Forwarded by a proxy: from elsewhere, whatever Host it kept.
      const remote = viaConnection || PROXY_HEADERS.some((name) => req.headers[name] !== undefined);
      // Browsers send Origin on requests a page makes to another origin, and on every POST.
      const allowed = remote ? [...remoteOrigins, ...(local ? origins() : [])] : origins();
      if (req.headers.origin !== undefined && !allowed.includes(req.headers.origin))
        return problem(res, 400, t('api.badOrigin'));
      const url = new URL(req.url ?? '/', `http://${HOST}`);
      if (mcpGateway && url.pathname === MCP_GATEWAY_PATH) {
        if (remote) return problem(res, 404, t('api.notFound'));
        return mcpGateway.handleHttp(req, res);
      }
      if (url.pathname !== '/api' && !url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD')
          return problem(res, 404, t('api.notFound'));
        return serveWebFile(res, webRoot, url.pathname);
      }
      const path = url.pathname.slice('/api'.length);
      if (req.method === 'GET' && path === '/health')
        return json(res, { instance: options.instance ?? '' });
      if (
        devices &&
        (remote || options.devLocalPairing) &&
        (path === '/pair' || path === '/pair/claim')
      )
        return pairRoutes(req, res, path, devices);
      if (req.method === 'GET' && path === '/session' && !remote) {
        const valid = validSignIn(
          options.token,
          url.searchParams.get('expires'),
          url.searchParams.get('sig'),
        );
        // An expired link still lands in the app, which says how to get a new one.
        res.writeHead(303, {
          Location: '/',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          ...(valid ? { 'Set-Cookie': sessionCookie(options.token, port) } : {}),
        });
        return res.end();
      }
      const caller = callerOf(req, remote);
      if (!caller) return problem(res, 401, t('api.unauthorized'));
      if (req.method === 'GET' && path === '/needs-you') {
        // Read together, in one turn of the event loop: the list includes exactly the events up
        // to this seq.
        const seq = ledger.events.latest();
        return json(res, ledger.needsYou.list(), 200, { 'Event-Seq': String(seq) });
      }
      if (req.method === 'GET' && path === '/events') {
        const stream = (req.headers.accept ?? '').includes('text/event-stream');
        // On a reconnect the stream's own position wins over the URL's.
        const lastEventId = stream ? req.headers['last-event-id'] : undefined;
        const after = position(
          typeof lastEventId === 'string' ? lastEventId : (url.searchParams.get('after') ?? '0'),
        );
        if (after === undefined) return problem(res, 400, t('api.badAfter'));
        if (!stream) return json(res, ledger.events.after(after));
        return streamEvents(req, res, ledger, after, streams, caller.device, {
          heartbeatMs: options.heartbeatMs ?? HEARTBEAT_MS,
          maxBufferBytes: options.maxSseBufferBytes ?? SSE_MAX_BUFFERED_BYTES,
          draftDelta: url.searchParams.get('draft') === 'delta',
          tasks,
          ...(assistant ? { assistant } : {}),
        });
      }
      if (req.method === 'POST' && path === '/needs-you/batch') {
        void readJson(req, 32_768)
          .then(
            async (body) => {
              const { action, ids } = (body ?? {}) as { action?: unknown; ids?: unknown };
              if (
                (action !== 'dismiss' && action !== 'done' && action !== 'restore') ||
                !Array.isArray(ids) ||
                ids.length === 0 ||
                ids.length > 100 ||
                ids.some((entry) => typeof entry !== 'string' || !entry || entry.length > 200)
              ) {
                return problem(res, 400, t('needsYou.badBatch'));
              }
              const result = await actions.batch(action, ids as string[]);
              json(res, result);
            },
            () => problem(res, 400, t('api.badBody')),
          )
          .catch((err: unknown) => {
            console.error(err);
            if (!res.headersSent) res.writeHead(500).end();
          });
        return;
      }
      const item = path.match(/^\/needs-you\/([\w%.-]{1,200})\/(act|dismiss|done)$/);
      if (req.method === 'POST' && item) {
        const failed = (err: unknown) => {
          if (err instanceof ActionError) return problem(res, err.status, err.message);
          if (err instanceof UserError) return problem(res, 400, err.message);
          if (err instanceof URIError) return problem(res, 404, t('needsYou.notFound'));
          throw err;
        };
        try {
          const id = decodeURIComponent(item[1]!);
          if (item[2] === 'act') return json(res, publicTask(actions.act(id)));
          if (item[2] === 'dismiss') {
            actions.dismiss(id);
            return void res.writeHead(204).end();
          }
          void actions
            .done(id)
            .then(() => void res.writeHead(204).end(), failed)
            .catch((err: unknown) => {
              console.error(err);
              if (!res.headersSent) res.writeHead(500).end();
            });
          return;
        } catch (err) {
          return failed(err);
        }
      }
      const approval = path.match(/^\/approvals\/([\w-]{1,64})(\/decision)?$/);
      if (req.method === 'GET' && path === '/approvals') return json(res, gate.list());
      if (req.method === 'GET' && approval && !approval[2]) {
        const found = gate.read(approval[1]!);
        return found ? json(res, found) : problem(res, 404, t('approval.notFound'));
      }
      if (req.method === 'POST' && approval?.[2]) {
        const id = approval[1]!;
        void readJson(req, DECISION_BODY)
          .then(
            async (body) => {
              const { answer, content, feedback, repositories, runtime } = (body ?? {}) as {
                answer?: unknown;
                content?: unknown;
                feedback?: unknown;
                repositories?: unknown;
                runtime?: unknown;
              };
              if (!ANSWERS.includes(answer as ApprovalAnswer))
                return problem(res, 400, t('approval.badAnswer'));
              if (content !== undefined && typeof content !== 'string')
                return problem(res, 400, t('approval.badAnswer'));
              if (feedback !== undefined && typeof feedback !== 'string')
                return problem(res, 400, t('approval.badAnswer'));
              if (runtime !== undefined && (typeof runtime !== 'string' || !runtime.trim()))
                return problem(res, 400, t('approval.badAnswer'));
              if (
                repositories !== undefined &&
                (!Array.isArray(repositories) ||
                  !repositories.every(
                    (r: unknown) =>
                      typeof r === 'object' &&
                      r !== null &&
                      typeof (r as { name?: unknown }).name === 'string' &&
                      ((r as { access?: unknown }).access === 'write' ||
                        (r as { access?: unknown }).access === 'readonly'),
                  ))
              )
                return problem(res, 400, t('approval.badAnswer'));
              const chosenRuntime = typeof runtime === 'string' ? runtime.trim() : undefined;
              if (chosenRuntime !== undefined && tasks) {
                const ready = tasks
                  .runtimes()
                  .some((item) => item.name === chosenRuntime && !item.unavailable);
                if (!ready) return problem(res, 400, t('handoff.runtimeUnavailable'));
              }
              if (answer === 'revise' && assistant?.isReplying())
                return problem(res, 409, t('assistant.busy'));
              try {
                const decided = await gate.decideAsync(id, answer as ApprovalAnswer, {
                  ...(content !== undefined ? { content } : {}),
                  ...(feedback !== undefined ? { feedback } : {}),
                  ...(repositories !== undefined
                    ? { repositories: repositories as TaskRepositoryChoice[] }
                    : {}),
                  ...(chosenRuntime !== undefined ? { runtime: chosenRuntime } : {}),
                });
                json(res, decided);
              } catch (err) {
                if (!(err instanceof ApprovalError)) throw err;
                problem(res, err.status, err.message);
              }
            },
            () => problem(res, 400, t('api.badBody')),
          )
          .catch((err: unknown) => {
            console.error(err);
            if (!res.headersSent) res.writeHead(500).end();
          });
        return;
      }
      if (req.method === 'GET' && path === '/usage') {
        const rawRange = url.searchParams.get('range');
        const range =
          rawRange === 'today' || rawRange === '7d' || rawRange === '30d' || rawRange === 'all'
            ? rawRange
            : '7d';
        const rawTz = url.searchParams.get('tzOffsetMinutes');
        const parsedTz = rawTz === null || rawTz.trim() === '' ? undefined : Number(rawTz);
        const tzOffsetMinutes =
          parsedTz !== undefined && Number.isFinite(parsedTz) ? parsedTz : undefined;
        const defaultModels = settings ? settings.workerDefaultModels() : {};
        json(
          res,
          ledger.usage.summary({
            range,
            ...(tzOffsetMinutes === undefined ? {} : { tzOffsetMinutes }),
            defaultModels,
          }),
        );
        return;
      }
      if (routines && (path === '/routines' || path.startsWith('/routines/')))
        return routineRoutes(req, res, path, url.searchParams, routines);
      if (
        settings &&
        (path === '/audit' ||
          path.startsWith('/audit/') ||
          path === '/settings' ||
          path.startsWith('/settings/'))
      )
        return settingsRoutes(req, res, path, url.searchParams, settings, caller.device);
      if (memory && (path === '/memory' || path.startsWith('/memory/')))
        return memoryRoutes(req, res, path, memory);
      if (skills && (path === '/skills' || path.startsWith('/skills/')))
        return skillRoutes(req, res, path, skills);
      if (devices && (path === '/devices' || path.startsWith('/devices/')))
        return deviceRoutes(req, res, path, devices, caller.device, {
          allowLocalAdmin: !remote && caller.device === undefined,
          devLocalOrigin:
            options.devLocalPairing && !remote && caller.device === undefined
              ? `http://${HOST}:${port}`
              : undefined,
        });
      if (assistant && (path === '/assistant' || path.startsWith('/assistant/')))
        return assistantRoutes(req, res, path, url.searchParams, assistant);
      if (path === '/tasks' || path.startsWith('/tasks/'))
        return taskRoutes(
          req,
          res,
          path,
          url.searchParams,
          ledger,
          tasks,
          assistant,
          options.repoTasks,
        );
      if (path.startsWith('/mobile-updates/')) {
        const origin = `${remote ? 'https' : 'http'}://${host}`;
        void serveMobileUpdates(req, res, path, url, origin, {
          dirs: options.mobileUpdatesDirs,
          sync: options.mobileUpdatesSync,
        }).catch((err: unknown) => {
          console.error(err);
          if (!res.headersSent) res.writeHead(500).end();
        });
        return;
      }
      return problem(res, 404, t('api.notFound'));
    } catch (err) {
      console.error(err);
      if (!res.headersSent) res.writeHead(500).end();
      else res.destroy();
    }
  });

  server.listen(options.port, HOST);
  try {
    await once(server, 'listening');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE')
      throw new UserError(t('api.portInUse', { port: options.port }), { cause: err });
    throw err;
  }
  port = (server.address() as AddressInfo).port;

  let closing: Promise<void> | undefined;
  return {
    url: `http://${HOST}:${port}`,
    close: () =>
      (closing ??= (async () => {
        stopListening?.();
        for (const end of [...streams.keys()]) end();
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
      })()),
  };
}

function routineRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  query: URLSearchParams,
  routines: RoutineControl,
): void {
  const failed = (err: unknown) => {
    if (err instanceof RoutineError) return problem(res, err.status, err.message);
    if (err instanceof UserError) return problem(res, 400, err.message);
    throw err;
  };
  if (req.method === 'GET' && path === '/routines') return json(res, routines.list());
  const runDetail = path.match(/^\/routines\/([\w-]{1,64})\/runs\/([\w-]{1,80})(\/read)?$/);
  if (runDetail) {
    const [, id, runId, read] = runDetail as [string, string, string, string | undefined];
    try {
      if (req.method === 'GET' && !read) return json(res, routines.readRun(id, runId));
      if (req.method === 'POST' && read) return json(res, routines.markRunRead(id, runId));
    } catch (err) {
      return failed(err);
    }
    return problem(res, 404, t('api.notFound'));
  }
  const match = path.match(/^\/routines\/([\w-]{1,64})(\/run|\/runs)?$/);
  if (!match) return problem(res, 404, t('api.notFound'));
  const id = match[1]!;
  try {
    if (req.method === 'GET' && match[2] === '/runs') {
      return json(res, routines.runs(id, query.get('before'), query.get('limit')));
    }
    if (req.method === 'POST' && match[2] === '/run') return json(res, routines.run(id));
    if (req.method === 'DELETE' && !match[2]) {
      routines.remove(id);
      return void res.writeHead(204).end();
    }
  } catch (err) {
    return failed(err);
  }
  if (req.method === 'PATCH' && !match[2]) {
    void readJson(req)
      .then(
        (body) => {
          try {
            json(res, routines.update(id, body));
          } catch (err) {
            failed(err);
          }
        },
        () => problem(res, 400, t('api.badBody')),
      )
      .catch((err: unknown) => {
        console.error(err);
        if (!res.headersSent) res.writeHead(500).end();
      });
    return;
  }
  return problem(res, 404, t('api.notFound'));
}

interface RouteResponder {
  failed: (err: unknown) => void;
  answer: (work: () => unknown, status?: number) => void;
  withBody: (work: (body: unknown) => unknown, max?: number, status?: number) => void;
}

/** Shared error/JSON/body wrapper for daemon domain route handlers. */
function createResponder(
  req: IncomingMessage,
  res: ServerResponse,
  options: {
    domainError?: (
      err: unknown,
    ) => { status: 400 | 401 | 404 | 409 | 429 | 500; message: string } | undefined;
    transform?: (value: unknown) => unknown;
  } = {},
): RouteResponder {
  const failed = (err: unknown) => {
    const mapped = options.domainError?.(err);
    if (mapped) return problem(res, mapped.status, mapped.message);
    if (err instanceof UserError) return problem(res, 400, err.message);
    console.error(err);
    if (!res.headersSent) res.writeHead(500).end();
  };
  const answer = (work: () => unknown, status = 200) => {
    try {
      void Promise.resolve(work()).then(
        (value) => json(res, options.transform ? options.transform(value) : value, status),
        failed,
      );
    } catch (err) {
      failed(err);
    }
  };
  const withBody = (work: (body: unknown) => unknown, max = MAX_BODY, status = 200) =>
    void readJson(req, max).then(
      (body) => answer(() => work(body), status),
      () => problem(res, 400, t('api.badBody')),
    );
  return { failed, answer, withBody };
}

function memoryRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  memory: MemoryControl,
): void {
  const { failed, answer, withBody } = createResponder(req, res, {
    domainError: (err) => (err instanceof MemoryError ? err : undefined),
  });

  if (req.method === 'GET' && path === '/memory') return answer(() => memory.view());
  if (req.method === 'POST' && path === '/memory') return withBody((body) => memory.create(body));
  if (req.method === 'POST' && path === '/memory/dream') return answer(() => memory.dreamNow());
  if (req.method === 'PUT' && path === '/memory/dream/config')
    return withBody((body) => memory.setDreamConfig(body));

  const match = path.match(/^\/memory\/([\w-]{1,64})$/);
  if (!match) return problem(res, 404, t('api.notFound'));
  const id = match[1]!;
  if (req.method === 'PATCH') return withBody((body) => memory.update(id, body));
  if (req.method === 'DELETE') {
    try {
      memory.remove(id);
      return void res.writeHead(204).end();
    } catch (err) {
      return failed(err);
    }
  }
  return problem(res, 404, t('api.notFound'));
}

const SKILL_BODY = 384 * 1024;

function skillRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  skills: SkillControl,
): void {
  const { failed, answer, withBody } = createResponder(req, res, {
    domainError: (err) => (err instanceof SkillError ? err : undefined),
  });

  if (req.method === 'GET' && path === '/skills') return answer(() => skills.list());
  if (req.method === 'POST' && path === '/skills')
    return withBody((body) => skills.install(body), SKILL_BODY, 201);

  const match = path.match(/^\/skills\/([a-z0-9][a-z0-9_-]{0,63})$/);
  if (!match) return problem(res, 404, t('api.notFound'));
  const id = match[1]!;
  if (req.method === 'GET') return answer(() => skills.get(id));
  if (req.method === 'PATCH') return withBody((body) => skills.setEnabled(id, body));
  if (req.method === 'DELETE') {
    try {
      skills.remove(id);
      return void res.writeHead(204).end();
    } catch (err) {
      return failed(err);
    }
  }
  return problem(res, 404, t('api.notFound'));
}

function settingsRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  query: URLSearchParams,
  settings: SettingsControl,
  thisDevice: string | undefined,
): void {
  // Settings are the same for everyone but for which device is asking.
  const own = (value: unknown) => {
    const devices = (value as { devices?: object } | undefined)?.devices;
    return devices && thisDevice !== undefined
      ? { ...(value as object), devices: { ...devices, thisDevice } }
      : value;
  };
  const { failed, answer, withBody } = createResponder(req, res, {
    domainError: (err) => (err instanceof SettingsError ? err : undefined),
    transform: own,
  });
  if (req.method === 'GET' && path === '/audit')
    return answer(() =>
      settings.audit(query.get('before'), query.get('limit'), query.get('filter'), query.get('q'), {
        range: query.get('range'),
        since: query.get('since'),
        taskId: query.get('taskId'),
        groupBy: query.get('groupBy'),
      }),
    );
  const auditAction = path.match(/^\/audit\/(\d{1,9})\/(undo|ask-next-time)$/);
  if (req.method === 'POST' && auditAction) {
    const id = Number(auditAction[1]);
    return answer(() =>
      auditAction[2] === 'undo' ? settings.undoAudit(id) : settings.askNextTime(id),
    );
  }
  if (req.method === 'GET' && path === '/settings') return answer(() => settings.view(thisDevice));
  if (req.method === 'GET' && path === '/settings/models')
    return answer(() =>
      settings.models(query.get('provider'), query.get('auth'), query.get('baseUrl')),
    );
  if (req.method === 'POST' && path === '/settings/models')
    return withBody((body) => settings.probeModels(body));
  if (req.method === 'PUT' && path === '/settings/assistant')
    return withBody((body) => settings.setAssistant(body));
  if (req.method === 'PUT' && path === '/settings/assistant/fast-model')
    return withBody((body) => settings.setFastModel(body));
  if (req.method === 'DELETE' && path === '/settings/assistant/saved')
    return answer(() =>
      settings.forgetModel(query.get('provider'), query.get('model'), query.get('auth')),
    );
  if (path === '/settings/assistant/signin') {
    if (req.method === 'POST') return withBody((body) => settings.startSignIn(body));
    if (req.method === 'PUT') return withBody((body) => settings.replySignIn(body));
    if (req.method === 'DELETE') return answer(() => settings.cancelSignIn());
  }
  if (req.method === 'PUT' && path === '/settings/cleanup')
    return withBody((body) => settings.setCleanup(body));
  if (req.method === 'GET' && path === '/settings/fs/browse')
    return answer(() => settings.browseDirectory(query.get('path')));
  if (req.method === 'POST' && path === '/settings/mounts')
    return withBody((body) => settings.addMount(body));
  const mountMatch = path.match(/^\/settings\/mounts\/([a-zA-Z0-9._-]{1,40})$/);
  if (req.method === 'PUT' && mountMatch)
    return withBody((body) => settings.updateMount(mountMatch[1]!, body));
  if (req.method === 'DELETE' && mountMatch)
    return answer(() => settings.removeMount(mountMatch[1]!));
  if (req.method === 'POST' && path === '/settings/projects')
    return withBody((body) => settings.addProject(body));
  const projectMatch = path.match(/^\/settings\/projects\/([\w-]{1,64})$/);
  if (req.method === 'PUT' && projectMatch)
    return withBody((body) => settings.setProject(projectMatch[1]!, body));
  if (req.method === 'DELETE' && projectMatch)
    return answer(() => settings.removeProject(projectMatch[1]!));
  if (req.method === 'PUT' && path === '/settings/worker')
    return withBody((body) => settings.setWorker(body));
  const workerModelsMatch = path.match(/^\/settings\/workers\/([a-zA-Z0-9._-]{1,64})\/models$/);
  if (req.method === 'GET' && workerModelsMatch) {
    const refresh = query.get('refresh') === '1' || query.get('refresh') === 'true';
    return answer(() => settings.workerModels(workerModelsMatch[1]!, refresh));
  }
  const workerUpdateMatch = path.match(/^\/settings\/workers\/([a-zA-Z0-9._-]{1,64})\/update$/);
  if (req.method === 'POST' && workerUpdateMatch)
    return answer(() => settings.updateWorker(workerUpdateMatch[1]!));
  const workerConfigMatch = path.match(/^\/settings\/workers\/([a-zA-Z0-9._-]{1,64})$/);
  if (req.method === 'PUT' && workerConfigMatch)
    return withBody((body) => settings.setWorkerConfig(workerConfigMatch[1]!, body));
  if (req.method === 'PUT' && path === '/settings/approval-mode')
    return withBody((body) => settings.setApprovalMode(body));
  if (req.method === 'POST' && path === '/settings/plugins/custom')
    return withBody((body) => settings.addCustomMcpPlugin(body));
  const plugin = path.match(/^\/settings\/plugins\/([a-z][a-z0-9-]{0,31})$/);
  if (req.method === 'PUT' && plugin)
    return withBody((body) => settings.setPlugin(plugin[1]!, body));
  if (req.method === 'DELETE' && plugin) return answer(() => settings.removePlugin(plugin[1]!));
  const pluginPart = path.match(
    /^\/settings\/plugins\/([a-z][a-z0-9-]{0,31})\/(config|binding|setup)$/,
  );
  if (pluginPart) {
    const [, id, part] = pluginPart as [string, string, string];
    if (req.method === 'PUT' && part === 'config')
      return withBody((body) => settings.setPluginConfig(id, body));
    if (req.method === 'POST' && part === 'binding')
      return answer(() => settings.openPluginBinding(id));
    if (req.method === 'DELETE' && part === 'binding')
      return answer(() => settings.removePluginBinding(id));
    if (req.method === 'POST' && part === 'setup')
      return answer(() => settings.startPluginSetup(id));
    if (req.method === 'DELETE' && part === 'setup')
      return answer(() => settings.cancelPluginSetup(id));
  }
  const grant = path.match(/^\/settings\/grants\/(\d{1,9})$/);
  if (req.method === 'DELETE' && grant) return answer(() => settings.revokeGrant(Number(grant[1])));
  const askRule = path.match(/^\/settings\/ask-rules\/(\d{1,9})$/);
  if (req.method === 'DELETE' && askRule)
    return answer(() => settings.revokeAskRule(Number(askRule[1])));
  return problem(res, 404, t('api.notFound'));
}

function deviceRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  devices: DevicesControl,
  thisDevice: string | undefined,
  dev?: { allowLocalAdmin?: boolean; devLocalOrigin?: string | undefined },
): void {
  const { answer } = createResponder(req, res, {
    domainError: (err) => (err instanceof SettingsError ? err : undefined),
  });
  if (req.method === 'GET' && path === '/devices') return answer(() => devices.view(thisDevice));
  if (req.method === 'POST' && path === '/devices/ssh' && dev?.allowLocalAdmin)
    return void readJson(req).then(
      (body) => answer(() => devices.issueSshDevice(body)),
      () => problem(res, 400, t('api.badBody')),
    );
  if (req.method === 'POST' && path === '/devices/pairing/local' && dev?.devLocalOrigin)
    return answer(() => devices.openLocalPairing(dev.devLocalOrigin!));
  if (req.method === 'POST' && path === '/devices/pairing') {
    const hasJson = (req.headers['content-type'] ?? '').startsWith('application/json');
    if (!hasJson) return answer(() => devices.openPairing());
    return void readJson(req).then(
      (body) => {
        const via = ((body ?? {}) as Record<string, unknown>)['via'];
        if (via !== undefined && via !== 'tailscale' && via !== 'cloudflare')
          return problem(res, 400, t('api.badBody'));
        return answer(() => devices.openPairing(via as ConnectorName | undefined));
      },
      () => problem(res, 400, t('api.badBody')),
    );
  }
  if (req.method === 'DELETE' && path === '/devices/pairing')
    return answer(() => devices.closePairing(thisDevice));
  if (req.method === 'POST' && path === '/devices/pairing/allow')
    return answer(() => devices.decide(true, thisDevice));
  if (req.method === 'POST' && path === '/devices/pairing/deny')
    return answer(() => devices.decide(false, thisDevice));
  const connection = path.match(/^\/devices\/connections\/([\w-]{1,32})$/);
  if (req.method === 'PUT' && connection)
    return void readJson(req).then(
      (body) => answer(() => devices.setConnection(connection[1]!, body, thisDevice)),
      () => problem(res, 400, t('api.badBody')),
    );
  const device = path.match(/^\/devices\/([\w-]{1,64})$/);
  if (req.method === 'DELETE' && device)
    return answer(() => devices.remove(device[1]!, thisDevice));
  return problem(res, 404, t('api.notFound'));
}

/** A best-effort client key for per-IP pairing rate limits. */
function clientKey(req: IncomingMessage): string {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim()) return cf.trim();
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0]!.trim();
  return req.socket.remoteAddress ?? 'unknown';
}

/** Pairing from the new device, which has no credential yet. */
function pairRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  devices: DevicesControl,
): void {
  if (req.method !== 'POST') return problem(res, 404, t('api.notFound'));
  const key = clientKey(req);
  void readJson(req).then(
    (body) => {
      try {
        if (path === '/pair') {
          const redeemed = devices.redeem(body, key);
          return redeemed ? json(res, redeemed) : problem(res, 400, t('devices.badLink'));
        }
        const result = devices.claim(body, key);
        if (result.status !== 'allowed' || !result.device || !result.token)
          return json(res, { status: result.status });
        // A browser keeps its credential where page scripts cannot read it.
        if (result.device.kind === 'browser')
          return json(res, { status: result.status, device: result.device }, 200, {
            'Set-Cookie': deviceCookie(result.token),
          });
        return json(res, result);
      } catch (err) {
        if (err instanceof TooManyTries) return problem(res, 429, t('devices.tooManyTries'));
        if (err instanceof UserError) return problem(res, 400, err.message);
        console.error(err);
        if (!res.headersSent) res.writeHead(500).end();
      }
    },
    () => problem(res, 400, t('api.badBody')),
  );
}

function contentDispositionAttachment(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii || 'download'}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

function assistantRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  query: URLSearchParams,
  assistant: MainAssistant,
): void {
  if (req.method === 'GET' && path === '/assistant') {
    const metaOnly = query.get('meta') === '1';
    const rawBefore = query.get('before');
    let before: number | undefined;
    if (rawBefore !== null && rawBefore !== '') {
      if (!/^\d+$/.test(rawBefore)) return problem(res, 400, t('api.badBody'));
      const parsed = Number(rawBefore);
      if (!Number.isSafeInteger(parsed) || parsed < 1) return problem(res, 400, t('api.badBody'));
      before = parsed;
    }
    const rawLimit = query.get('limit');
    let limit: number | undefined;
    if (rawLimit !== null && rawLimit !== '') {
      if (!/^\d+$/.test(rawLimit)) return problem(res, 400, t('api.badBody'));
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1) return problem(res, 400, t('api.badBody'));
      limit = Math.min(parsed, 200);
    }
    return json(
      res,
      assistant.view({
        metaOnly,
        ...(before !== undefined ? { before } : {}),
        ...(limit !== undefined ? { limit } : {}),
      }),
    );
  }
  if (req.method === 'POST' && path === '/assistant/stop') return json(res, assistant.stop());
  if (req.method === 'POST' && path === '/assistant/attachments') {
    const contentType = req.headers['content-type'] ?? '';
    const headerFilename = req.headers['x-filename'];
    const rawFilename =
      typeof headerFilename === 'string' ? headerFilename : (query.get('filename') ?? undefined);
    void readBinary(req, ATTACHMENT_MAX_BYTES)
      .then(
        (bytes) => {
          try {
            json(res, assistant.uploadAttachment(bytes, contentType, rawFilename));
          } catch (err) {
            if (err instanceof AssistantError) return problem(res, err.status, err.message);
            if (err instanceof UserError) return problem(res, 400, err.message);
            throw err;
          }
        },
        (err: unknown) => {
          const code = (err as { code?: string }).code;
          problem(
            res,
            400,
            code === 'TOO_LARGE' ? t('assistant.attachmentTooBig') : t('assistant.badAttachment'),
          );
        },
      )
      .catch((err: unknown) => {
        console.error(err);
        if (!res.headersSent) res.writeHead(500).end();
      });
    return;
  }
  const attachment = path.match(/^\/assistant\/attachments\/([\w-]{1,64})$/);
  if (req.method === 'GET' && attachment) {
    const found = assistant.readAttachment(attachment[1]!);
    if (!found) return problem(res, 404, t('api.notFound'));
    const headers: Record<string, string> = {
      'Content-Type': found.meta.mimeType,
      'Content-Length': String(found.bytes.length),
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    };
    if (!isImageAttachment(found.meta)) {
      headers['Content-Disposition'] = contentDispositionAttachment(
        found.meta.filename ?? found.meta.id,
      );
    }
    res.writeHead(200, headers).end(found.bytes);
    return;
  }
  if (req.method === 'POST' && path === '/assistant/messages') {
    void readJson(req, MESSAGE_BODY)
      .then(
        async (body) => {
          const { text, about, attachmentIds, refs } = (body ?? {}) as {
            text?: unknown;
            about?: unknown;
            attachmentIds?: unknown;
            refs?: unknown;
          };
          if (typeof text !== 'string') return problem(res, 400, t('assistant.badMessage'));
          let ids: string[] | undefined;
          if (attachmentIds !== undefined) {
            if (
              !Array.isArray(attachmentIds) ||
              !attachmentIds.every((item) => typeof item === 'string' && item.length <= 64)
            )
              return problem(res, 400, t('assistant.attachmentMissing'));
            if (attachmentIds.length > ATTACHMENTS_PER_MESSAGE)
              return problem(
                res,
                400,
                t('assistant.tooManyAttachments', { max: ATTACHMENTS_PER_MESSAGE }),
              );
            ids = attachmentIds as string[];
          }
          const ref = about as
            | {
                approvalId?: unknown;
                itemId?: unknown;
                taskId?: unknown;
                messageId?: unknown;
                report?: { routineId?: unknown; runId?: unknown } | null;
              }
            | undefined;
          const id = (value: unknown) =>
            value === undefined || (typeof value === 'string' && value.length <= 200);
          const msgId = (value: unknown) =>
            value === undefined ||
            (typeof value === 'number' && Number.isSafeInteger(value) && value > 0);
          if (
            about !== undefined &&
            (typeof about !== 'object' ||
              about === null ||
              !id(ref!.approvalId) ||
              !id(ref!.itemId) ||
              !id(ref!.taskId) ||
              !msgId(ref!.messageId) ||
              (ref!.report !== undefined &&
                (typeof ref!.report?.routineId !== 'string' ||
                  typeof ref!.report.runId !== 'string' ||
                  !id(ref!.report.routineId) ||
                  !id(ref!.report.runId))))
          )
            return problem(res, 400, t('assistant.badMessage'));
          const rawRefs = refs as
            { projectId?: unknown; repository?: unknown; skillIds?: unknown } | undefined;
          if (
            refs !== undefined &&
            (typeof refs !== 'object' ||
              refs === null ||
              Array.isArray(refs) ||
              !id(rawRefs!.projectId) ||
              !id(rawRefs!.repository) ||
              (rawRefs!.skillIds !== undefined &&
                (!Array.isArray(rawRefs!.skillIds) ||
                  !rawRefs!.skillIds.every((s) => typeof s === 'string' && s.length <= 64))))
          )
            return problem(res, 400, t('assistant.badMessage'));
          const parsedRefs =
            rawRefs &&
            (typeof rawRefs.projectId === 'string' ||
              typeof rawRefs.repository === 'string' ||
              (Array.isArray(rawRefs.skillIds) && rawRefs.skillIds.length > 0))
              ? {
                  ...(typeof rawRefs.projectId === 'string'
                    ? { projectId: rawRefs.projectId }
                    : {}),
                  ...(typeof rawRefs.repository === 'string'
                    ? { repository: rawRefs.repository }
                    : {}),
                  ...(Array.isArray(rawRefs.skillIds)
                    ? { skillIds: rawRefs.skillIds as string[] }
                    : {}),
                }
              : undefined;
          try {
            json(
              res,
              await assistant.send(
                text,
                ref && {
                  ...(typeof ref.approvalId === 'string' ? { approvalId: ref.approvalId } : {}),
                  ...(typeof ref.itemId === 'string' ? { itemId: ref.itemId } : {}),
                  ...(typeof ref.taskId === 'string' ? { taskId: ref.taskId } : {}),
                  ...(typeof ref.messageId === 'number' ? { messageId: ref.messageId } : {}),
                  ...(typeof ref.report?.routineId === 'string' &&
                  typeof ref.report.runId === 'string'
                    ? { report: { routineId: ref.report.routineId, runId: ref.report.runId } }
                    : {}),
                },
                ids,
                parsedRefs,
              ),
            );
          } catch (err) {
            if (err instanceof AssistantError) return problem(res, err.status, err.message);
            if (err instanceof UserError) return problem(res, 400, err.message);
            throw err;
          }
        },
        () => problem(res, 400, t('api.badBody')),
      )
      .catch((err: unknown) => {
        console.error(err);
        if (!res.headersSent) res.writeHead(500).end();
      });
    return;
  }
  return problem(res, 404, t('api.notFound'));
}

/** A non-negative integer seq, or undefined. */
function position(text: string): number | undefined {
  if (!/^\d{1,15}$/.test(text)) return undefined;
  return Number(text);
}

export function streamEvents(
  req: IncomingMessage,
  res: ServerResponse,
  ledger: Ledger,
  after: number,
  streams: Map<() => void, string | undefined>,
  device: string | undefined,
  {
    heartbeatMs,
    maxBufferBytes = SSE_MAX_BUFFERED_BYTES,
    assistant,
    tasks,
    draftDelta = false,
  }: {
    heartbeatMs: number;
    maxBufferBytes?: number;
    assistant?: MainAssistant;
    tasks?: TaskRunner;
    draftDelta?: boolean;
  },
): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    // no-transform: a proxy such as Cloudflare's edge must not compress, and so hold back, events.
    'Cache-Control': 'no-store, no-transform',
    'X-Content-Type-Options': 'nosniff',
  });
  let ended = false;
  let backpressured = false;
  let lastDraftText = '';
  let pendingDraft: ChatDraft | undefined;
  const lastTaskDraftTexts = new Map<string, string>();
  const pendingTaskDrafts = new Map<string, TaskDraft>();

  let unsubscribe: (() => void) | undefined;
  let unsubscribeDrafts: (() => void) | undefined;
  let unsubscribeTaskDrafts: (() => void) | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  const isStalled = () => res.writableLength + (res.socket?.writableLength ?? 0) >= maxBufferBytes;

  const closeStream = (destroy: boolean) => {
    if (ended) return;
    ended = true;
    unsubscribe?.();
    unsubscribeDrafts?.();
    unsubscribeTaskDrafts?.();
    if (heartbeat) clearInterval(heartbeat);
    res.off('drain', onDrain);
    res.off('error', end);
    res.off('close', end);
    req.off('close', end);
    streams.delete(end);
    pendingDraft = undefined;
    pendingTaskDrafts.clear();
    if (destroy) {
      if (!res.destroyed) res.destroy();
    } else if (!res.destroyed && !res.writableEnded) {
      res.end();
    }
  };
  const end = () => closeStream(false);

  /**
   * Write one SSE frame with backpressure awareness. Durable events destroy stalled sockets
   * that exceed `maxBufferBytes` immediately (reclaiming buffered RAM and triggering EventSource
   * reconnect via `Last-Event-ID`); ephemeral frames (drafts/pings) coalesce or drop.
   */
  const write = (chunk: string, durable = true): boolean => {
    if (ended || res.destroyed || res.writableEnded) return false;
    if (isStalled()) {
      if (durable) closeStream(true);
      return false;
    }
    const ok = res.write(chunk);
    if (!ok) backpressured = true;
    return ok;
  };

  const writeDraft = (draft: ChatDraft): void => {
    if (ended || res.destroyed || res.writableEnded) return;
    if (backpressured || res.writableNeedDrain || isStalled()) {
      // Coalesce ephemeral streaming tokens while socket is backpressured; reset delta baseline
      // so the post-drain flush delivers a clean full snapshot without gaps.
      pendingDraft = draft;
      lastDraftText = '';
      return;
    }
    let payload = draft;
    if (draftDelta) {
      if (lastDraftText.length > 0 && draft.text.startsWith(lastDraftText)) {
        const added = draft.text.slice(lastDraftText.length);
        lastDraftText = draft.text;
        const { text: _full, ...rest } = draft;
        payload = { text: '', delta: added, ...rest };
      } else {
        lastDraftText = draft.text;
      }
    }
    write(`event: draft\ndata: ${JSON.stringify(payload)}\n\n`, false);
  };

  const writeTaskDraft = (draft: TaskDraft): void => {
    if (ended || res.destroyed || res.writableEnded) return;
    const key = `${draft.taskId}:${draft.itemId}`;
    if (backpressured || res.writableNeedDrain || isStalled()) {
      pendingTaskDrafts.set(key, draft);
      lastTaskDraftTexts.delete(key);
      return;
    }
    let payload = draft;
    if (draft.done) {
      lastTaskDraftTexts.delete(key);
    } else if (draftDelta) {
      const prev = lastTaskDraftTexts.get(key) ?? '';
      if (prev.length > 0 && draft.text.startsWith(prev)) {
        const added = draft.text.slice(prev.length);
        if (added.length === 0) return;
        lastTaskDraftTexts.set(key, draft.text);
        const { text: _full, ...rest } = draft;
        payload = { text: '', delta: added, ...rest };
      } else {
        lastTaskDraftTexts.set(key, draft.text);
      }
    }
    write(`event: task.draft\ndata: ${JSON.stringify(payload)}\n\n`, false);
  };

  const onDrain = () => {
    if (ended) return;
    backpressured = false;
    if (pendingDraft) {
      const next = pendingDraft;
      pendingDraft = undefined;
      writeDraft(next);
    }
    if (!backpressured && pendingTaskDrafts.size > 0) {
      for (const [key, next] of [...pendingTaskDrafts.entries()]) {
        pendingTaskDrafts.delete(key);
        writeTaskDraft(next);
        if (backpressured || ended) break;
      }
    }
  };

  res.on('drain', onDrain);
  res.on('error', end);
  res.on('close', end);
  req.on('close', end);
  streams.set(end, device);

  write('retry: 2000\n\n');
  // If old events were pruned past what the client last saw, tell it to resync full state.
  const oldest = ledger.events.oldest();
  if (after > 0 && oldest !== undefined && after < oldest - 1) write('event: reset\ndata: {}\n\n');
  let last = after;
  const send = (event: Event) => {
    if (ended || event.seq <= last) return;
    last = event.seq;
    write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`, true);
  };
  // Subscribing and reading the backlog happen in one turn of the event loop, and listeners only
  // hear committed events, so nothing falls between the two and nothing is sent twice.
  unsubscribe = ledger.events.subscribe(send);
  for (
    let page = ledger.events.after(last);
    !ended && page.length > 0;
    page = ledger.events.after(last)
  ) {
    page.forEach(send);
  }
  if (ended) return;
  // The reply so far, while it streams: named `draft`, with no id, so it is never replayed.
  // When the client negotiates `?draft=delta`, pure extensions send only the appended suffix so
  // high-frequency streaming stays tiny even on long replies.
  unsubscribeDrafts = assistant?.subscribeDrafts(writeDraft);
  unsubscribeTaskDrafts = tasks?.subscribeTaskDrafts(writeTaskDraft);
  heartbeat = setInterval(() => {
    if (backpressured || res.writableNeedDrain || isStalled()) return;
    write(': keep-alive\nevent: ping\ndata: {}\n\n', false);
  }, heartbeatMs);
}

function json(
  res: ServerResponse,
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): void {
  sendCompressible(
    res,
    status,
    {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    },
    Buffer.from(JSON.stringify(body)),
  );
}

/** The status is the response's own; the body carries only the message. */
function taskRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  query: URLSearchParams,
  ledger: Ledger,
  tasks: TaskRunner,
  assistant?: MainAssistant,
  repoTasks?: RepoTasks,
): void {
  if (req.method === 'GET' && path === '/tasks')
    return json(res, ledger.tasks.list().map(publicTask));
  if (req.method === 'POST' && path === '/tasks') {
    void readJson(req, MESSAGE_BODY)
      .then(
        (body) => {
          const input = (body ?? {}) as Record<string, unknown>;
          const field = (name: string, max: number) => {
            const value = input[name];
            return typeof value === 'string' && value.trim() && value.length <= max
              ? value.trim()
              : undefined;
          };
          const title = field('title', 200);
          const goal = field('goal', 20_000);
          const repository =
            input['repository'] === undefined ? undefined : field('repository', 1000);
          const base = input['base'] === undefined ? undefined : field('base', 200);
          const runtime = input['runtime'] === undefined ? undefined : field('runtime', 64);
          const model = input['model'] === undefined ? undefined : field('model', 200);
          const thinking = input['thinking'] === undefined ? undefined : field('thinking', 64);
          const project = input['project'] === undefined ? undefined : field('project', 120);
          const rawRepos = input['repositories'];
          let parsedRepos: { repo: string; readonly?: boolean }[] | undefined;
          if (rawRepos !== undefined) {
            if (!Array.isArray(rawRepos) || rawRepos.length > 20) {
              return problem(res, 400, t('task.badInput'));
            }
            parsedRepos = [];
            for (const entry of rawRepos) {
              if (!entry || typeof entry !== 'object') {
                return problem(res, 400, t('task.badInput'));
              }
              const rec = entry as Record<string, unknown>;
              const name =
                typeof rec['name'] === 'string' && rec['name'].trim()
                  ? rec['name'].trim()
                  : undefined;
              const access = rec['access'];
              if (!name || (access !== 'write' && access !== 'readonly')) {
                return problem(res, 400, t('task.badInput'));
              }
              parsedRepos.push({ repo: name, readonly: access === 'readonly' });
            }
          }
          const rawAttIds = input['attachmentIds'];
          const taskAttachments: TaskAttachmentInput[] = [];
          if (rawAttIds !== undefined) {
            if (
              !Array.isArray(rawAttIds) ||
              !rawAttIds.every((item) => typeof item === 'string' && item.length <= 64)
            )
              return problem(res, 400, t('assistant.attachmentMissing'));
            const uniqueIds = [...new Set(rawAttIds.map((item) => item.trim()).filter(Boolean))];
            if (uniqueIds.length > ATTACHMENTS_PER_MESSAGE)
              return problem(
                res,
                400,
                t('assistant.tooManyAttachments', { max: ATTACHMENTS_PER_MESSAGE }),
              );
            for (const attId of uniqueIds) {
              const found = assistant?.readAttachment(attId);
              if (!found) return problem(res, 400, t('assistant.attachmentMissing'));
              taskAttachments.push({
                meta: found.meta,
                ...(found.meta.kind ? { kind: found.meta.kind } : {}),
                ...(found.meta.filename ? { filename: found.meta.filename } : {}),
                mimeType: found.meta.mimeType,
                bytes: found.bytes,
              });
            }
          }
          if (
            !title ||
            !goal ||
            (input['repository'] !== undefined && !repository) ||
            (input['base'] !== undefined && (!base || !repository)) ||
            (input['runtime'] !== undefined && !runtime) ||
            (input['model'] !== undefined && !model) ||
            (input['thinking'] !== undefined && !thinking) ||
            (input['project'] !== undefined && !project)
          )
            return problem(res, 400, t('task.badInput'));
          try {
            const origin = { kind: 'manual' as const, label: t('task.session.originManual') };
            let created;
            if (project || (parsedRepos && parsedRepos.length > 0)) {
              const resolved = resolveRepoSet(ledger, project, parsedRepos);
              if (!resolved || resolved.repos.length === 0) {
                throw new UserError(t('task.session.noAvailableTarget'));
              }
              if (!repoTasks && resolved.repos.some((r) => r.source === 'provider')) {
                throw new UserError(t('repo.noProvider'));
              }
              created = repoTasks
                ? repoTasks.startMulti({
                    title,
                    goal,
                    intent: goal,
                    origin,
                    ...(resolved.project ? { project: resolved.project } : {}),
                    repos: resolved.repos,
                    ...(runtime ? { runtime } : {}),
                    ...(model ? { model } : {}),
                    ...(thinking ? { thinking } : {}),
                    ...(taskAttachments.length > 0 ? { attachments: taskAttachments } : {}),
                  })
                : tasks.start({
                    title,
                    goal,
                    intent: goal,
                    origin,
                    ...(resolved.project ? { project: resolved.project } : {}),
                    repos: resolved.repos,
                    ...(runtime ? { runtime } : {}),
                    ...(model ? { model } : {}),
                    ...(thinking ? { thinking } : {}),
                    ...(taskAttachments.length > 0 ? { attachments: taskAttachments } : {}),
                  });
            } else if (repository) {
              const localMount = ledger.mounts.get(repository);
              if (localMount && localMount.mode === 'read-write') {
                created = tasks.start({
                  title,
                  goal,
                  intent: goal,
                  origin,
                  mount: ledger.mounts.resolveForWorker(localMount.alias),
                  ...(runtime ? { runtime } : {}),
                  ...(model ? { model } : {}),
                  ...(thinking ? { thinking } : {}),
                  ...(taskAttachments.length > 0 ? { attachments: taskAttachments } : {}),
                });
              } else if (localMount) {
                if (!localMount.available) {
                  throw new UserError(t('mounts.unavailable', { alias: localMount.alias }));
                }
                created = tasks.start({
                  title,
                  goal,
                  intent: goal,
                  origin,
                  repository: localMount.path,
                  repoName: localMount.alias,
                  ...(base ? { base } : {}),
                  ...(runtime ? { runtime } : {}),
                  ...(model ? { model } : {}),
                  ...(thinking ? { thinking } : {}),
                  ...(taskAttachments.length > 0 ? { attachments: taskAttachments } : {}),
                });
              } else if (
                REPOSITORY.test(repository) &&
                !repository.includes('..') &&
                !existsSync(repository)
              ) {
                if (!repoTasks) throw new UserError(t('repo.noProvider'));
                created = repoTasks.start({
                  title,
                  goal,
                  intent: goal,
                  origin,
                  repository,
                  ...(runtime ? { runtime } : {}),
                  ...(model ? { model } : {}),
                  ...(thinking ? { thinking } : {}),
                  ...(taskAttachments.length > 0 ? { attachments: taskAttachments } : {}),
                });
              } else {
                created = tasks.start({
                  title,
                  goal,
                  intent: goal,
                  origin,
                  repository,
                  ...(base ? { base } : {}),
                  ...(runtime ? { runtime } : {}),
                  ...(model ? { model } : {}),
                  ...(thinking ? { thinking } : {}),
                  ...(taskAttachments.length > 0 ? { attachments: taskAttachments } : {}),
                });
              }
            } else {
              created = tasks.start({
                title,
                goal,
                intent: goal,
                origin,
                ...(runtime ? { runtime } : {}),
                ...(model ? { model } : {}),
                ...(thinking ? { thinking } : {}),
                ...(taskAttachments.length > 0 ? { attachments: taskAttachments } : {}),
              });
            }
            const auditId = ledger.audit.record({
              taskId: created.id,
              actor: 'user',
              tool: 'task.start',
              effect: 'local-write',
              what: t('task.session.auditDirectStart', { title: created.title }),
              target: created.repoName ?? created.project ?? created.title,
              decision: 'allowed',
              decidedBy: 'user',
            });
            ledger.audit.settle(auditId, 'done');
            json(res, publicTask(created));
          } catch (err) {
            if (!(err instanceof UserError)) throw err;
            problem(res, 400, err.message);
          }
        },
        () => problem(res, 400, t('api.badBody')),
      )
      .catch((err: unknown) => {
        console.error(err);
        if (!res.headersSent) res.writeHead(500).end();
      });
    return;
  }
  const queueMatch = path.match(/^\/tasks\/([\w-]{1,64})\/queue\/([\w-]{1,64})(\/promote)?$/);
  if (queueMatch) {
    const [, id, queueId, promote] = queueMatch as [string, string, string, string | undefined];
    const task = ledger.tasks.get(id);
    if (!task) return problem(res, 404, t('task.notFound'));
    try {
      if (req.method === 'POST' && promote)
        return json(res, publicTask(tasks.promoteQueued(id, queueId)));
      if (req.method === 'DELETE' && !promote)
        return json(res, publicTask(tasks.cancelQueued(id, queueId)));
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      return problem(res, 404, err.message);
    }
    return problem(res, 404, t('api.notFound'));
  }
  const match = path.match(
    /^\/tasks\/([\w-]{1,64})(\/steps|\/turns|\/diff|\/files|\/file|\/download|\/archive|\/image|\/stop|\/resume|\/instruct|\/push|\/pr|\/clean|\/next)?$/,
  );
  if (!match) return problem(res, 404, t('api.notFound'));
  const [, id, action] = match as [string, string, string | undefined];
  const task = ledger.tasks.get(id);
  if (!task) return problem(res, 404, t('task.notFound'));
  if (req.method === 'GET' && !action) return json(res, publicTask(task));
  if (req.method === 'GET' && action === '/steps') {
    const text = query.get('limit');
    const limit = text === null ? undefined : position(text);
    if (text !== null && !limit) return problem(res, 400, t('api.badLimit'));
    return json(
      res,
      ledger.tasks.steps(id, {
        ...(limit === undefined ? {} : { limit }),
        prose: query.get('prose') !== 'false',
      }),
    );
  }
  if (req.method === 'GET' && action === '/turns') return json(res, ledger.tasks.turns(id));
  if (req.method === 'GET' && action === '/diff' && isMultiRepo(task)) {
    if (!task.workspace || !existsSync(task.workspace)) return json(res, { stat: '', patch: '' });
    void reposDiff(task.workspace, task.repos)
      .then((diff) => json(res, diff))
      .catch((err: unknown) => {
        console.error(err);
        if (!res.headersSent) res.writeHead(500).end();
      });
    return;
  }
  if (req.method === 'GET' && action === '/diff') {
    if (!task.workspace || !task.baseCommit || !existsSync(task.workspace))
      return json(res, { stat: '', patch: '' });
    void workspaceDiff(task.workspace, task.baseCommit)
      .then((diff) => json(res, diff))
      .catch((err: unknown) => {
        console.error(err);
        if (!res.headersSent) res.writeHead(500).end();
      });
    return;
  }
  if (req.method === 'GET' && action === '/files') {
    if (!task.workspace || !existsSync(task.workspace)) return json(res, []);
    if (isMultiRepo(task) || (task.repositoryPath && task.baseCommit)) {
      void (
        isMultiRepo(task)
          ? listChangedReposFiles(task.workspace, task.repos)
          : listChangedWorkspaceFiles(task.workspace, task.baseCommit!)
      )
        .then((paths) => {
          const out = paths.flatMap((rel) => {
            try {
              const abs = join(task.workspace!, rel);
              const stat = statSync(abs);
              return stat.isFile() ? [{ path: rel, size: stat.size }] : [];
            } catch {
              return [];
            }
          });
          json(res, out);
        })
        .catch(() => {
          if (!res.headersSent) json(res, []);
        });
      return;
    }
    return json(res, listWorkspaceFiles(task.workspace));
  }
  if (req.method === 'GET' && action === '/file') {
    const filePath = query.get('path') ?? '';
    if (!task.workspace || !existsSync(task.workspace))
      return problem(res, 404, t('task.filesNotFound'));
    try {
      return json(res, readWorkspaceFile(task.workspace, filePath));
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      return problem(res, err.message === t('task.filesNotFound') ? 404 : 400, err.message);
    }
  }
  if (req.method === 'GET' && action === '/download') {
    const filePath = query.get('path') ?? '';
    if (!task.workspace || !existsSync(task.workspace))
      return problem(res, 404, t('task.filesNotFound'));
    try {
      const file = readWorkspaceFileRaw(task.workspace, filePath);
      res
        .writeHead(200, {
          'Content-Type': file.mimeType,
          'Content-Length': String(file.bytes.length),
          'Content-Disposition': contentDispositionAttachment(file.filename),
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'Cache-Control': 'no-store',
        })
        .end(file.bytes);
      return;
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      return problem(res, err.message === t('task.filesNotFound') ? 404 : 400, err.message);
    }
  }
  if (req.method === 'GET' && action === '/archive') {
    let members;
    try {
      members = standaloneArchive(task);
    } catch (err) {
      console.error(err);
    }
    if (!members) return problem(res, 404, t('task.filesNotFound'));
    res.writeHead(200, {
      'Content-Type': 'application/gzip',
      'Content-Disposition': contentDispositionAttachment(`${archiveName(task.title)}.tar.gz`),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'no-store',
    });
    // A file that changes while it is read breaks the connection, so the download fails visibly.
    void pipeline(Readable.from(tarChunks(members)), createGzip(), res).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error(err);
    });
    return;
  }
  if (req.method === 'GET' && action === '/image') {
    const filePath = query.get('path') ?? '';
    if (!task.workspace || !existsSync(task.workspace))
      return problem(res, 404, t('task.filesNotFound'));
    try {
      const img = readWorkspaceImage(task.workspace, filePath);
      res
        .writeHead(200, {
          'Content-Type': img.mimeType,
          'Content-Length': String(img.bytes.length),
          'Content-Disposition': 'inline',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'Cache-Control': 'private, max-age=60',
        })
        .end(img.bytes);
      return;
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      return problem(res, err.message === t('task.filesNotFound') ? 404 : 400, err.message);
    }
  }
  if (req.method === 'POST' && action === '/instruct') {
    void readJson(req, MESSAGE_BODY)
      .then(
        (body) => {
          const parsed = (body ?? {}) as {
            text?: unknown;
            mode?: unknown;
            freshSession?: unknown;
            attachmentIds?: unknown;
            model?: unknown;
            thinking?: unknown;
            handover?: unknown;
            runtime?: unknown;
          };
          const text = parsed.text;
          const mode = parsed.mode;
          const handover = parsed.handover;
          const runtime = parsed.runtime;
          const freshSession = parsed.freshSession;
          const attachmentIds = parsed.attachmentIds;
          const model = parsed.model;
          const thinking = parsed.thinking;
          if (text !== undefined && typeof text !== 'string')
            return problem(res, 400, t('task.instructionEmpty'));
          if (mode !== undefined && mode !== 'queue' && mode !== 'interrupt')
            return problem(res, 400, t('api.badBody'));
          if (freshSession !== undefined && typeof freshSession !== 'boolean')
            return problem(res, 400, t('api.badBody'));
          if (handover !== undefined && typeof handover !== 'boolean')
            return problem(res, 400, t('api.badBody'));
          if (runtime !== undefined && (typeof runtime !== 'string' || runtime.length > 64))
            return problem(res, 400, t('api.badBody'));
          if (model !== undefined && (typeof model !== 'string' || model.length > 200))
            return problem(res, 400, t('api.badBody'));
          if (thinking !== undefined && (typeof thinking !== 'string' || thinking.length > 64))
            return problem(res, 400, t('api.badBody'));
          const taskAttachments: TaskAttachmentInput[] = [];
          if (attachmentIds !== undefined) {
            if (
              !Array.isArray(attachmentIds) ||
              !attachmentIds.every((item) => typeof item === 'string' && item.length <= 64)
            )
              return problem(res, 400, t('assistant.attachmentMissing'));
            const uniqueIds = [
              ...new Set(attachmentIds.map((item) => item.trim()).filter(Boolean)),
            ];
            if (uniqueIds.length > ATTACHMENTS_PER_MESSAGE)
              return problem(
                res,
                400,
                t('assistant.tooManyAttachments', { max: ATTACHMENTS_PER_MESSAGE }),
              );
            for (const attId of uniqueIds) {
              const found = assistant?.readAttachment(attId);
              if (!found) return problem(res, 400, t('assistant.attachmentMissing'));
              taskAttachments.push({
                meta: found.meta,
                ...(found.meta.kind ? { kind: found.meta.kind } : {}),
                ...(found.meta.filename ? { filename: found.meta.filename } : {}),
                mimeType: found.meta.mimeType,
                bytes: found.bytes,
              });
            }
          }
          const instructOptions =
            freshSession === undefined &&
            taskAttachments.length === 0 &&
            model === undefined &&
            thinking === undefined &&
            handover === undefined &&
            runtime === undefined
              ? undefined
              : {
                  ...(handover ? { handover } : {}),
                  ...(runtime !== undefined ? { runtime } : {}),
                  ...(freshSession !== undefined ? { freshSession } : {}),
                  ...(taskAttachments.length > 0 ? { attachments: taskAttachments } : {}),
                  ...(model !== undefined ? { model } : {}),
                  ...(thinking !== undefined ? { thinking } : {}),
                };
          try {
            json(res, publicTask(tasks.instruct(id, text, mode ?? 'queue', instructOptions)));
          } catch (err) {
            if (!(err instanceof UserError)) throw err;
            problem(res, 409, err.message);
          }
        },
        () => problem(res, 400, t('api.badBody')),
      )
      .catch((err: unknown) => {
        console.error(err);
        if (!res.headersSent) res.writeHead(500).end();
      });
    return;
  }
  if (req.method === 'POST' && action === '/stop') {
    try {
      return json(res, publicTask(tasks.stop(id)!));
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      return problem(res, 409, err.message);
    }
  }
  if (req.method === 'POST' && action === '/resume') {
    try {
      return json(res, publicTask(tasks.resume(id)));
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      return problem(res, 409, err.message);
    }
  }
  if (req.method === 'POST' && action === '/push') {
    void tasks
      .push(id)
      .then((updated) => json(res, publicTask(updated)))
      .catch((err: unknown) => {
        if (err instanceof UserError) return problem(res, 409, err.message);
        console.error(err);
        if (!res.headersSent) res.writeHead(500).end();
      });
    return;
  }
  if (req.method === 'POST' && action === '/pr') {
    void readJson(req, MESSAGE_BODY)
      .catch(() => ({}))
      .then(async (body) => {
        const input = (body ?? {}) as { title?: unknown; body?: unknown; draft?: unknown };
        try {
          const updated = await tasks.createPr(id, {
            ...(typeof input.title === 'string' ? { title: input.title } : {}),
            ...(typeof input.body === 'string' ? { body: input.body } : {}),
            ...(input.draft === true ? { draft: true } : {}),
          });
          json(res, publicTask(updated));
        } catch (err) {
          if (err instanceof UserError) return problem(res, 409, err.message);
          throw err;
        }
      })
      .catch((err: unknown) => {
        console.error(err);
        if (!res.headersSent) res.writeHead(500).end();
      });
    return;
  }
  if (req.method === 'POST' && action === '/next') {
    void readJson(req, MESSAGE_BODY)
      .then(async (body) => {
        const input = (body ?? {}) as Record<string, unknown>;
        const kind = input['kind'];
        if (
          kind !== 'action' &&
          kind !== 'settle' &&
          kind !== 'discard' &&
          kind !== 'watch' &&
          kind !== 'cross-review'
        ) {
          return problem(res, 400, t('task.closure.badRequest'));
        }
        const rawWatch =
          input['watch'] && typeof input['watch'] === 'object'
            ? (input['watch'] as Record<string, unknown>)
            : undefined;
        try {
          const updated = await tasks.advanceNext(id, {
            kind,
            ...(typeof input['actionId'] === 'string' ? { actionId: input['actionId'] } : {}),
            ...(typeof input['editedInstruction'] === 'string'
              ? { editedInstruction: input['editedInstruction'] }
              : {}),
            ...(typeof input['runtime'] === 'string' ? { runtime: input['runtime'] } : {}),
            ...(rawWatch &&
            (rawWatch['kind'] === 'event-source' || rawWatch['kind'] === 'routine-check') &&
            typeof rawWatch['summary'] === 'string'
              ? {
                  watch: {
                    kind: rawWatch['kind'],
                    summary: rawWatch['summary'],
                    ...(typeof rawWatch['detail'] === 'string'
                      ? { detail: rawWatch['detail'] }
                      : {}),
                    ...(typeof rawWatch['url'] === 'string' ? { url: rawWatch['url'] } : {}),
                    ...(typeof rawWatch['routineId'] === 'string'
                      ? { routineId: rawWatch['routineId'] }
                      : {}),
                  },
                }
              : {}),
          });
          json(res, publicTask(updated));
        } catch (err) {
          if (err instanceof UserError) return problem(res, 409, err.message);
          throw err;
        }
      })
      .catch((err: unknown) => {
        if (err instanceof SyntaxError) return problem(res, 400, t('api.badBody'));
        console.error(err);
        if (!res.headersSent) res.writeHead(500).end();
      });
    return;
  }
  if (req.method === 'POST' && action === '/clean') {
    void tasks
      .cleanWorkspace(id)
      .then((updated) => json(res, publicTask(updated)))
      .catch((err: unknown) => {
        if (err instanceof UserError) return problem(res, 409, err.message);
        console.error(err);
        // Always say something the task page can show next to the cleanup button.
        if (!res.headersSent) problem(res, 500, t('task.workspaceCleanFailed'));
      });
    return;
  }
  return problem(res, 404, t('api.notFound'));
}

const ANSWERS: readonly ApprovalAnswer[] = ['once', 'task', 'always', 'deny', 'revise'];
const MAX_BODY = 4096;

/** A small JSON body; rejects anything larger or not JSON. */
function readJson(req: IncomingMessage, max = MAX_BODY): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (!(req.headers['content-type'] ?? '').startsWith('application/json'))
      return reject(new Error('not json'));
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) {
        reject(new Error('too large'));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(err as Error);
      }
    });
    req.on('error', reject);
  });
}

/** Raw binary body up to `max` bytes; rejects with `code: 'TOO_LARGE'` when exceeded. */
function readBinary(req: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > max) {
      reject(Object.assign(new Error('too large'), { code: 'TOO_LARGE' }));
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk: Buffer) => {
      if (failed) return;
      size += chunk.length;
      if (size > max) {
        failed = true;
        reject(Object.assign(new Error('too large'), { code: 'TOO_LARGE' }));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (!failed) {
        failed = true;
        reject(err);
      }
    });
  });
}

function problem(
  res: ServerResponse,
  status: 400 | 401 | 404 | 409 | 429 | 500,
  message: string,
): void {
  json(res, { message } satisfies Problem, status);
}
