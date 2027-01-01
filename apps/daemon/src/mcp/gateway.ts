// Per-task loopback MCP Gateway (PRODUCT 7): exposes Quokka's enabled plugin/MCP tools and
// unified read-only skill tools to external workers (ACP, Codex, pi) over a single local
// Streamable HTTP MCP endpoint (`/mcp`).
//
// Security invariants:
// 1. Loopback-only: never reachable through remote proxies (Tailscale / Cloudflare).
// 2. Ephemeral per-task bearer token: valid only for the lifetime of one task turn and revoked
//    immediately in `finally` (equivalent to a ticket-ended guard).
// 3. Credentials stay in Quokka Daemon (`secrets/`): workers never see upstream OAuth/API tokens.
// 4. Every plugin tool call goes through `ApprovalGate` with the task's `taskId` and `runtime`
//    and settles into the unified `Audit` trail, respecting `confirmFloor` and MCP `toolAccess`.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { t } from '@quokka/strings';
import type { ApprovalGate } from '../approvals/gate.ts';
import type { PluginHost } from '../plugins/host.ts';
import type { SkillRegistry } from '../skills/store.ts';

export const MCP_GATEWAY_PATH = '/mcp';
export const MCP_GATEWAY_NAME = 'quokka';
const PROTOCOL_VERSION = '2025-03-26';
const MAX_RPC_BODY = 256 * 1024;

export interface GatewayTaskGrant {
  taskId: string;
  runtime: string;
  watched: boolean;
  signal: AbortSignal;
  /**
   * CaMeL capability tier for this MCP token (ARCHITECTURE 8 & 10):
   * `'read-only'` mechanically refuses any plugin tool whose planned op is not `read-only`
   * before reaching `ApprovalGate` (used for unattended Track B preparation).
   */
  capability?: 'standard' | 'read-only';
  onAsk?: (what: string) => void;
  onAskEnd?: () => void;
  onDeny?: (reason: 'denied' | 'expired' | 'blocked') => void;
  /** Tools that belong to this turn only. They go through the approval gate by themselves. */
  own?: readonly GatewayOwnTool[];
  /** Optional trace correlation from the enclosing `worker.turn` span. */
  traceId?: string;
  parentSpanId?: string;
  turnNum?: number;
}

export interface GatewayOwnTool {
  descriptor: GatewayToolDescriptor;
  /** The answer for the agent; throws when the call cannot be carried out. */
  call: (args: Record<string, unknown>) => Promise<string>;
}

export interface GatewayToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface WorkerMcpGatewayInfo {
  name: string;
  url: string;
  token: string;
  tools: GatewayToolDescriptor[];
}

export interface McpGatewayOptions {
  plugins: PluginHost;
  gate: ApprovalGate;
  skills?: SkillRegistry;
  /** Returns the local daemon origin (e.g. `http://127.0.0.1:4747`) once listening. */
  localOrigin: () => string | undefined;
  /** Optional local trace recorder for `mcp.gateway` spans. */
  trace?: import('../platform/trace.ts').TraceRecorder;
}

interface ActiveGrant extends GatewayTaskGrant {
  tokenBuf: Buffer;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res
    .writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    .end(JSON.stringify(body));
}

function readRpcBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_RPC_BODY) {
        reject(new Error('request body too large'));
        req.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function serializeToolResult(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return 'ok';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

const LIST_SKILLS_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {},
  additionalProperties: false,
};

const READ_SKILL_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Skill id from quokka_list_skills.' },
    file: {
      type: 'string',
      description: 'Optional relative reference file inside the skill directory.',
    },
  },
  required: ['id'],
  additionalProperties: false,
};

export class QuokkaMcpGateway {
  private readonly plugins: PluginHost;
  private readonly gate: ApprovalGate;
  private readonly skills: SkillRegistry | undefined;
  private readonly localOrigin: () => string | undefined;
  private readonly trace: import('../platform/trace.ts').TraceRecorder | undefined;
  private readonly grants = new Map<string, ActiveGrant>();

  constructor(options: McpGatewayOptions) {
    this.plugins = options.plugins;
    this.gate = options.gate;
    this.skills = options.skills;
    this.localOrigin = options.localOrigin;
    this.trace = options.trace;
  }

  /**
   * Issue a short-lived per-task MCP gateway token and return the descriptor for worker injection.
   * Returns undefined if the local HTTP server is not listening yet.
   */
  grantTask(grant: GatewayTaskGrant): (WorkerMcpGatewayInfo & { revoke: () => void }) | undefined {
    const origin = this.localOrigin();
    if (!origin) return undefined;
    const token = randomBytes(32).toString('base64url');
    this.grants.set(token, { ...grant, tokenBuf: Buffer.from(token) });
    const revoke = () => {
      this.grants.delete(token);
    };
    const onAbort = () => revoke();
    if (grant.signal.aborted) {
      revoke();
    } else {
      grant.signal.addEventListener('abort', onAbort, { once: true });
    }
    return {
      name: MCP_GATEWAY_NAME,
      url: `${origin}${MCP_GATEWAY_PATH}`,
      token,
      tools: this.listTools(grant),
      revoke: () => {
        grant.signal.removeEventListener('abort', onAbort);
        revoke();
      },
    };
  }

  /** Revoke all active task tokens (called on daemon shutdown). */
  close(): void {
    this.grants.clear();
  }

  /** Current MCP tool descriptors exposed to workers (enabled plugins + read-only skills). */
  listTools(grant?: GatewayTaskGrant): GatewayToolDescriptor[] {
    const out: GatewayToolDescriptor[] = (grant?.own ?? []).map((one) => one.descriptor);
    for (const { tool } of this.plugins.tools()) {
      out.push({
        name: tool.name,
        description: tool.description,
        inputSchema: (tool.parameters && typeof tool.parameters === 'object'
          ? tool.parameters
          : { type: 'object', properties: {} }) as Record<string, unknown>,
      });
    }
    if (this.skills) {
      out.push(
        {
          name: 'quokka_list_skills',
          description:
            'List enabled Quokka skills available to this task (id, name, description, files). Read-only.',
          inputSchema: LIST_SKILLS_SCHEMA,
        },
        {
          name: 'quokka_read_skill',
          description:
            'Read an enabled Quokka skill’s SKILL.md instructions or one relative reference file. Read-only.',
          inputSchema: READ_SKILL_SCHEMA,
        },
      );
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }

  private authenticate(req: IncomingMessage): ActiveGrant | undefined {
    const auth = req.headers.authorization;
    if (!auth?.startsWith('Bearer ')) return undefined;
    const presented = Buffer.from(auth.slice(7).trim());
    for (const grant of this.grants.values()) {
      if (
        presented.length === grant.tokenBuf.length &&
        timingSafeEqual(presented, grant.tokenBuf)
      ) {
        return grant.signal.aborted ? undefined : grant;
      }
    }
    return undefined;
  }

  /** Execute one MCP tool call under the task's grant and ApprovalGate. */
  async callTool(
    grant: GatewayTaskGrant,
    name: string,
    rawArgs: Record<string, unknown>,
  ): Promise<{ content: { type: 'text'; text: string }[]; isError?: boolean }> {
    const span = this.trace?.startSpan({
      kind: 'mcp.gateway',
      name,
      ...(grant.traceId ? { traceId: grant.traceId } : {}),
      ...(grant.parentSpanId ? { parentSpanId: grant.parentSpanId } : {}),
      refs: {
        taskId: grant.taskId,
        ...(grant.turnNum !== undefined ? { turnNum: grant.turnNum } : {}),
      },
      meta: {
        tool: name,
        runtime: grant.runtime,
        capability: grant.capability ?? 'standard',
      },
    });
    const run = async (): Promise<{
      content: { type: 'text'; text: string }[];
      isError?: boolean;
    }> => {
      const own = grant.own?.find((one) => one.descriptor.name === name);
      if (own) {
        try {
          return { content: [{ type: 'text', text: await own.call(rawArgs) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: (err as Error).message }], isError: true };
        }
      }
      if (name === 'quokka_list_skills' && this.skills) {
        const enabled = this.skills.list().filter((s) => s.enabled);
        return { content: [{ type: 'text', text: serializeToolResult(enabled) }] };
      }
      if (name === 'quokka_read_skill' && this.skills) {
        const id = typeof rawArgs['id'] === 'string' ? rawArgs['id'].trim() : '';
        const file = typeof rawArgs['file'] === 'string' ? rawArgs['file'].trim() : '';
        if (!id) {
          return {
            content: [{ type: 'text', text: 'Missing required argument: id' }],
            isError: true,
          };
        }
        const detail = this.skills.get(id);
        if (!detail || !detail.enabled) {
          return {
            content: [{ type: 'text', text: `Skill not found or not enabled: ${id}` }],
            isError: true,
          };
        }
        if (file) {
          try {
            const read = this.skills.readFile(id, file);
            return { content: [{ type: 'text', text: serializeToolResult(read) }] };
          } catch (err) {
            return { content: [{ type: 'text', text: (err as Error).message }], isError: true };
          }
        }
        return { content: [{ type: 'text', text: serializeToolResult(detail) }] };
      }

      const found = this.plugins.tools().find(({ tool }) => tool.name === name);
      if (!found) {
        return {
          content: [{ type: 'text', text: `Unknown or disabled tool: ${name}` }],
          isError: true,
        };
      }
      const { plugin, tool } = found;
      let plan;
      try {
        plan = await this.plugins.guard(plugin, () => tool.plan(rawArgs));
      } catch (err) {
        return { content: [{ type: 'text', text: (err as Error).message }], isError: true };
      }
      if (!plan.op.tool.startsWith(`${plugin}.`)) {
        return {
          content: [{ type: 'text', text: `Plugin ${plugin} returned invalid tool id` }],
          isError: true,
        };
      }

      if (
        grant.capability === 'read-only' &&
        (!('read' in plan) || plan.op.effect !== 'read-only')
      ) {
        const reason = t('proactivity.camel.readOnlyRefused', { tool: plan.op.tool });
        this.gate.recordBlocked(
          {
            ...plan.op,
            taskId: grant.taskId,
            runtime: grant.runtime,
            actor: `worker:${grant.runtime}`,
          },
          reason,
        );
        grant.onDeny?.('blocked');
        return {
          content: [{ type: 'text', text: reason }],
          isError: true,
        };
      }

      const outcome = await this.gate.request(
        {
          ...plan.op,
          taskId: grant.taskId,
          runtime: grant.runtime,
          actor: `worker:${grant.runtime}`,
        },
        {
          watched: grant.watched,
          signal: grant.signal,
          ...(grant.onAsk ? { onAsk: () => grant.onAsk!(plan.op.what) } : {}),
        },
      );
      grant.onAskEnd?.();
      if (!outcome.run) {
        if (
          outcome.reason === 'denied' ||
          outcome.reason === 'expired' ||
          outcome.reason === 'blocked'
        ) {
          grant.onDeny?.(outcome.reason);
        }
        return {
          content: [
            {
              type: 'text',
              text: `Not allowed by Quokka approval gate (${outcome.reason}): ${plan.op.what}`,
            },
          ],
          isError: true,
        };
      }

      try {
        const value =
          'read' in plan
            ? await this.plugins.guard(plugin, () => plan.read())
            : await this.plugins.guard(plugin, () => plan.run(outcome.content));
        this.gate.settle(outcome.auditId, 'done');
        return { content: [{ type: 'text', text: serializeToolResult(value) }] };
      } catch (err) {
        const msg = (err as Error).message;
        this.gate.settle(outcome.auditId, 'failed', msg);
        return { content: [{ type: 'text', text: msg }], isError: true };
      }
    };
    const res = span ? await span.run(run) : await run();
    const resultText = res.content.map((c) => c.text).join('\n');
    span?.end({
      status: res.isError ? 'error' : 'ok',
      meta: {
        isError: res.isError === true,
        resultBytes: Buffer.byteLength(resultText, 'utf8'),
      },
      payload: {
        args: rawArgs,
        result: resultText,
      },
      ...(res.isError ? { error: resultText.slice(0, 400) } : {}),
    });
    return res;
  }

  /** Handle an incoming loopback HTTP request to `/mcp`. */
  handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const grant = this.authenticate(req);
    if (!grant) {
      sendJson(res, 401, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Unauthorized or expired Quokka MCP task token' },
      });
      return;
    }

    if (req.method === 'DELETE') {
      res.writeHead(204).end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST, DELETE' }).end();
      return;
    }

    void readRpcBody(req)
      .then(async (raw) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          sendJson(res, 400, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Invalid JSON-RPC request' },
          });
          return;
        }
        const msg = raw as JsonRpcRequest;
        const id = msg.id;
        const method = typeof msg.method === 'string' ? msg.method : '';

        // JSON-RPC notifications have no id.
        if (id === undefined) {
          res.writeHead(202).end();
          return;
        }

        if (method === 'initialize') {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: MCP_GATEWAY_NAME, version: '0.1.0' },
            },
          });
          return;
        }
        if (method === 'ping') {
          sendJson(res, 200, { jsonrpc: '2.0', id, result: {} });
          return;
        }
        if (method === 'tools/list') {
          sendJson(res, 200, { jsonrpc: '2.0', id, result: { tools: this.listTools(grant) } });
          return;
        }
        if (method === 'tools/call') {
          const params =
            msg.params && typeof msg.params === 'object'
              ? (msg.params as Record<string, unknown>)
              : {};
          const toolName = typeof params['name'] === 'string' ? params['name'] : '';
          const toolArgs =
            params['arguments'] &&
            typeof params['arguments'] === 'object' &&
            !Array.isArray(params['arguments'])
              ? (params['arguments'] as Record<string, unknown>)
              : {};
          if (!toolName) {
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: 'Missing tool name' },
            });
            return;
          }
          const result = await this.callTool(grant, toolName, toolArgs);
          sendJson(res, 200, { jsonrpc: '2.0', id, result });
          return;
        }

        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      })
      .catch((err: unknown) => {
        if (!res.headersSent) {
          sendJson(res, 400, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: (err as Error).message || 'Parse error' },
          });
        }
      });
  }
}
