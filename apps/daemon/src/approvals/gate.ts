// The approval gate: every action with an effect asks it first (PRODUCT 5). It decides in a fixed
// order, and when the answer is "ask", it raises one approval card for one prepared operation and
// waits for the user.
//
//   block rules -> confirm floor -> inside the workspace -> grants -> mode
//
// PRODUCT 5 lists the confirm floor first; block rules come before it here because a block is a
// denial, which is stricter than asking. In Auto, the mode step asks the approval model
// (judge.ts) whether the action fits what the user asked for; when it does not, or cannot tell,
// the card says why. The spending limit comes later, with the first tool that spends.
import { randomUUID } from 'node:crypto';
import type {
  Approval,
  ApprovalAnswer,
  ApprovalReasonCode,
  ApprovalReplyTo,
  AskRule,
  AuditAllowReason,
  EffectKind,
  Grant,
  TaskProposal,
  TaskProposalOutcome,
  TaskProposalState,
  TaskRepositoryChoice,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  parseHandoffMeta,
  toTaskProposal,
  type TaskProposalHandoffMeta,
  type TaskProposalInput,
  type TaskProposalRow,
} from '../assistant/proposal.ts';
import type { AuditDecider, Ledger } from '../platform/ledger.ts';
import type { StillCurrentSpec } from '../proactivity/store.ts';
import { ENDED } from '../tasks/store.ts';
import { isFailedJudgement, type ApprovalJudge } from './judge.ts';
import { classifyAskReason, isApprovalMode, isApprovalReasonCode } from './reason.ts';
import { deriveUndoSpec, type AuditUndoSpec } from './undo.ts';

export type ApprovalMode = 'ask' | 'auto' | 'full';

/** Default expiry window for unattended deferred approval cards (24 hours, ARCHITECTURE 10). */
export const DEFAULT_DEFERRED_EXPIRE_MS = 24 * 60 * 60_000;

export interface DeferredRequestSpec {
  loopId?: string;
  routineId?: string;
  runStartedAt?: number;
  toolName: string;
  toolArgs: Record<string, unknown>;
  checkpoint: Record<string, unknown>;
  stillCurrent?: StillCurrentSpec;
  /** Override default 24h deferred expiry window in ms. */
  ttlMs?: number;
}

/** What a worker or product tool asks to do: one prepared operation that runs exactly as shown. */
export interface Operation {
  taskId: string;
  /** The runtime doing the task, such as `claude-code`. */
  runtime: string;
  /** Who acts, such as `worker:claude-code` or `tool:github`. */
  actor: string;
  tool: string;
  /** Declared by the tool; never judged from the content. */
  effect: EffectKind;
  /** A verb and an object, in plain words. */
  what: string;
  where: string;
  /** The exact content or change; for a confirm-floor action, all of it. */
  preview: string;
  reversible: boolean;
  /**
   * Extra confirm-floor actions declared explicitly by the caller (such as credential changes or
   * assistant-proposed branch pushes). Sending as the user, money, public posting, irreversible
   * actions, and all external writes initiated by the main assistant are always on the confirm floor.
   */
  confirmFloor?: boolean;
  /** What a "for this task" or "always" answer covers. By default the tool and the target. */
  scope?: string;
  /** One short reason it asks; by default the effect's. */
  why?: string;
  /** Optional explicit machine-readable reason code (e.g. from worker boundary/permission checks). */
  reasonCode?: ApprovalReasonCode;
  /**
   * For a confirm-floor action whose content the user may change before confirming, such as a
   * reply's text: the longest the content may be. The confirmed content is exactly what runs.
   */
  edit?: { maxLength: number };
  /**
   * For a worker's built-in tools: `inside` when it stays in the task's workspace, where reading
   * and local writes go ahead (PRODUCT 5); `outside` when it crosses the boundary, where even a
   * read asks. Unset for product tools, whose reads go ahead.
   */
  boundary?: 'inside' | 'outside';
  /**
   * What the user asked for, for the approval model: their latest messages to the assistant, or a
   * routine's instruction. By default a task's title and goal.
   */
  intent?: string;
  /**
   * Whether the agent may have read outside content. True unless the caller knows it has not:
   * then sending data out needs the user's request to call for it.
   */
  readOutside?: boolean;
  /**
   * True for general shell/command execution tools (`acp.execute`, `codex.command`, `pi.bash`,
   * `pi.powershell`) whose actual reversibility and outbound network
   * behavior depend on the exact command text rather than the tool type alone.
   */
  shellCommand?: boolean;
  /**
   * Structured task proposal for `start_task` handoff cards: when watched, follows the unified
   * approval gate (askRule -> mode / approval model) without creating standing grants; when
   * unwatched or when `alwaysAsk` is set, always raises a handoff card (`once`, `revise`, `deny`).
   */
  proposal?: TaskProposalInput;
  /**
   * When true, skip auto-allow / mode shortcuts and always raise an approval card for this call
   * (for example, re-proposing a task after the user chose "改一下").
   */
  alwaysAsk?: boolean;
  /**
   * True when this request was forwarded directly from an external worker's own native approval
   * mechanism (`agy`, `codex`): Quokka does not override it via global Ask/Auto/Full mode, the
   * approval model, or standing grants, and the card offers only `once` and `deny`.
   */
  nativeApproval?: boolean;
  /**
   * When true, skip standing grant matching and render any raised card as once-only (`once` /
   * `deny`) so a standing `always` or `task` grant can never bypass Auto's intent check (e.g.
   * memory writes). Unlike `nativeApproval`, Auto mode's approval model still evaluates the request.
   */
  noStandingGrant?: boolean;
  /**
   * True when the user asked for exactly this in the message being answered and nothing from
   * outside was read since, so asking again would only repeat them (PRODUCT 3.4). Counts only for a
   * local write that can be undone while someone is watching; block and ask rules still apply.
   */
  userRequested?: boolean;
  /** Optional explicit undo handler spec for reversible auto-allowed operations. */
  undo?: AuditUndoSpec;
  /**
   * Optional external comment or message being replied to, shown as plain text on approval cards
   * and Decision screens. Never passed to the approval model or concatenated into model prompts.
   */
  replyTo?: ApprovalReplyTo;
  /**
   * When raised during an isolated routine check rather than the visible main conversation: the
   * routine's id and title.
   */
  routineId?: string;
  routineTitle?: string;
}

export interface RequestOptions {
  /** Someone is watching, so the card waits. Otherwise it expires without acting. */
  watched: boolean;
  /** Checked once approved, just before it runs: is the world still as it was prepared? */
  stillCurrent?: () => boolean | Promise<boolean>;
  /** The task stopped while waiting. */
  signal?: AbortSignal;
  /** Called once the card is raised, so the task can say it needs the user. */
  onAsk?: (approvalId: string) => void;
  /**
   * When set on an unattended run (`!watched`), persists a durable `deferred_call` checkpoint
   * alongside the approval card and returns `{ run: false, reason: 'deferred', approvalId }`
   * immediately without blocking in memory.
   */
  defer?: DeferredRequestSpec;
  /**
   * Optional explicit expiration timeout (ms) for interactive watched approvals (for example,
   * external worker CLI permission prompts so stale cards expire cleanly if left unanswered).
   */
  timeoutMs?: number;
}

export type Outcome =
  | {
      run: true;
      auditId: number;
      decidedBy: AuditDecider;
      approvalId?: string;
      /** The content as the user changed it on an editable card; run this instead. */
      content?: string;
    }
  | {
      run: false;
      /** blocked by a rule, denied, revised (task proposal), expired, void (changed before running), cancelled, or deferred (persisted unattended card). */
      reason: 'blocked' | 'denied' | 'revised' | 'expired' | 'void' | 'cancelled' | 'deferred';
      auditId?: number;
      approvalId?: string;
      /** User's revision feedback when `reason === 'revised'`. */
      feedback?: string;
    };

/** A reason when the rule blocks the operation. */
export type BlockRule = (operation: Operation) => string | undefined;

export class ApprovalError extends Error {
  readonly status: 404 | 409 | 400;
  constructor(status: 404 | 409 | 400, message: string) {
    super(message);
    this.status = status;
  }
}

const FLOOR_EFFECTS: readonly EffectKind[] = ['sends-as-user', 'money', 'public', 'irreversible'];
const ASSISTANT_EXTERNAL_EFFECTS: readonly EffectKind[] = [
  'external-write',
  'sends-as-user',
  'money',
  'public',
  'irreversible',
];
const MODE_KEY = 'approval.mode';

/**
 * Actions that can never be pre-authorized or auto-approved: explicit confirmFloor actions,
 * confirm-floor effects (sending as user, money, public posting, irreversible / cloud deletions),
 * and any external write initiated by the main assistant (Rule of Two: the main assistant reads
 * both untrusted external content and private data, so it may only propose external writes).
 */
export const onConfirmFloor = (op: Operation) =>
  op.confirmFloor === true ||
  FLOOR_EFFECTS.includes(op.effect) ||
  (op.actor === 'assistant' && ASSISTANT_EXTERNAL_EFFECTS.includes(op.effect));

/** Whether an action could send data off this machine. */
const sendsOut = (op: Operation) =>
  op.boundary === 'outside' || (op.effect !== 'read-only' && op.effect !== 'local-write');

interface Row {
  id: string;
  task_id: string;
  runtime: string;
  actor: string;
  tool: string;
  effect: EffectKind;
  what: string;
  target: string;
  preview: string;
  why: string;
  reversible: number;
  confirm_floor: number;
  scope: string;
  state: Approval['state'];
  answer: ApprovalAnswer | null;
  decided_by: string | null;
  created_at: number;
  expires_at: number | null;
  decided_at: number | null;
  audit_id: number | null;
  edit_max: number | null;
  /** The content as the user changed it; the prepared preview itself is never rewritten. */
  edited_content: string | null;
  /** Serialized ApprovalReplyTo JSON ({ author?, text, url? }), when replying to external content. */
  reply_to: string | null;
  /** Machine-readable reason code for why this card asked the user (#183). */
  reason_code?: string | null;
  /** Approval mode in effect when this card was raised (#183). */
  approval_mode?: string | null;
  /** 1 when this card only offers `once` and `deny` (e.g. external worker native approval). */
  once_only?: number | null;
  /** Originating routine id/title when raised by an isolated routine check. */
  routine_id?: string | null;
  routine_title?: string | null;
}

const FEEDBACK_MAX = 2000;
const REPLY_TO_TEXT_MAX = 2000;
const REPLY_TO_AUTHOR_MAX = 200;

const iso = (ms: number) => new Date(ms).toISOString();

function normalizeReplyToUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? parsed.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

function normalizeReplyTo(raw: ApprovalReplyTo | undefined): ApprovalReplyTo | undefined {
  if (!raw || typeof raw.text !== 'string') return undefined;
  const trimmed = raw.text.trim();
  if (!trimmed) return undefined;
  const text =
    trimmed.length > REPLY_TO_TEXT_MAX
      ? `${trimmed.slice(0, REPLY_TO_TEXT_MAX - 1).trimEnd()}…`
      : trimmed;
  const author =
    typeof raw.author === 'string' && raw.author.trim()
      ? raw.author.trim().slice(0, REPLY_TO_AUTHOR_MAX)
      : undefined;
  const url = normalizeReplyToUrl(raw.url);
  return {
    ...(author ? { author } : {}),
    text,
    ...(url ? { url } : {}),
  };
}

function parseReplyTo(raw: string | null): ApprovalReplyTo | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<ApprovalReplyTo>;
    return normalizeReplyTo(
      typeof parsed?.text === 'string' ? (parsed as ApprovalReplyTo) : undefined,
    );
  } catch {
    return undefined;
  }
}

function toApproval(row: Row, proposal?: TaskProposal, deferred?: boolean): Approval {
  const floor = row.confirm_floor === 1;
  const onceOnly = row.once_only === 1;
  const replyTo = parseReplyTo(row.reply_to);
  const reasonCode = isApprovalReasonCode(row.reason_code) ? row.reason_code : undefined;
  const approvalMode = isApprovalMode(row.approval_mode) ? row.approval_mode : undefined;
  return {
    id: row.id,
    taskId: row.task_id,
    runtime: row.runtime,
    what: row.what,
    where: row.target,
    // Once confirmed with changed text, the card shows the text that ran.
    preview: row.edited_content ?? row.preview,
    why: row.why,
    ...(reasonCode ? { reasonCode } : {}),
    ...(approvalMode ? { approvalMode } : {}),
    effect: row.effect,
    reversible: row.reversible === 1,
    confirmFloor: floor,
    answers:
      proposal && !row.routine_id
        ? ['once', 'revise', 'deny']
        : floor || onceOnly || proposal
          ? ['once', 'deny']
          : ['once', 'task', 'always', 'deny'],
    state: row.state,
    createdAt: iso(row.created_at),
    ...(row.expires_at === null ? {} : { expiresAt: iso(row.expires_at) }),
    ...(row.answer === null ? {} : { answer: row.answer }),
    ...(row.decided_by === null ? {} : { decidedBy: row.decided_by }),
    ...(row.decided_at === null ? {} : { decidedAt: iso(row.decided_at) }),
    ...(row.edit_max === null ? {} : { editable: true }),
    ...(row.edited_content === null ? {} : { edited: true }),
    ...(proposal ? { proposal } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(deferred ? { deferred: true } : {}),
    ...(row.routine_id ? { routineId: row.routine_id } : {}),
    ...(row.routine_title ? { routineTitle: row.routine_title } : {}),
  };
}

export interface GateOptions {
  blockRules?: BlockRule[];
  /** How long a card in an unwatched task waits before it expires. */
  expireMs?: number;
  /** Default TTL for durable deferred unattended approval cards (default 24h). */
  deferredExpireMs?: number;
  /** The approval model for Auto; without one, Auto cannot be picked and counts as Ask. */
  judge?: ApprovalJudge;
  /** Optional local trace recorder for gate.decision spans. */
  trace?: import('../platform/trace.ts').TraceRecorder;
}

type Settled = { row: Row; auditId: number; feedback?: string };

export class ApprovalGate {
  private readonly ledger: Ledger;
  private readonly blockRules: BlockRule[];
  private readonly expireMs: number;
  private readonly deferredExpireMs: number;
  private readonly judge: ApprovalJudge | undefined;
  private readonly trace: import('../platform/trace.ts').TraceRecorder | undefined;
  /** Requests waiting on a card, by approval id. */
  private readonly waiting = new Map<string, (settled: Settled) => void>();
  /** Post-decision settlement work for task proposals (creating task / forwarding revision). */
  private readonly settling = new Map<string, Promise<void>>();
  /** Active expiry timers for durable deferred cards (cleared on settle or daemon stop). */
  private readonly deferredTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(ledger: Ledger, options: GateOptions = {}) {
    this.ledger = ledger;
    this.blockRules = options.blockRules ?? [];
    this.expireMs = options.expireMs ?? 15 * 60_000;
    this.deferredExpireMs = options.deferredExpireMs ?? DEFAULT_DEFERRED_EXPIRE_MS;
    this.judge = options.judge;
    this.trace = options.trace;
    this.voidLeftovers();
  }

  /** Clear background expiry timers for durable deferred cards on daemon shutdown. */
  closeTimers(): void {
    for (const timer of this.deferredTimers.values()) clearTimeout(timer);
    this.deferredTimers.clear();
  }

  private armDeferredExpiry(id: string, delayMs: number): void {
    const existing = this.deferredTimers.get(id);
    if (existing) clearTimeout(existing);
    // Cap setTimeout to Node's 32-bit signed max (~24.8 days) and re-arm if longer.
    const MAX_TIMEOUT_MS = 2_147_483_647;
    const bounded = Math.max(1, Math.min(delayMs, MAX_TIMEOUT_MS));
    const timer = setTimeout(() => {
      this.deferredTimers.delete(id);
      const row = this.row(id);
      if (!row || row.state !== 'waiting') return;
      if (row.expires_at !== null && row.expires_at > Date.now()) {
        this.armDeferredExpiry(id, row.expires_at - Date.now());
        return;
      }
      this.expire(id);
    }, bounded);
    timer.unref?.();
    this.deferredTimers.set(id, timer);
  }

  private toPublicApproval(row: Row): Approval {
    return toApproval(row, this.proposal(row.id), this.ledger.proactivity.deferred.has(row.id));
  }

  /**
   * The mode in effect. Until the user picks one, it is Auto once a model is set up to judge
   * with, and Ask before that. A stored "auto" counts as "ask" while no model is set up.
   */
  mode(): ApprovalMode {
    const stored = this.ledger.setting(MODE_KEY);
    if (stored === 'full') return 'full';
    if ((stored === 'auto' || stored === undefined) && this.autoAvailable()) return 'auto';
    return 'ask';
  }

  /** Whether Auto may be picked now: an approval model is set up. */
  autoAvailable(): boolean {
    return this.judge?.ready() ?? false;
  }

  /** Throws when Auto is picked while unavailable. */
  setMode(mode: ApprovalMode): void {
    if (mode === 'auto' && !this.autoAvailable()) throw new Error('auto is unavailable');
    this.ledger.atomic(() => {
      this.ledger.setSetting(MODE_KEY, mode);
      this.ledger.events.append({ type: 'settings.changed' });
    });
  }

  /**
   * Standing permissions in effect, newest first: every "always" grant, and "for this task" grants
   * whose task still exists and has not ended (PRODUCT 5). A grant from a task that ended covers
   * nothing until that task runs again, so it is not listed.
   */
  grants(): Grant[] {
    const ended = ENDED.map(() => '?').join(', ');
    const rows = this.ledger.db
      .prepare(
        `SELECT g.id, g.task_id, g.created_at, a.what, a.target, t.title AS task_title
         FROM approval_grant g JOIN approval a ON a.id = g.approval_id
         LEFT JOIN task t ON t.id = g.task_id
         WHERE g.task_id IS NULL OR (t.id IS NOT NULL AND t.status NOT IN (${ended}))
         ORDER BY g.id DESC`,
      )
      .all(...ENDED) as unknown as {
      id: number;
      task_id: string | null;
      created_at: number;
      what: string;
      target: string;
      task_title: string | null;
    }[];
    return rows.map((row) => ({
      id: row.id,
      what: row.what,
      where: row.target,
      ...(row.task_id === null ? {} : { taskId: row.task_id }),
      ...(row.task_title === null ? {} : { taskTitle: row.task_title }),
      createdAt: iso(row.created_at),
    }));
  }

  /** Take back a grant; what it covered asks again. False when there was none. */
  revokeGrant(id: number): boolean {
    return this.ledger.atomic(() => {
      const result = this.ledger.db.prepare('DELETE FROM approval_grant WHERE id = ?').run(id);
      if (Number(result.changes) === 0) return false;
      this.ledger.events.append({ type: 'settings.changed' });
      return true;
    });
  }

  /**
   * Take back every grant whose scope starts with `prefix`, such as `github.` when the GitHub
   * plugin is turned off. Returns how many there were.
   */
  revokeScopes(prefix: string): number {
    return this.ledger.atomic(() => {
      const result = this.ledger.db
        .prepare('DELETE FROM approval_grant WHERE substr(scope, 1, ?) = ?')
        .run(prefix.length, prefix);
      const changes = Number(result.changes);
      if (changes > 0) this.ledger.events.append({ type: 'settings.changed' });
      return changes;
    });
  }

  /** Revoke active grant(s) matching a recorded audit entry (by grant id or scope/task). */
  revokeMatchingGrants(grantId?: number, scope?: string, taskId?: string): number[] {
    return this.ledger.atomic(() => {
      const removed: number[] = [];
      if (grantId !== undefined) {
        const res = this.ledger.db.prepare('DELETE FROM approval_grant WHERE id = ?').run(grantId);
        if (Number(res.changes) > 0) removed.push(grantId);
      }
      if (scope !== undefined) {
        const rows = this.ledger.db
          .prepare(
            'SELECT id FROM approval_grant WHERE scope = ? AND (task_id IS NULL OR task_id = ?)',
          )
          .all(scope, taskId ?? '') as unknown as { id: number }[];
        for (const row of rows) {
          this.ledger.db.prepare('DELETE FROM approval_grant WHERE id = ?').run(row.id);
          if (!removed.includes(row.id)) removed.push(row.id);
        }
      }
      if (removed.length > 0) this.ledger.events.append({ type: 'settings.changed' });
      return removed;
    });
  }

  /** True if a specific grant id or scope+task still has an active grant. */
  hasActiveGrant(grantId?: number, scope?: string, taskId?: string): boolean {
    if (grantId !== undefined) {
      const found = this.ledger.db
        .prepare('SELECT 1 FROM approval_grant WHERE id = ? LIMIT 1')
        .get(grantId);
      if (found !== undefined) return true;
    }
    if (scope !== undefined) {
      return this.matchingGrantId(scope, taskId ?? '') !== undefined;
    }
    return false;
  }

  /** "Ask me next time" rules created from the audit record, newest first. */
  askRules(): AskRule[] {
    const rows = this.ledger.db
      .prepare('SELECT * FROM approval_ask_rule ORDER BY id DESC')
      .all() as unknown as {
      id: number;
      tool: string;
      scope: string | null;
      what: string;
      target: string | null;
      audit_id: number | null;
      created_at: number;
    }[];
    return rows.map((row) => ({
      id: row.id,
      tool: row.tool,
      ...(row.scope === null ? {} : { scope: row.scope }),
      what: row.what,
      ...(row.target === null ? {} : { target: row.target }),
      ...(row.audit_id === null ? {} : { auditId: row.audit_id }),
      createdAt: iso(row.created_at),
    }));
  }

  /** Find an active "ask me next time" rule matching a tool (and optional scope). */
  matchingAskRule(tool: string, scope?: string): AskRule | undefined {
    const row = this.ledger.db
      .prepare(
        `SELECT * FROM approval_ask_rule
         WHERE tool = ? AND (scope IS NULL OR scope = ?)
         ORDER BY id DESC LIMIT 1`,
      )
      .get(tool, scope ?? '') as
      | {
          id: number;
          tool: string;
          scope: string | null;
          what: string;
          target: string | null;
          audit_id: number | null;
          created_at: number;
        }
      | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      tool: row.tool,
      ...(row.scope === null ? {} : { scope: row.scope }),
      what: row.what,
      ...(row.target === null ? {} : { target: row.target }),
      ...(row.audit_id === null ? {} : { auditId: row.audit_id }),
      createdAt: iso(row.created_at),
    };
  }

  /** True if any active "ask me next time" rule targets `tool` (regardless of scope). */
  hasAskRuleForTool(tool: string): boolean {
    const found = this.ledger.db
      .prepare('SELECT 1 FROM approval_ask_rule WHERE tool = ? LIMIT 1')
      .get(tool);
    return found !== undefined;
  }

  /** Create (or reuse an identical active) "ask me next time" rule for `tool`. */
  addAskRule(
    input: { tool: string; scope?: string; what: string; target?: string; auditId?: number },
    now = Date.now(),
  ): AskRule {
    return this.ledger.atomic(() => {
      const existing = this.ledger.db
        .prepare(
          `SELECT * FROM approval_ask_rule
           WHERE tool = ? AND ((scope IS NULL AND ? IS NULL) OR scope = ?)
           ORDER BY id DESC LIMIT 1`,
        )
        .get(input.tool, input.scope ?? null, input.scope ?? null) as
        | {
            id: number;
            tool: string;
            scope: string | null;
            what: string;
            target: string | null;
            audit_id: number | null;
            created_at: number;
          }
        | undefined;
      if (existing) {
        return {
          id: existing.id,
          tool: existing.tool,
          ...(existing.scope === null ? {} : { scope: existing.scope }),
          what: existing.what,
          ...(existing.target === null ? {} : { target: existing.target }),
          ...(existing.audit_id === null ? {} : { auditId: existing.audit_id }),
          createdAt: iso(existing.created_at),
        };
      }
      const res = this.ledger.db
        .prepare(
          `INSERT INTO approval_ask_rule (tool, scope, what, target, audit_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.tool,
          input.scope ?? null,
          input.what,
          input.target ?? null,
          input.auditId ?? null,
          now,
        );
      this.ledger.events.append({ type: 'settings.changed' }, now);
      return {
        id: Number(res.lastInsertRowid),
        tool: input.tool,
        ...(input.scope === undefined ? {} : { scope: input.scope }),
        what: input.what,
        ...(input.target === undefined ? {} : { target: input.target }),
        ...(input.auditId === undefined ? {} : { auditId: input.auditId }),
        createdAt: iso(now),
      };
    });
  }

  /** Remove an "ask me next time" rule; actions of that kind follow normal approval rules again. */
  revokeAskRule(id: number): boolean {
    return this.ledger.atomic(() => {
      const result = this.ledger.db.prepare('DELETE FROM approval_ask_rule WHERE id = ?').run(id);
      if (Number(result.changes) === 0) return false;
      this.ledger.events.append({ type: 'settings.changed' });
      return true;
    });
  }

  /**
   * An action the user takes themselves, such as pressing "标为已处理": their press is the decision,
   * so no card is raised. Block rules still apply and it goes into the audit trail. Never for a
   * confirm-floor action, whose exact content the user confirms on a card.
   */
  direct(op: Operation): Outcome {
    if (onConfirmFloor(op)) throw new Error(`direct is not for confirm-floor actions: ${op.tool}`);
    const record = (decision: 'allowed' | 'denied', decidedBy: AuditDecider) =>
      this.ledger.audit.record({
        taskId: op.taskId,
        actor: op.actor,
        tool: op.tool,
        effect: op.effect,
        what: op.what,
        target: op.where,
        decision,
        decidedBy,
      });
    for (const rule of this.blockRules)
      if (rule(op) !== undefined)
        return { run: false, reason: 'blocked', auditId: record('denied', 'rule') };
    return { run: true, auditId: record('allowed', 'user'), decidedBy: 'user' };
  }

  /**
   * A confirm-floor action the user reviewed and explicitly confirmed in-place on a product screen
   * (such as opening a PR from the task page after inspecting its title and body). Only valid for
   * `actor: 'user'`; assistants and workers must still go through `request()` so they raise a card.
   * Block rules still apply and the exact action is recorded in the audit trail.
   */
  confirmDirect(op: Operation): Outcome {
    if (op.actor !== 'user') {
      throw new Error(`confirmDirect is only for user-confirmed actions: ${op.tool}`);
    }
    const scope = op.scope ?? `${op.tool}:${op.where}`;
    const floor = onConfirmFloor(op);
    const record = (decision: 'allowed' | 'denied', decidedBy: AuditDecider) =>
      this.ledger.audit.record({
        taskId: op.taskId,
        actor: op.actor,
        tool: op.tool,
        effect: op.effect,
        what: op.what,
        target: op.where,
        decision,
        decidedBy,
        scope,
        reversible: op.reversible,
        confirmFloor: floor,
      });
    for (const rule of this.blockRules)
      if (rule(op) !== undefined)
        return { run: false, reason: 'blocked', auditId: record('denied', 'rule') };
    return { run: true, auditId: record('allowed', 'user'), decidedBy: 'user' };
  }

  /**
   * Record a deterministic capability-wall refusal (e.g. a CaMeL `read-only` MCP grant refusing a
   * write tool) directly into the append-only audit trail without raising a card.
   */
  recordBlocked(op: Operation, detail?: string): number {
    const scope = op.scope ?? `${op.tool}:${op.where}`;
    const floor = onConfirmFloor(op);
    const id = this.ledger.audit.record({
      taskId: op.taskId,
      actor: op.actor,
      tool: op.tool,
      effect: op.effect,
      what: op.what,
      target: op.where,
      decision: 'denied',
      decidedBy: 'rule',
      scope,
      approvalMode: this.mode(),
      reversible: op.reversible,
      confirmFloor: floor,
      reasonCode: 'blocked_by_rule',
    });
    if (detail) {
      this.ledger.audit.settle(id, 'failed', detail);
    }
    return id;
  }

  async request(op: Operation, options: RequestOptions): Promise<Outcome> {
    const scope = op.scope ?? `${op.tool}:${op.where}`;
    const floor = onConfirmFloor(op);
    const approvalMode = this.mode();
    const undoSpec = deriveUndoSpec(op, this.ledger, floor);
    const isProposal = op.proposal !== undefined;
    const gateSpan = this.trace?.startSpan({
      kind: 'gate.decision',
      name: op.tool,
      refs: {
        ...(op.taskId && op.taskId !== 'assistant' ? { taskId: op.taskId } : {}),
        ...(op.routineId ? { routineId: op.routineId } : {}),
      },
      meta: {
        actor: op.actor,
        runtime: op.runtime,
        tool: op.tool,
        effect: op.effect,
        reversible: op.reversible,
        confirmFloor: floor,
        approvalMode,
        watched: options.watched,
        ...(isProposal ? { isProposal: true } : {}),
        ...(op.nativeApproval ? { nativeApproval: true } : {}),
        ...(op.readOutside !== undefined ? { readOutside: op.readOutside } : {}),
      },
    });
    const finishGate = (
      outcome: Outcome,
      step: string,
      extra?: { reasonCode?: string; approvalId?: string; waitMs?: number },
    ): Outcome => {
      const status = outcome.run
        ? 'ok'
        : outcome.reason === 'cancelled'
          ? 'aborted'
          : outcome.reason === 'expired'
            ? 'timeout'
            : outcome.reason === 'deferred' || outcome.reason === 'revised'
              ? 'ok'
              : 'denied';
      gateSpan?.end({
        status,
        ...(extra?.approvalId ? { refs: { approvalId: extra.approvalId } } : {}),
        meta: {
          step,
          outcome: outcome.run ? 'allowed' : outcome.reason,
          ...(outcome.run ? { decidedBy: outcome.decidedBy } : {}),
          ...(extra?.reasonCode ? { reasonCode: extra.reasonCode } : {}),
          ...(extra?.waitMs !== undefined ? { waitMs: extra.waitMs } : {}),
        },
        payload: {
          what: op.what,
          where: op.where,
          preview: op.preview,
          ...(op.intent ? { intent: op.intent } : {}),
        },
      });
      return outcome;
    };
    const record = (
      decision: 'allowed' | 'denied',
      decidedBy: AuditDecider,
      extra?: {
        reason?: AuditAllowReason;
        reasonCode?: ApprovalReasonCode;
        grantId?: number;
        proposalOutcome?: TaskProposalOutcome;
      },
    ) => {
      const now = Date.now();
      return this.ledger.audit.record(
        {
          taskId: op.taskId,
          actor: op.actor,
          tool: op.tool,
          effect: op.effect,
          what: op.what,
          target: op.where,
          decision,
          decidedBy,
          scope,
          approvalMode,
          reversible: op.reversible,
          confirmFloor: floor,
          ...(extra?.reason ? { reason: extra.reason } : {}),
          ...(extra?.reasonCode ? { reasonCode: extra.reasonCode } : {}),
          ...(extra?.grantId !== undefined ? { grantId: extra.grantId } : {}),
          ...(isProposal ? { proposalCreatedAt: new Date(now) } : {}),
          ...(extra?.proposalOutcome ? { proposalOutcome: extra.proposalOutcome } : {}),
          ...(decision === 'allowed' && undoSpec ? { undoSpec } : {}),
        },
        now,
      );
    };

    for (const rule of this.blockRules)
      if (rule(op) !== undefined)
        return finishGate(
          {
            run: false,
            reason: 'blocked',
            auditId: record('denied', 'rule', { reasonCode: 'blocked_by_rule' }),
          },
          'block_rule',
          { reasonCode: 'blocked_by_rule' },
        );
    // Unwatched task proposals (e.g. scheduled `check` routines) fail closed so routines never
    // silently launch workspace-write workers; watched proposals follow the unified approval gate
    // (askRule -> mode / approval model) unless `alwaysAsk` explicitly requests a card (e.g. after "改一下").
    const unwatchedProposal = isProposal && !options.watched;
    const onceOnly = op.nativeApproval === true;
    const cardOnceOnly = onceOnly || op.noStandingGrant === true;
    let matchedAskRule = false;
    let judgeDeclined: { reason: string; failed?: boolean } | undefined;
    let autoMissingIntent = false;
    if (!floor && !onceOnly && !unwatchedProposal && op.alwaysAsk !== true) {
      const askRule = this.matchingAskRule(op.tool, scope);
      if (askRule) {
        matchedAskRule = true;
      } else {
        if (
          op.userRequested &&
          op.effect === 'local-write' &&
          op.reversible &&
          op.readOutside === false &&
          options.watched
        )
          return finishGate(
            {
              run: true,
              auditId: record('allowed', 'request', { reasonCode: 'auto_allowed_user_request' }),
              decidedBy: 'request',
            },
            'user_request',
            { reasonCode: 'auto_allowed_user_request' },
          );
        if (!isProposal) {
          const insideWorkspace =
            op.boundary === 'inside' && (op.effect === 'read-only' || op.effect === 'local-write');
          const freeReadOnly = op.effect === 'read-only' && op.boundary !== 'outside';
          if (insideWorkspace)
            return finishGate(
              {
                run: true,
                auditId: record('allowed', 'mode', {
                  reason: 'workspace',
                  reasonCode: 'auto_allowed_workspace',
                }),
                decidedBy: 'mode',
              },
              'workspace_inside',
              { reasonCode: 'auto_allowed_workspace' },
            );
          if (freeReadOnly)
            return finishGate(
              {
                run: true,
                auditId: record('allowed', 'mode', {
                  reason: 'mode',
                  reasonCode: 'auto_allowed_read_only',
                }),
                decidedBy: 'mode',
              },
              'read_only',
              { reasonCode: 'auto_allowed_read_only' },
            );
          if (!op.noStandingGrant) {
            const grantId = this.matchingGrantId(scope, op.taskId);
            if (grantId !== undefined)
              return finishGate(
                {
                  run: true,
                  auditId: record('allowed', 'grant', {
                    reason: 'grant',
                    reasonCode: 'auto_allowed_grant',
                    grantId,
                  }),
                  decidedBy: 'grant',
                },
                'standing_grant',
                { reasonCode: 'auto_allowed_grant' },
              );
          }
        }
        if (approvalMode === 'full')
          return finishGate(
            {
              run: true,
              auditId: record('allowed', 'mode', {
                reason: 'mode',
                reasonCode: 'auto_allowed_full_access',
                ...(isProposal ? { proposalOutcome: 'auto_started' } : {}),
              }),
              decidedBy: 'mode',
            },
            'mode_full',
            { reasonCode: 'auto_allowed_full_access' },
          );
        if (approvalMode === 'auto' && this.judge) {
          const intent = op.intent ?? this.taskIntent(op.taskId);
          if (intent) {
            const runJudge = () =>
              this.judge!.judge(
                {
                  request: intent,
                  tool: op.tool,
                  effect: op.effect,
                  what: op.what,
                  where: op.where,
                  preview: op.preview,
                  reversible: op.reversible,
                  readOutside: op.readOutside ?? true,
                  sendsOut: sendsOut(op),
                  ...(op.shellCommand ? { shellCommand: true } : {}),
                },
                options.signal,
              );
            const judgement = gateSpan ? await gateSpan.run(runJudge) : await runJudge();
            if (options.signal?.aborted) {
              return finishGate({ run: false, reason: 'cancelled' }, 'auto_judge_aborted');
            }
            if (judgement.fits)
              return finishGate(
                {
                  run: true,
                  auditId: record('allowed', 'approval-model', {
                    reason: 'approval-model',
                    reasonCode: 'auto_allowed_judge',
                    ...(isProposal ? { proposalOutcome: 'auto_started' } : {}),
                  }),
                  decidedBy: 'approval-model',
                },
                'auto_judge_allow',
                { reasonCode: 'auto_allowed_judge' },
              );
            judgeDeclined = {
              reason: judgement.reason,
              ...(isFailedJudgement(judgement) ? { failed: true } : {}),
            };
          } else {
            autoMissingIntent = true;
          }
        }
      }
    }
    if (options.signal?.aborted) {
      return finishGate({ run: false, reason: 'cancelled' }, 'aborted_before_card');
    }

    const hasConcurrentRepoTask = op.proposal?.repository
      ? this.hasActiveTaskForRepo(op.proposal.repository)
      : false;
    const classified = classifyAskReason({
      op,
      floor,
      watched: options.watched,
      approvalMode,
      matchedAskRule,
      hasConcurrentRepoTask,
      ...(judgeDeclined ? { judgeDeclined } : {}),
      ...(autoMissingIntent ? { autoMissingIntent: true } : {}),
    });
    const why = classified.why;
    const reasonCode = classified.reasonCode;
    const reasonDetail = classified.reasonDetail;

    const id = randomUUID();
    const now = Date.now();
    const defer = !options.watched ? options.defer : undefined;
    const expiresAt = defer
      ? now + Math.max(1, defer.ttlMs ?? this.deferredExpireMs)
      : options.timeoutMs !== undefined && options.timeoutMs > 0
        ? now + Math.max(1, options.timeoutMs)
        : options.watched
          ? null
          : now + this.expireMs;
    const replyTo = normalizeReplyTo(op.replyTo);
    const settled = defer
      ? undefined
      : new Promise<Settled>((resolve) => this.waiting.set(id, resolve));
    this.ledger.atomic(() => {
      this.ledger.db
        .prepare(
          `INSERT INTO approval (id, task_id, runtime, actor, tool, effect, what, target, preview,
             why, reversible, confirm_floor, scope, state, created_at, expires_at, edit_max,
             reply_to, reason_code, approval_mode, once_only, routine_id, routine_title)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          op.taskId,
          op.runtime,
          op.actor,
          op.tool,
          op.effect,
          op.what,
          op.where,
          op.preview,
          why,
          op.reversible ? 1 : 0,
          floor ? 1 : 0,
          scope,
          now,
          expiresAt,
          (floor || op.proposal) && op.edit ? op.edit.maxLength : null,
          replyTo ? JSON.stringify(replyTo) : null,
          reasonCode,
          approvalMode,
          cardOnceOnly ? 1 : 0,
          op.routineId ?? null,
          op.routineTitle ?? null,
        );
      const row = this.row(id)!;
      if (op.proposal) {
        const handoffMeta: TaskProposalHandoffMeta = {
          ...(op.proposal.handoffMeta ?? {}),
          ...(op.proposal.inPlaceWrite ? { inPlaceWrite: true } : {}),
        };
        const hasHandoffMeta = Object.keys(handoffMeta).length > 0;
        this.ledger.db
          .prepare(
            `INSERT INTO task_proposal
               (approval_id, message_id, title, runtime, model, thinking, repository, branch,
                mandate, where_label, summary, goal, context, will_ask, context_items,
                handoff_meta, project, repositories, assignments,
                state, task_id, feedback, settled_at, reason_code, reason, approval_mode)
             VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', NULL, NULL, NULL, ?, ?, ?)`,
          )
          .run(
            id,
            op.proposal.title,
            op.proposal.runtime,
            op.proposal.model ?? null,
            op.proposal.thinking ?? null,
            op.proposal.repository ?? null,
            op.proposal.branch ?? null,
            null,
            op.proposal.where,
            op.proposal.summary,
            op.proposal.goal,
            op.proposal.context ?? null,
            JSON.stringify(op.proposal.willAsk),
            op.proposal.contextItems && op.proposal.contextItems.length > 0
              ? JSON.stringify(op.proposal.contextItems)
              : null,
            hasHandoffMeta ? JSON.stringify(handoffMeta) : null,
            op.proposal.project ?? null,
            op.proposal.repositories && op.proposal.repositories.length > 0
              ? JSON.stringify(op.proposal.repositories)
              : null,
            op.proposal.assignments && op.proposal.assignments.length > 0
              ? JSON.stringify(op.proposal.assignments)
              : null,
            reasonCode,
            reasonDetail ?? null,
            approvalMode,
          );
        // Record the proposal creation and gate reasoning immediately so list_audit and the
        // assistant can inspect why the card appeared before the user decides (#183).
        this.ledger.audit.record(
          {
            taskId: op.taskId,
            actor: op.actor,
            tool: op.tool,
            effect: op.effect,
            what: op.what,
            target: op.where,
            decision: 'proposed',
            decidedBy: 'gate',
            scope,
            reasonCode,
            approvalMode,
            approvalId: id,
            proposalCreatedAt: new Date(now),
            proposalOutcome: 'waiting',
            reversible: op.reversible,
            confirmFloor: floor,
          },
          now,
        );
      }
      if (defer) {
        this.ledger.proactivity.deferred.insert({
          approvalId: id,
          ...(defer.loopId ? { loopId: defer.loopId } : {}),
          ...(defer.routineId ? { routineId: defer.routineId } : {}),
          ...(defer.runStartedAt === undefined ? {} : { runStartedAt: defer.runStartedAt }),
          actor: op.actor,
          toolName: defer.toolName,
          toolArgs: defer.toolArgs,
          sessionCheckpoint: defer.checkpoint,
          ...(defer.stillCurrent ? { stillCurrent: defer.stillCurrent } : {}),
          now,
        });
      }
      this.ledger.needsYou.put(
        {
          id: `approval:${id}`,
          kind: 'approval',
          // Approvals come before everything an event source reports.
          rank: 0,
          title: row.what,
          why: row.why,
          createdAt: iso(now),
          taskId: row.task_id,
          approvalId: id,
        },
        now,
      );
      this.ledger.events.append(
        { type: 'approval.updated', approval: this.toPublicApproval(row) },
        now,
      );
    });

    options.onAsk?.(id);
    if (defer) {
      if (expiresAt !== null) this.armDeferredExpiry(id, expiresAt - now);
      return finishGate({ run: false, reason: 'deferred', approvalId: id }, 'deferred_card', {
        reasonCode,
        approvalId: id,
      });
    }
    const waitStartedAt = Date.now();
    const timer =
      expiresAt === null ? undefined : setTimeout(() => this.expire(id), expiresAt - now);
    const abort = () => this.close(id, 'void', 'cancelled');
    options.signal?.addEventListener('abort', abort, { once: true });
    const { row, auditId, feedback } = await settled!;
    const waitMs = Math.max(0, Date.now() - waitStartedAt);
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);

    if (row.state === 'approved') {
      if (options.signal?.aborted || (options.stillCurrent && !(await options.stillCurrent()))) {
        this.voidApproved(id, auditId);
        return finishGate({ run: false, reason: 'void', auditId, approvalId: id }, 'void_stale', {
          reasonCode,
          approvalId: id,
          waitMs,
        });
      }
      if (options.signal?.aborted) {
        this.voidApproved(id, auditId);
        return finishGate({ run: false, reason: 'void', auditId, approvalId: id }, 'void_stale', {
          reasonCode,
          approvalId: id,
          waitMs,
        });
      }
      return finishGate(
        {
          run: true,
          auditId,
          decidedBy: 'user',
          approvalId: id,
          ...(row.edited_content === null ? {} : { content: row.edited_content }),
        },
        'ask_card',
        { reasonCode, approvalId: id, waitMs },
      );
    }
    if (row.state === 'void' && row.answer === 'revise') {
      return finishGate(
        {
          run: false,
          reason: 'revised',
          approvalId: id,
          ...(feedback ? { feedback } : {}),
        },
        'ask_card',
        { reasonCode, approvalId: id, waitMs },
      );
    }
    const reason =
      row.state === 'void' ? 'cancelled' : row.state === 'expired' ? 'expired' : 'denied';
    return finishGate({ run: false, reason, auditId, approvalId: id }, 'ask_card', {
      reasonCode,
      approvalId: id,
      waitMs,
    });
  }

  /** Record what came of an action the gate let through. */
  settle(auditId: number, outcome: 'done' | 'failed', detail?: string): void {
    this.ledger.audit.settle(auditId, outcome, detail);
  }

  /** Link an auto-started task id onto its originating proposal audit entry. */
  linkAuditTask(auditId: number, taskId: string): void {
    this.ledger.audit.linkSubjectTask(auditId, taskId);
  }

  /** Register post-decision async work for a task proposal so `decideAsync` returns the settled state. */
  registerProposalSettlement(approvalId: string, work: Promise<unknown>): void {
    const tracked = work.then(
      () => undefined,
      () => undefined,
    );
    this.settling.set(approvalId, tracked);
    void tracked.finally(() => {
      if (this.settling.get(approvalId) === tracked) this.settling.delete(approvalId);
    });
  }

  /** Update a task proposal's live outcome (e.g. `started` with created `taskId`) and emit an event. */
  settleProposal(
    approvalId: string,
    update: {
      state: TaskProposalState;
      taskId?: string;
      feedback?: string;
      goal?: string;
      summary?: string;
    },
    now = Date.now(),
  ): Approval | undefined {
    return this.ledger.atomic(() => {
      const row = this.row(approvalId);
      if (!row || !this.proposalRow(approvalId)) return undefined;
      this.ledger.db
        .prepare(
          `UPDATE task_proposal
           SET state = ?, task_id = COALESCE(?, task_id), feedback = COALESCE(?, feedback),
               goal = COALESCE(?, goal), summary = COALESCE(?, summary), settled_at = ?
           WHERE approval_id = ?`,
        )
        .run(
          update.state,
          update.taskId ?? null,
          update.feedback ?? null,
          update.goal ?? null,
          update.summary ?? null,
          now,
          approvalId,
        );
      if (update.taskId) {
        this.ledger.audit.linkApprovalTask(approvalId, update.taskId);
      }
      if (update.state === 'void') {
        this.ledger.audit.setProposalOutcomeByApproval(approvalId, 'void');
      }
      const approval = this.toPublicApproval(row);
      this.ledger.events.append({ type: 'approval.updated', approval }, now);
      return approval;
    });
  }

  /**
   * The user's answer to a card. `content` is the changed content of an editable card confirmed
   * once; `feedback` is the user's revision comment when answering `revise` on a task proposal.
   */
  decide(
    id: string,
    answer: ApprovalAnswer,
    contentOrOptions?:
      | string
      | {
          content?: string;
          feedback?: string;
          repositories?: TaskRepositoryChoice[];
        },
  ): Approval {
    const content =
      typeof contentOrOptions === 'string' ? contentOrOptions : contentOrOptions?.content;
    const rawFeedback =
      typeof contentOrOptions === 'string' ? undefined : contentOrOptions?.feedback;
    const chosenRepos =
      typeof contentOrOptions === 'string' ? undefined : contentOrOptions?.repositories;
    const row = this.row(id);
    if (!row) throw new ApprovalError(404, t('approval.notFound'));
    if (row.state !== 'waiting') throw new ApprovalError(409, t('approval.settled'));
    const hasProposal = this.proposalRow(id) !== undefined;
    if (answer === 'revise') {
      if (!hasProposal || row.routine_id)
        throw new ApprovalError(400, t('taskProposal.reviseOnlyProposal'));
      if (content !== undefined || chosenRepos !== undefined)
        throw new ApprovalError(400, t('approval.notEditable'));
      const feedback = rawFeedback?.trim() ?? '';
      if (!feedback) throw new ApprovalError(400, t('taskProposal.feedbackEmpty'));
      if (feedback.length > FEEDBACK_MAX)
        throw new ApprovalError(400, t('taskProposal.feedbackTooLong', { max: FEEDBACK_MAX }));
      const closed = this.close(id, 'void', 'user', 'revise', undefined, feedback)!;
      return this.toPublicApproval(closed);
    }
    if (rawFeedback !== undefined) throw new ApprovalError(400, t('approval.badAnswer'));
    if ((row.confirm_floor === 1 || hasProposal) && (answer === 'task' || answer === 'always'))
      throw new ApprovalError(400, t('approval.floorOnce'));
    if (row.once_only === 1 && (answer === 'task' || answer === 'always'))
      throw new ApprovalError(
        400,
        t(row.actor.startsWith('worker:') ? 'approval.onceOnly' : 'approval.noStandingGrant'),
      );
    let edited: string | undefined;
    if (content !== undefined) {
      if (answer !== 'once' || row.edit_max === null)
        throw new ApprovalError(400, t('approval.notEditable'));
      edited = content.trim();
      if (!edited) throw new ApprovalError(400, t('approval.editEmpty'));
      if (edited.length > row.edit_max)
        throw new ApprovalError(400, t('approval.editTooLong', { max: row.edit_max }));
      const baseline = hasProposal ? (this.proposalRow(id)?.goal ?? row.preview) : row.preview;
      if (edited === baseline) edited = undefined;
    }
    if (chosenRepos !== undefined) this.chooseRepositories(id, answer, chosenRepos);
    const closed = this.close(
      id,
      answer === 'deny' ? 'denied' : 'approved',
      'user',
      answer,
      edited,
    )!;
    return this.toPublicApproval(closed);
  }

  /**
   * The repositories the user kept on a task proposal card, for this task alone: only ones already
   * on the card, at least one to change. The proposal then shows, and starts, exactly these.
   */
  private chooseRepositories(
    id: string,
    answer: ApprovalAnswer,
    chosen: readonly TaskRepositoryChoice[],
  ): void {
    const proposal = this.proposal(id);
    const offered = proposal?.repositories ?? [];
    if (answer !== 'once' || offered.length === 0)
      throw new ApprovalError(400, t('approval.notEditable'));
    const picked = new Map<string, TaskRepositoryChoice['access']>();
    for (const repo of chosen) {
      if (picked.has(repo.name)) throw new ApprovalError(400, t('approval.badAnswer'));
      if (!offered.some((o) => o.name === repo.name))
        throw new ApprovalError(400, t('taskProposal.repoNotOffered', { repo: repo.name }));
      picked.set(repo.name, repo.access);
    }
    if (![...picked.values()].includes('write'))
      throw new ApprovalError(400, t('task.repos.noWritable'));
    const kept = offered
      .filter((o) => picked.has(o.name))
      .map((o) => ({ ...o, access: picked.get(o.name)! }));
    this.ledger.db
      .prepare('UPDATE task_proposal SET repositories = ? WHERE approval_id = ?')
      .run(JSON.stringify(kept), id);
  }

  /** Answer a card and await any task-proposal settlement (so `proposal.taskId` is ready in the response). */
  async decideAsync(
    id: string,
    answer: ApprovalAnswer,
    options?: {
      content?: string;
      feedback?: string;
      repositories?: TaskRepositoryChoice[];
    },
  ): Promise<Approval> {
    const decided = this.decide(id, answer, options);
    const pending = this.settling.get(id);
    if (pending) await pending;
    return this.read(id) ?? decided;
  }

  read(id: string): Approval | undefined {
    const row = this.row(id);
    return row && this.toPublicApproval(row);
  }

  /** Waiting cards, oldest first. */
  list(): Approval[] {
    return (
      this.ledger.db
        .prepare("SELECT * FROM approval WHERE state = 'waiting' ORDER BY created_at, id")
        .all() as unknown as Row[]
    ).map((row) => this.toPublicApproval(row));
  }

  /** Recent approval/denial history for a task (newest up to `limit`, returned chronologically). */
  forTask(
    taskId: string,
    limit = 10,
  ): {
    total: number;
    approved: number;
    denied: number;
    waiting: number;
    expired: number;
    void: number;
    recent: {
      id: string;
      tool: string;
      what: string;
      state: Approval['state'];
      answer?: Approval['answer'];
      decidedBy?: string;
      reasonCode?: ApprovalReasonCode;
      onceOnly: boolean;
      createdAt: string;
      decidedAt?: string;
    }[];
  } {
    const counts = this.ledger.db
      .prepare('SELECT state, COUNT(*) AS n FROM approval WHERE task_id = ? GROUP BY state')
      .all(taskId) as unknown as { state: Approval['state']; n: number }[];
    const tally = { approved: 0, denied: 0, waiting: 0, expired: 0, void: 0 };
    let total = 0;
    for (const c of counts) {
      total += c.n;
      if (c.state in tally) tally[c.state] = c.n;
    }
    if (total === 0) return { total: 0, ...tally, recent: [] };
    const rows = (
      this.ledger.db
        .prepare(
          'SELECT * FROM approval WHERE task_id = ? ORDER BY created_at DESC, id DESC LIMIT ?',
        )
        .all(taskId, limit) as unknown as Row[]
    ).reverse();
    return {
      total,
      ...tally,
      recent: rows.map((row) => {
        const reasonCode = isApprovalReasonCode(row.reason_code) ? row.reason_code : undefined;
        return {
          id: row.id,
          tool: row.tool,
          what: row.what,
          state: row.state,
          ...(row.answer === null ? {} : { answer: row.answer }),
          ...(row.decided_by === null ? {} : { decidedBy: row.decided_by }),
          ...(reasonCode ? { reasonCode } : {}),
          onceOnly: row.once_only === 1,
          createdAt: iso(row.created_at),
          ...(row.decided_at === null ? {} : { decidedAt: iso(row.decided_at) }),
        };
      }),
    };
  }

  /** True when another active (`queued` / `running` / `waiting`) task targets the same repository. */
  private hasActiveTaskForRepo(repository: string): boolean {
    const wanted = repository.trim().toLowerCase();
    if (!wanted) return false;
    const row = this.ledger
      .stmt(
        `SELECT 1 AS hit FROM task
         WHERE status NOT IN ('done', 'failed', 'stopped')
           AND LOWER(TRIM(COALESCE(repo_name, repository))) = ?
         LIMIT 1`,
      )
      .get(wanted) as { hit: number } | undefined;
    return row !== undefined;
  }

  /** A task's user intent (never external logs), for the approval model; undefined for anything else. */
  private taskIntent(taskId: string): string | undefined {
    const task = this.ledger.tasks.get(taskId);
    if (!task) return undefined;
    return task.intent ?? [task.title, task.goal].join('\n');
  }

  private matchingGrantId(scope: string, taskId: string): number | undefined {
    const row = this.ledger.db
      .prepare(
        'SELECT id FROM approval_grant WHERE scope = ? AND (task_id IS NULL OR task_id = ?) ORDER BY id DESC LIMIT 1',
      )
      .get(scope, taskId) as { id: number } | undefined;
    return row?.id;
  }

  private row(id: string): Row | undefined {
    return this.ledger.db.prepare('SELECT * FROM approval WHERE id = ?').get(id) as Row | undefined;
  }

  private proposalRow(approvalId: string): TaskProposalRow | undefined {
    return this.ledger.db
      .prepare('SELECT * FROM task_proposal WHERE approval_id = ?')
      .get(approvalId) as TaskProposalRow | undefined;
  }

  private proposal(approvalId: string): TaskProposal | undefined {
    const found = this.proposalRow(approvalId);
    return found ? toTaskProposal(found) : undefined;
  }

  /** Internal handoff metadata persisted for a task proposal (used by "改一下" revision prompts). */
  proposalHandoffMeta(approvalId: string): TaskProposalHandoffMeta {
    return parseHandoffMeta(this.proposalRow(approvalId)?.handoff_meta);
  }

  private expire(id: string): void {
    this.close(id, 'expired', 'timeout');
  }

  /**
   * Settle a waiting card: write its state, the audit row and any grant, take it out of Needs
   * you, and tell clients and the waiting request. Undefined when it was no longer waiting.
   */
  private close(
    id: string,
    state: 'approved' | 'denied' | 'expired' | 'void',
    decidedBy: 'user' | 'timeout' | 'cancelled' | 'restart',
    answer?: ApprovalAnswer,
    content?: string,
    feedback?: string,
  ): Row | undefined {
    const now = Date.now();
    return this.ledger.atomic(() => {
      const before = this.row(id);
      if (!before || before.state !== 'waiting') return undefined;
      const hasProposal = this.proposalRow(id) !== undefined;
      const reasonCode = isApprovalReasonCode(before.reason_code) ? before.reason_code : undefined;
      const approvalMode = isApprovalMode(before.approval_mode) ? before.approval_mode : undefined;
      const proposalOutcome: TaskProposalOutcome | undefined = hasProposal
        ? state === 'approved'
          ? 'approved'
          : state === 'denied'
            ? 'skipped'
            : state === 'expired'
              ? 'expired'
              : state === 'void' && answer === 'revise'
                ? 'revised'
                : 'void'
        : undefined;
      let auditId: number | null = null;
      if (state !== 'void' || (hasProposal && answer === 'revise')) {
        auditId = this.ledger.audit.record(
          {
            taskId: before.task_id,
            actor: before.actor,
            tool: before.tool,
            effect: before.effect,
            what: before.what,
            target: before.target,
            decision: state === 'void' ? 'revised' : state,
            decidedBy: decidedBy === 'user' ? 'user' : 'timeout',
            scope: before.scope,
            ...(reasonCode ? { reasonCode } : {}),
            ...(approvalMode ? { approvalMode } : {}),
            approvalId: id,
            ...(hasProposal ? { proposalCreatedAt: new Date(before.created_at) } : {}),
            ...(proposalOutcome ? { proposalOutcome } : {}),
            reversible: before.reversible === 1,
            confirmFloor: before.confirm_floor === 1,
          },
          now,
        );
      }
      if (hasProposal && proposalOutcome) {
        this.ledger.audit.setProposalOutcomeByApproval(id, proposalOutcome);
      }
      this.ledger.db
        .prepare(
          'UPDATE approval SET state = ?, answer = ?, decided_by = ?, decided_at = ?, audit_id = ?, edited_content = ? WHERE id = ?',
        )
        .run(state, answer ?? null, decidedBy, now, auditId, content ?? null, id);
      if (state === 'approved' && (answer === 'task' || answer === 'always')) {
        this.ledger.db
          .prepare(
            'INSERT INTO approval_grant (scope, task_id, approval_id, created_at) VALUES (?, ?, ?, ?)',
          )
          .run(before.scope, answer === 'task' ? before.task_id : null, id, now);
        // Settings lists the grants.
        this.ledger.events.append({ type: 'settings.changed' }, now);
      }
      if (this.proposalRow(id)) {
        const nextProposalState: TaskProposalState | undefined =
          state === 'denied'
            ? 'skipped'
            : state === 'expired'
              ? 'expired'
              : state === 'void' && answer === 'revise'
                ? 'revised'
                : state === 'void'
                  ? 'void'
                  : undefined;
        if (nextProposalState) {
          this.ledger.db
            .prepare(
              'UPDATE task_proposal SET state = ?, feedback = COALESCE(?, feedback), settled_at = ? WHERE approval_id = ?',
            )
            .run(nextProposalState, feedback ?? null, now, id);
        }
      }
      const timer = this.deferredTimers.get(id);
      if (timer) {
        clearTimeout(timer);
        this.deferredTimers.delete(id);
      }
      this.ledger.needsYou.remove(`approval:${id}`, now);
      const row = this.row(id)!;
      this.ledger.events.append(
        { type: 'approval.updated', approval: this.toPublicApproval(row) },
        now,
      );
      if (this.ledger.proactivity.deferred.hasWaiting(id)) {
        this.ledger.inbox.enqueue({
          kind: 'approval_resolved',
          trustLevel: 'first_party',
          dedupeKey: `approval:${id}`,
          payload: {
            approvalId: id,
            state,
            answer: answer ?? null,
            decidedBy,
            auditId,
            editedContent: content ?? null,
          },
          now,
        });
      }
      const resolve = this.waiting.get(id);
      this.waiting.delete(id);
      if (resolve)
        this.ledger.afterCommit(() =>
          resolve({ row, auditId: auditId ?? 0, ...(feedback ? { feedback } : {}) }),
        );
      return row;
    });
  }

  /** Approved, but the world changed before it ran: nothing runs, and a new card replaces it. */
  voidApproved(id: string, auditId: number): void {
    const now = Date.now();
    this.ledger.atomic(() => {
      this.ledger.db
        .prepare("UPDATE approval SET state = 'void', decided_at = ? WHERE id = ?")
        .run(now, id);
      // Roll back any standing grant created by this voided approval so a stale card never
      // leaves an active grant behind.
      const deleted = this.ledger.db
        .prepare('DELETE FROM approval_grant WHERE approval_id = ?')
        .run(id);
      if (Number(deleted.changes) > 0) {
        this.ledger.events.append({ type: 'settings.changed' }, now);
      }
      if (this.proposalRow(id)) {
        this.ledger.db
          .prepare("UPDATE task_proposal SET state = 'void', settled_at = ? WHERE approval_id = ?")
          .run(now, id);
        this.ledger.audit.setProposalOutcomeByApproval(id, 'void');
      }
      this.ledger.audit.settle(auditId, 'failed', t('approval.voided'), now);
      this.ledger.events.append(
        { type: 'approval.updated', approval: this.toPublicApproval(this.row(id)!) },
        now,
      );
    });
  }

  /**
   * Reconcile cards left waiting from before a restart:
   * - Ephemeral in-memory cards have no waiting caller anymore and are voided immediately.
   * - Durable `deferred_call` cards survive restarts: unexpired ones stay waiting with re-armed
   *   expiry timers; overdue ones expire fail-closed.
   * - Any `deferred_call` caught mid-execution (`resuming`) fails closed to `void` so an action
   *   with unknown outcome is never silently re-run.
   */
  private voidLeftovers(): void {
    const now = Date.now();
    for (const stuck of this.ledger.proactivity.deferred.listByState('resuming')) {
      this.ledger.proactivity.deferred.setState(stuck.approvalId, 'void', now);
    }
    const rows = this.ledger.db
      .prepare("SELECT id, expires_at FROM approval WHERE state = 'waiting'")
      .all() as unknown as { id: string; expires_at: number | null }[];
    for (const { id, expires_at } of rows) {
      if (!this.ledger.proactivity.deferred.hasWaiting(id)) {
        this.close(id, 'void', 'restart');
        continue;
      }
      if (expires_at !== null && expires_at <= now) {
        this.close(id, 'expired', 'timeout');
        continue;
      }
      if (expires_at !== null) {
        this.armDeferredExpiry(id, expires_at - now);
      }
    }
  }
}
