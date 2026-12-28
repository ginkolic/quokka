// The conversation with the main assistant, in the ledger. Each row keeps the message as the model
// sees it, for the next reply's context, and what the user sees. Every message the user sees is an
// `assistant.message` event in the same transaction.
import type {
  ChatAbout,
  ChatActivity,
  ChatAttachment,
  ChatMessage,
  ChatRefs,
  ChatRole,
  RoutineKind,
  TaskProposal,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { Ledger } from '../platform/ledger.ts';
import { VOLATILE_SNAPSHOT_TOOLS } from './context.ts';
import { toTaskProposal, type TaskProposalRow } from './proposal.ts';

/** Meta and mutating tools whose boilerplate confirmations should not bloat FTS5 history search. */
const SKIP_FTS_TOOLS = new Set([
  ...VOLATILE_SNAPSHOT_TOOLS,
  'search_history',
  'read_history',
  'read_memory',
  'save_memory',
  'forget_memory',
  'start_task',
  'stop_task',
  'mark_done',
  'dismiss_item',
  'create_routine',
  'delete_routine',
]);

export type StoredRole = ChatRole | 'toolResult';
export type ChatContextScope = 'main' | 'routine';

interface Row {
  id: number;
  at: number;
  role: StoredRole;
  body: string;
  text: string;
  activity: string | null;
  error: string | null;
  task_ids: string | null;
  routine_id: string | null;
  routine_title: string | null;
  routine_kind: RoutineKind | null;
  about_kind: ChatAbout['kind'] | null;
  about_id: string | null;
  about_title: string | null;
  refs: string | null;
  context_scope: ChatContextScope;
}

interface AttachmentRow {
  id: string;
  message_id: number | null;
  kind: 'image' | 'file' | null;
  filename: string | null;
  mime_type: string;
  bytes: number;
  width: number | null;
  height: number | null;
}

export interface NewChatRow {
  role: StoredRole;
  /** The message as the model sees it. */
  body: unknown;
  text: string;
  /** Uploaded attachment ids to bind to this message in the same transaction. */
  attachmentIds?: string[];
  activity?: ChatActivity[];
  error?: string;
  taskIds?: string[];
  /** A routine's message, such as the brief, a reminder, or a check trigger. */
  routineId?: string;
  routineTitle?: string;
  routineKind?: RoutineKind;
  /** For a user message: the card or Needs you item it asks about. */
  about?: ChatAbout;
  /** For a user message: explicit project/repository and/or skill references picked in the composer. */
  refs?: ChatRefs;
  /** Approval ids of task proposals raised during this turn, bound to this message atomically. */
  proposalIds?: string[];
  /** Whether this row belongs to the main conversation context or an isolated routine run. */
  contextScope?: ChatContextScope;
  /**
   * Model-context-only row (such as a task proposal settlement notice whose outcome is already
   * shown on the proposal card): kept for LLM context, omitted from visible chat and SSE events.
   */
  internal?: boolean;
}

export interface StoredMessage {
  id: number;
  at: number;
  role: StoredRole;
  body: unknown;
  /** What the user sees: for a user message, exactly what they typed. */
  text: string;
  contextScope: ChatContextScope;
  taskIds?: string[];
  routineId?: string;
  routineTitle?: string;
  refs?: ChatRefs;
  /** Structural first-party reference pointer (kind & id only; never untrusted external title). */
  about?: { kind: ChatAbout['kind']; id: string };
}

const iso = (ms: number) => new Date(ms).toISOString();

function toAttachment(row: AttachmentRow): ChatAttachment {
  const kind: 'image' | 'file' =
    row.kind === 'file'
      ? 'file'
      : row.kind === 'image'
        ? 'image'
        : row.mime_type.startsWith('image/')
          ? 'image'
          : 'file';
  return {
    id: row.id,
    kind,
    ...(row.filename === null ? {} : { filename: row.filename }),
    mimeType: row.mime_type,
    bytes: row.bytes,
    ...(row.width === null ? {} : { width: row.width }),
    ...(row.height === null ? {} : { height: row.height }),
  };
}

function toMessage(
  row: Row,
  attachments: ChatAttachment[] = [],
  proposals: TaskProposal[] = [],
): ChatMessage {
  const activity = row.activity ? (JSON.parse(row.activity) as ChatActivity[]) : [];
  const taskIds = row.task_ids ? (JSON.parse(row.task_ids) as string[]) : [];
  const refs = row.refs ? (JSON.parse(row.refs) as ChatRefs) : undefined;
  return {
    id: row.id,
    at: iso(row.at),
    role: row.role as ChatRole,
    text: row.text,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(activity.length > 0 ? { activity } : {}),
    ...(row.error === null ? {} : { error: row.error }),
    ...(taskIds.length > 0 ? { taskIds } : {}),
    ...(row.routine_id === null ? {} : { routineId: row.routine_id }),
    ...(row.routine_title === null ? {} : { routineTitle: row.routine_title }),
    ...(row.routine_kind === null ? {} : { routineKind: row.routine_kind }),
    ...(row.about_kind === null
      ? {}
      : { about: { kind: row.about_kind, id: row.about_id ?? '', title: row.about_title ?? '' } }),
    ...(refs ? { refs } : {}),
    ...(proposals.length > 0 ? { proposals } : {}),
  };
}

/** Whether a notice's text is the one posted when the task titled `title` ended or paused. */
function saysTaskEnded(text: string, title: string): boolean {
  const said = text.trim();
  return (
    said === t('assistant.notice.taskDoneNoSummary', { title }) ||
    said === t('assistant.notice.taskStopped', { title }) ||
    said.startsWith(t('assistant.notice.taskDone', { title, summary: '' })) ||
    said.startsWith(t('assistant.notice.taskFailed', { title, reason: '' })) ||
    said.startsWith(t('assistant.notice.taskPendingNext', { title, headline: '' }))
  );
}

export class ChatStore {
  private readonly ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  /** Record a newly uploaded attachment, initially unbound until attached to a message. */
  addAttachment(attachment: ChatAttachment, now = Date.now()): ChatAttachment {
    const kind = attachment.kind ?? (attachment.mimeType.startsWith('image/') ? 'image' : 'file');
    this.ledger.db
      .prepare(
        `INSERT INTO chat_attachment (id, message_id, kind, filename, mime_type, bytes, width, height, created_at)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        attachment.id,
        kind,
        attachment.filename ?? null,
        attachment.mimeType,
        attachment.bytes,
        attachment.width ?? null,
        attachment.height ?? null,
        now,
      );
    return { ...attachment, kind };
  }

  getAttachment(id: string): (ChatAttachment & { messageId?: number }) | undefined {
    const row = this.ledger.db
      .prepare(
        'SELECT id, message_id, kind, filename, mime_type, bytes, width, height FROM chat_attachment WHERE id = ?',
      )
      .get(id) as unknown as AttachmentRow | undefined;
    if (!row) return undefined;
    return {
      ...toAttachment(row),
      ...(row.message_id === null ? {} : { messageId: row.message_id }),
    };
  }

  /** Mark attachments as referenced by a task turn/queue so orphan cleanup keeps them on disk. */
  bindAttachmentsToTask(ids: readonly string[]): void {
    if (ids.length === 0) return;
    const stmt = this.ledger.db.prepare(
      'UPDATE chat_attachment SET bound_to_task = 1 WHERE id = ?',
    );
    for (const id of ids) stmt.run(id);
  }

  /** Delete specific unbound attachments by id and return those that were removed. */
  deleteUnboundAttachments(ids: readonly string[]): string[] {
    if (ids.length === 0) return [];
    return this.ledger.atomic(() => {
      const stmt = this.ledger.db.prepare(
        'DELETE FROM chat_attachment WHERE id = ? AND message_id IS NULL AND bound_to_task = 0',
      );
      const removed: string[] = [];
      for (const id of ids) {
        if (Number(stmt.run(id).changes) > 0) removed.push(id);
      }
      return removed;
    });
  }

  /** Delete unbound attachments older than `beforeMs` and return their ids for file removal. */
  pruneOrphanAttachments(beforeMs: number): string[] {
    return this.ledger.atomic(() => {
      const rows = this.ledger.db
        .prepare(
          'SELECT id FROM chat_attachment WHERE message_id IS NULL AND bound_to_task = 0 AND created_at < ?',
        )
        .all(beforeMs) as unknown as { id: string }[];
      if (rows.length === 0) return [];
      this.ledger.db
        .prepare(
          'DELETE FROM chat_attachment WHERE message_id IS NULL AND bound_to_task = 0 AND created_at < ?',
        )
        .run(beforeMs);
      return rows.map((r) => r.id);
    });
  }

  /** When the user last said something in the conversation, in ms. */
  lastUserAt(): number | undefined {
    const row = this.ledger
      .stmt(
        `SELECT at FROM chat_message WHERE context_scope = 'main' AND role = 'user'
         ORDER BY id DESC LIMIT 1`,
      )
      .get() as { at: number } | undefined;
    return row?.at;
  }

  /** Keep a message; one the user sees is also an event. */
  append(row: NewChatRow, now = Date.now()): ChatMessage {
    const scope: ChatContextScope = row.contextScope ?? 'main';
    return this.ledger.atomic(() => {
      const refsJson = row.refs ? JSON.stringify(row.refs) : null;
      const result = this.ledger.db
        .prepare(
          `INSERT INTO chat_message
             (at, role, body, text, activity, error, task_ids, routine_id, routine_title,
              routine_kind, about_kind, about_id, about_title, refs, context_scope, internal)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          now,
          row.role,
          JSON.stringify(row.body),
          row.text,
          row.activity && row.activity.length > 0 ? JSON.stringify(row.activity) : null,
          row.error ?? null,
          row.taskIds && row.taskIds.length > 0 ? JSON.stringify(row.taskIds) : null,
          row.routineId ?? null,
          row.routineTitle ?? null,
          row.routineKind ?? null,
          row.about?.kind ?? null,
          row.about?.id ?? null,
          row.about?.title ?? null,
          refsJson,
          scope,
          row.internal ? 1 : 0,
        );
      const messageId = Number(result.lastInsertRowid);
      const attachments: ChatAttachment[] = [];
      if (row.attachmentIds && row.attachmentIds.length > 0) {
        const bind = this.ledger.db.prepare(
          'UPDATE chat_attachment SET message_id = ? WHERE id = ? AND message_id IS NULL',
        );
        const read = this.ledger.db.prepare(
          'SELECT id, message_id, kind, filename, mime_type, bytes, width, height FROM chat_attachment WHERE id = ?',
        );
        for (const id of row.attachmentIds) {
          const bound = bind.run(messageId, id);
          if (Number(bound.changes) !== 1) throw new Error(`attachment unavailable: ${id}`);
          const found = read.get(id) as unknown as AttachmentRow;
          attachments.push(toAttachment(found));
        }
      }
      const proposals: TaskProposal[] = [];
      if (row.proposalIds && row.proposalIds.length > 0) {
        const bind = this.ledger.db.prepare(
          'UPDATE task_proposal SET message_id = ? WHERE approval_id = ? AND message_id IS NULL',
        );
        const read = this.ledger.db.prepare('SELECT * FROM task_proposal WHERE approval_id = ?');
        for (const approvalId of row.proposalIds) {
          bind.run(messageId, approvalId);
          const found = read.get(approvalId) as unknown as TaskProposalRow | undefined;
          if (found) proposals.push(toTaskProposal(found));
        }
      }
      const message = toMessage(
        {
          id: messageId,
          at: now,
          role: row.role,
          body: '',
          text: row.text,
          activity: row.activity && row.activity.length > 0 ? JSON.stringify(row.activity) : null,
          error: row.error ?? null,
          task_ids: row.taskIds && row.taskIds.length > 0 ? JSON.stringify(row.taskIds) : null,
          routine_id: row.routineId ?? null,
          routine_title: row.routineTitle ?? null,
          routine_kind: row.routineKind ?? null,
          about_kind: row.about?.kind ?? null,
          about_id: row.about?.id ?? null,
          about_title: row.about?.title ?? null,
          refs: refsJson,
          context_scope: scope,
        },
        attachments,
        proposals,
      );
      if (row.role !== 'toolResult' && !row.internal) {
        const activityText = (row.activity ?? []).map((a) => a.label).join(' ');
        const indexContent = [row.text, activityText].filter(Boolean).join('\n').trim();
        if (indexContent && scope === 'main') {
          this.ledger.history.index({
            kind: 'chat',
            id: String(messageId),
            ...(row.routineId ? { refId: row.routineId } : {}),
            title: row.routineTitle ?? row.about?.title ?? row.role,
            content: indexContent,
            at: now,
          });
        }
        this.ledger.events.append({ type: 'assistant.message', message }, now);
      } else if (
        row.role === 'toolResult' &&
        scope === 'main' &&
        row.body &&
        typeof row.body === 'object'
      ) {
        // Index non-volatile tool outputs so omitted/folded toolResults remain searchable via FTS5
        // (PRODUCT 3.4) and can be retrieved by id with read_history(kind="chat", id="...").
        const tr = row.body as {
          toolName?: unknown;
          isError?: unknown;
          content?: { type?: unknown; text?: unknown }[];
        };
        const toolName = typeof tr.toolName === 'string' ? tr.toolName : '';
        if (tr.isError !== true && (!toolName || !SKIP_FTS_TOOLS.has(toolName))) {
          const textOut = Array.isArray(tr.content)
            ? tr.content
                .flatMap((b) =>
                  b && b.type === 'text' && typeof b.text === 'string' ? [b.text] : [],
                )
                .join('\n')
                .trim()
            : '';
          if (textOut) {
            this.ledger.history.index({
              kind: 'chat',
              id: String(messageId),
              title: toolName ? `toolResult:${toolName}` : 'toolResult',
              content: textOut,
              at: now,
            });
          }
        }
      }
      return message;
    });
  }

  /**
   * Read a page of visible messages (excluding toolResult and internal notices), oldest first.
   * Pass `before` (message id) to page earlier history; `hasMore` is true when older rows remain.
   */
  page(options?: { before?: number; limit?: number }): {
    messages: ChatMessage[];
    hasMore: boolean;
  } {
    const limit = Math.max(1, Math.min(Math.trunc(options?.limit ?? 200), 200));
    const fetchCount = limit + 1;
    const rawRows = (options?.before !== undefined
      ? this.ledger
          .stmt(
            `SELECT id, at, role, text, activity, error, task_ids, routine_id, routine_title, routine_kind, about_kind, about_id, about_title, refs, context_scope
               FROM chat_message
               WHERE role != 'toolResult' AND internal = 0 AND id < ?
               ORDER BY id DESC LIMIT ?`,
          )
          .all(options.before, fetchCount)
      : this.ledger
          .stmt(
            `SELECT id, at, role, text, activity, error, task_ids, routine_id, routine_title, routine_kind, about_kind, about_id, about_title, refs, context_scope
               FROM chat_message
               WHERE role != 'toolResult' AND internal = 0
               ORDER BY id DESC LIMIT ?`,
          )
          .all(fetchCount)) as unknown as Row[];
    const hasMore = rawRows.length > limit;
    const rows = (hasMore ? rawRows.slice(0, limit) : rawRows).reverse();
    if (rows.length === 0) return { messages: [], hasMore: false };
    const byMessage = new Map<number, ChatAttachment[]>();
    const placeholders = rows.map(() => '?').join(', ');
    const attRows = this.ledger.db
      .prepare(
        `SELECT id, message_id, kind, filename, mime_type, bytes, width, height
         FROM chat_attachment
         WHERE message_id IN (${placeholders})
         ORDER BY rowid`,
      )
      .all(...rows.map((r) => r.id)) as unknown as AttachmentRow[];
    for (const att of attRows) {
      if (att.message_id === null) continue;
      const list = byMessage.get(att.message_id) ?? [];
      list.push(toAttachment(att));
      byMessage.set(att.message_id, list);
    }
    const byProposal = new Map<number, TaskProposal[]>();
    const propRows = this.ledger.db
      .prepare(
        `SELECT * FROM task_proposal
         WHERE message_id IN (${placeholders})
         ORDER BY rowid`,
      )
      .all(...rows.map((r) => r.id)) as unknown as TaskProposalRow[];
    for (const prop of propRows) {
      if (prop.message_id === null) continue;
      const list = byProposal.get(prop.message_id) ?? [];
      list.push(toTaskProposal(prop));
      byProposal.set(prop.message_id, list);
    }
    return {
      messages: rows.map((row) => toMessage(row, byMessage.get(row.id), byProposal.get(row.id))),
      hasMore,
    };
  }

  /** The latest messages the user sees, oldest first. Excludes multi-MB `body` payloads. */
  recent(limit = 200): ChatMessage[] {
    return this.page({ limit }).messages;
  }

  /** One visible message by id (never a toolResult or internal notice), with its attachments and proposals. */
  get(id: number): ChatMessage | undefined {
    const row = this.ledger
      .stmt(
        `SELECT id, at, role, text, activity, error, task_ids, routine_id, routine_title, routine_kind, about_kind, about_id, about_title, refs, context_scope
         FROM chat_message WHERE id = ? AND role != 'toolResult' AND internal = 0`,
      )
      .get(id) as unknown as Row | undefined;
    if (!row) return undefined;
    const attRows = this.ledger.db
      .prepare(
        `SELECT id, message_id, kind, filename, mime_type, bytes, width, height
         FROM chat_attachment
         WHERE message_id = ?
         ORDER BY rowid`,
      )
      .all(row.id) as unknown as AttachmentRow[];
    const propRows = this.ledger.db
      .prepare('SELECT * FROM task_proposal WHERE message_id = ? ORDER BY rowid')
      .all(row.id) as unknown as TaskProposalRow[];
    return toMessage(row, attRows.map(toAttachment), propRows.map(toTaskProposal));
  }

  /**
   * Whether `message` says a task ended and an earlier visible message already said so. The app
   * shows each new result on the task's one card and line; a channel such as Feishu cannot replace
   * what it sent, so it gets only the first.
   */
  isRepeatedTaskEnding(message: ChatMessage): boolean {
    if (message.role !== 'notice' || message.routineId || message.taskIds?.length !== 1) {
      return false;
    }
    const title = this.ledger.tasks.get(message.taskIds[0]!)?.title;
    if (title === undefined || !saysTaskEnded(message.text, title)) return false;
    const earlier = this.ledger
      .stmt(
        `SELECT text FROM chat_message
         WHERE role = 'notice'
           AND internal = 0
           AND routine_id IS NULL
           AND task_ids = ?
           AND id < ?`,
      )
      .all(JSON.stringify(message.taskIds), message.id) as unknown as { text: string }[];
    return earlier.some((row) => saysTaskEnded(row.text, title));
  }

  private toStored(
    row: Pick<
      Row,
      | 'id'
      | 'at'
      | 'role'
      | 'body'
      | 'text'
      | 'task_ids'
      | 'context_scope'
      | 'routine_id'
      | 'routine_title'
      | 'refs'
    > &
      Partial<Pick<Row, 'about_kind' | 'about_id'>>,
  ): StoredMessage {
    const taskIds = row.task_ids ? (JSON.parse(row.task_ids) as string[]) : [];
    const refs = row.refs ? (JSON.parse(row.refs) as ChatRefs) : undefined;
    const about =
      row.about_kind && row.about_id ? { kind: row.about_kind, id: row.about_id } : undefined;
    return {
      id: row.id,
      at: row.at,
      role: row.role,
      body: JSON.parse(row.body),
      text: row.text,
      contextScope: row.context_scope,
      ...(taskIds.length > 0 ? { taskIds } : {}),
      ...(row.routine_id === null ? {} : { routineId: row.routine_id }),
      ...(row.routine_title === null ? {} : { routineTitle: row.routine_title }),
      ...(refs ? { refs } : {}),
      ...(about ? { about } : {}),
    };
  }

  /** The latest rows as the model sees them, oldest first. */
  context(limit: number): StoredMessage[] {
    const rows = this.ledger.db
      .prepare(
        `SELECT * FROM (
           SELECT id, at, role, body, text, task_ids, context_scope, routine_id, routine_title, refs
           FROM chat_message ORDER BY id DESC LIMIT ?
         ) ORDER BY id`,
      )
      .all(limit) as unknown as Pick<
      Row,
      | 'id'
      | 'at'
      | 'role'
      | 'body'
      | 'text'
      | 'task_ids'
      | 'context_scope'
      | 'routine_id'
      | 'routine_title'
      | 'refs'
    >[];
    return rows.map((row) => this.toStored(row));
  }

  /** Main-conversation rows (excluding isolated routine check internals), oldest first. */
  mainContext(options: { afterId?: number; limit?: number } = {}): StoredMessage[] {
    const limit = options.limit ?? 400;
    const rows =
      options.afterId !== undefined
        ? (this.ledger.db
            .prepare(
              `SELECT * FROM (
                 SELECT id, at, role, body, text, task_ids, context_scope, routine_id, routine_title, refs, about_kind, about_id
                 FROM chat_message
                 WHERE context_scope = 'main' AND id > ?
                 ORDER BY id DESC LIMIT ?
               ) ORDER BY id`,
            )
            .all(options.afterId, limit) as unknown as Pick<
            Row,
            | 'id'
            | 'at'
            | 'role'
            | 'body'
            | 'text'
            | 'task_ids'
            | 'context_scope'
            | 'routine_id'
            | 'routine_title'
            | 'refs'
            | 'about_kind'
            | 'about_id'
          >[])
        : (this.ledger.db
            .prepare(
              `SELECT * FROM (
                 SELECT id, at, role, body, text, task_ids, context_scope, routine_id, routine_title, refs, about_kind, about_id
                 FROM chat_message
                 WHERE context_scope = 'main'
                 ORDER BY id DESC LIMIT ?
               ) ORDER BY id`,
            )
            .all(limit) as unknown as Pick<
            Row,
            | 'id'
            | 'at'
            | 'role'
            | 'body'
            | 'text'
            | 'task_ids'
            | 'context_scope'
            | 'routine_id'
            | 'routine_title'
            | 'refs'
            | 'about_kind'
            | 'about_id'
          >[]);
    return rows.map((row) => this.toStored(row));
  }

  /** One stored message by id (including full toolResult rows for lossless recall). */
  getStored(id: number): StoredMessage | undefined {
    const row = this.ledger.db
      .prepare(
        `SELECT id, at, role, body, text, task_ids, context_scope, routine_id, routine_title, refs
         FROM chat_message WHERE id = ?`,
      )
      .get(id) as
      | Pick<
          Row,
          | 'id'
          | 'at'
          | 'role'
          | 'body'
          | 'text'
          | 'task_ids'
          | 'context_scope'
          | 'routine_id'
          | 'routine_title'
          | 'refs'
        >
      | undefined;
    return row ? this.toStored(row) : undefined;
  }

  /** Visible messages around `centerId` within the same context scope (oldest first). */
  around(centerId: number, before = 4, after = 4): StoredMessage[] {
    const center = this.getStored(centerId);
    const scope: ChatContextScope = center?.contextScope ?? 'main';
    const prev = this.ledger.db
      .prepare(
        `SELECT * FROM (
           SELECT id, at, role, body, text, task_ids, context_scope, routine_id, routine_title, refs
           FROM chat_message
           WHERE role != 'toolResult' AND context_scope = ? AND id < ?
           ORDER BY id DESC LIMIT ?
         ) ORDER BY id`,
      )
      .all(scope, centerId, Math.max(0, Math.min(before, 20))) as unknown as Pick<
      Row,
      | 'id'
      | 'at'
      | 'role'
      | 'body'
      | 'text'
      | 'task_ids'
      | 'context_scope'
      | 'routine_id'
      | 'routine_title'
      | 'refs'
    >[];
    const next = this.ledger.db
      .prepare(
        `SELECT id, at, role, body, text, task_ids, context_scope, routine_id, routine_title, refs
         FROM chat_message
         WHERE role != 'toolResult' AND context_scope = ? AND id > ?
         ORDER BY id ASC LIMIT ?`,
      )
      .all(scope, centerId, Math.max(0, Math.min(after, 20))) as unknown as Pick<
      Row,
      | 'id'
      | 'at'
      | 'role'
      | 'body'
      | 'text'
      | 'task_ids'
      | 'context_scope'
      | 'routine_id'
      | 'routine_title'
      | 'refs'
    >[];
    return [
      ...prev.map((row) => this.toStored(row)),
      ...(center ? [center] : []),
      ...next.map((row) => this.toStored(row)),
    ];
  }
}
