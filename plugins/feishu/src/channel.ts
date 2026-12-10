// Feishu as a chat channel (PRODUCT 6). It answers only the one person the user bound with a
// one-time code: their direct messages go to the main assistant, and the assistant's replies come
// back while the conversation was started here. The daily brief, check reports, and reminders
// always come; every card waiting on the user arrives as a card they can approve once or deny, and
// changes when it is settled anywhere.
import {
  UserError,
  type Approval,
  type AttachmentInput,
  type Channel,
  type ChannelUpdate,
  type ChatAttachment,
  type ChatMessage,
  type PluginContext,
} from '@quokka/plugin-sdk';
import type { SourceStatus } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { approvalCard, confirmable, settledCard, sliceSafe } from './cards.ts';
import {
  createDedupeCache,
  type CardPress,
  type CardReply,
  type Connect,
  type FeishuConnection,
  type IncomingMessage,
} from './connection.ts';

const CARD_PREFIX = 'card.';
const cardKey = (approvalId: string) => `${CARD_PREFIX}${approvalId}`;
const REPLY_MAP_KEY = 'replyMap';
const REPLY_MAP_MAX = 250;
const HERE_KEY = 'here';
const TASKS_KEY = 'feishuTasks';
const TASKS_MAX = 50;
const TEXT_MAX = 8000;
const ATTACHMENT_MAX = 4;
const APPROVAL_NOTICE_WINDOW_MS = 30_000;
const TYPING_EMOJI = 'Typing';

/** Safe outbound Feishu text cap; anything longer links to the app (DESIGN 2). */
export const OUTBOUND_TEXT_MAX = 3000;
export const OUTBOUND_TEXT_MAX_BYTES = 12_000;

/** Trim overly long outbound assistant replies or briefs and append a link to the app. */
export function formatOutboundText(text: string, appUrl?: string): string {
  if (
    text.length <= OUTBOUND_TEXT_MAX &&
    Buffer.byteLength(text, 'utf8') <= OUTBOUND_TEXT_MAX_BYTES
  ) {
    return text;
  }
  const footer = appUrl
    ? t('feishu.replyTruncatedLink', { url: appUrl })
    : t('feishu.replyTruncated');
  const suffix = `…\n\n${footer}`;
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const maxBodyBytes = Math.max(256, OUTBOUND_TEXT_MAX_BYTES - suffixBytes);
  const maxBodyChars = Math.max(128, OUTBOUND_TEXT_MAX - suffix.length);

  let excerpt = sliceSafe(text, maxBodyChars);
  while (Buffer.byteLength(excerpt, 'utf8') > maxBodyBytes && excerpt.length > 0) {
    excerpt = sliceSafe(excerpt, Math.floor(excerpt.length * 0.85));
  }
  const minBreak = Math.floor(excerpt.length * 0.7);
  const lastBreak = Math.max(excerpt.lastIndexOf('\n'), excerpt.lastIndexOf(' '));
  if (lastBreak >= minBreak) {
    excerpt = excerpt.slice(0, lastBreak);
  }
  return `${excerpt.trimEnd()}${suffix}`;
}

type ReplyTarget = { messageId: number } | { approvalId: string };

interface StoredCard {
  messageId: string;
  state: Approval['state'];
}

function parseStoredCard(raw: string | undefined): StoredCard | undefined {
  if (!raw) return undefined;
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as { messageId?: unknown; state?: unknown };
      if (typeof parsed.messageId === 'string' && parsed.messageId) {
        const state =
          parsed.state === 'approved' ||
          parsed.state === 'denied' ||
          parsed.state === 'expired' ||
          parsed.state === 'void'
            ? parsed.state
            : 'waiting';
        return { messageId: parsed.messageId, state };
      }
    } catch {
      return undefined;
    }
  }
  // Backward compatibility with legacy bare messageId storage entries.
  return { messageId: raw, state: 'waiting' };
}

function isTooLargeError(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'too_large';
}

function isStaleReferenceError(err: unknown): boolean {
  if (!(err instanceof UserError)) return false;
  return err.message === t('assistant.messageNotFound') || err.message === t('approval.notFound');
}

export class FeishuChannel implements Channel {
  private readonly ctx: PluginContext;
  private readonly connect: Connect;
  private readonly dedupe = createDedupeCache();
  private connection: FeishuConnection | undefined;
  private unsubscribe: (() => void) | undefined;
  private status: Omit<SourceStatus, 'name'> = { status: 'idle' };
  /** Fallback matcher when a custom host doesn't supply `fromChannel`. */
  private sending: { text: string; attachments: number } | undefined;
  /** The latest message in the conversation came from here, so replies go back here. */
  private here = false;
  /** Serialized outbound & state-update queue to preserve order and prevent card races. */
  private queue: Promise<void> = Promise.resolve();
  /** Work in flight, so stop can wait for it. */
  private readonly pending = new Set<Promise<unknown>>();
  /** Bounded Feishu message_id -> Quokka message/approval reference cache, backed by plugin storage. */
  private replyMap: Map<string, ReplyTarget> | undefined;
  /** Bounded set of task IDs started or approved from Feishu, backed by plugin storage. */
  private trackedTasks: Set<string> | undefined;
  /** Whether the assistant is currently inside a replying cycle (`assistant.replying`). */
  private isReplying = false;
  /** Assistant turns accumulated during the current replying cycle. */
  private pendingTurns: ChatMessage[] = [];
  /** Active scheduled `check` routine whose assistant report should be delivered to Feishu. */
  private activeCheck: { routineId: string; routineTitle?: string } | undefined;
  /** Most recent check-routine notice id seen synchronously, paired with an immediate `replying: true`. */
  private lastCheckNoticeId: number | undefined;
  /** Message ids of non-quiet check triggers (followed synchronously by `assistant.replying: true`). */
  private readonly checkTriggerIds = new Set<number>();
  /** Typing reaction currently placed on the user's latest Feishu message. */
  private activeReaction: { messageId: string; reactionId: string } | undefined;
  /** Timestamp until which post-decision approval outcome notices should also route to Feishu. */
  private recentApprovalUntil = 0;

  constructor(ctx: PluginContext, connect: Connect) {
    this.ctx = ctx;
    this.connect = connect;
  }

  private setStatus(next: Omit<SourceStatus, 'name'>): void {
    const changed = this.status.status !== next.status || this.status.detail !== next.detail;
    this.status = next;
    if (changed) this.ctx.onHealthChange?.();
  }

  private loadHere(): boolean {
    return this.ctx.storage.get(HERE_KEY) === '1';
  }

  private setHere(value: boolean): void {
    this.here = value;
    this.ctx.storage.set(HERE_KEY, value ? '1' : '0');
  }

  private loadTrackedTasks(): Set<string> {
    if (this.trackedTasks) return this.trackedTasks;
    const set = new Set<string>();
    const raw = this.ctx.storage.get(TASKS_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          for (const id of parsed) {
            if (typeof id === 'string' && id) set.add(id);
          }
        }
      } catch {
        // Ignore corrupted cache.
      }
    }
    this.trackedTasks = set;
    return set;
  }

  private rememberTaskIds(ids: readonly string[] | undefined): void {
    if (!ids || ids.length === 0) return;
    const set = this.loadTrackedTasks();
    let changed = false;
    for (const id of ids) {
      if (!id || id === 'user' || id === 'assistant') continue;
      set.delete(id);
      set.add(id);
      changed = true;
    }
    if (!changed) return;
    while (set.size > TASKS_MAX) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
    this.ctx.storage.set(TASKS_KEY, JSON.stringify([...set]));
  }

  private hasTrackedTask(ids: readonly string[] | undefined): boolean {
    if (!ids || ids.length === 0) return false;
    const set = this.loadTrackedTasks();
    return ids.some((id) => set.has(id));
  }

  private readCardState(approvalId: string): StoredCard | undefined {
    return parseStoredCard(this.ctx.storage.get(cardKey(approvalId)));
  }

  private writeCardState(approvalId: string, messageId: string, state: Approval['state']): void {
    this.ctx.storage.set(cardKey(approvalId), JSON.stringify({ messageId, state }));
  }

  private clearCardState(approvalId: string): void {
    this.ctx.storage.set(cardKey(approvalId));
  }

  private loadReplyMap(): Map<string, ReplyTarget> {
    if (this.replyMap) return this.replyMap;
    const map = new Map<string, ReplyTarget>();
    const raw = this.ctx.storage.get(REPLY_MAP_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string')
              continue;
            const [feishuId, target] = entry as [string, unknown];
            if (!target || typeof target !== 'object') continue;
            const { messageId, approvalId } = target as {
              messageId?: unknown;
              approvalId?: unknown;
            };
            if (typeof messageId === 'number' && Number.isSafeInteger(messageId) && messageId > 0) {
              map.set(feishuId, { messageId });
            } else if (typeof approvalId === 'string' && approvalId) {
              map.set(feishuId, { approvalId });
            }
          }
        }
      } catch {
        // Ignore corrupted cache; future sends rebuild it cleanly.
      }
    }
    this.replyMap = map;
    return map;
  }

  private rememberReplyTarget(feishuMessageId: string, target: ReplyTarget): void {
    if (!feishuMessageId) return;
    const map = this.loadReplyMap();
    map.delete(feishuMessageId);
    map.set(feishuMessageId, target);
    while (map.size > REPLY_MAP_MAX) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    this.ctx.storage.set(REPLY_MAP_KEY, JSON.stringify([...map.entries()]));
  }

  private lookupReplyTarget(feishuMessageId: string): ReplyTarget | undefined {
    if (!feishuMessageId) return undefined;
    return this.loadReplyMap().get(feishuMessageId);
  }

  health(): Omit<SourceStatus, 'name'> {
    return this.status;
  }

  start(): void {
    this.here = this.loadHere();
    const appId = this.ctx.config('appId');
    const appSecret = this.ctx.config('appSecret');
    if (!appId || !appSecret) {
      this.setStatus({ status: 'error', detail: t('feishu.needsConfig') });
      return;
    }
    const domain = this.ctx.config('domain') === 'lark' ? 'lark' : 'feishu';
    this.connection = this.connect(
      { appId, appSecret, domain },
      {
        message: (message) => this.track(this.onMessage(message)),
        press: (press) => this.track(this.onPress(press)),
      },
      {
        ready: () => {
          this.setStatus({ status: 'ok', checkedAt: new Date().toISOString() });
          // After connect() has returned, even when the connection is ready at once.
          void this.enqueue(async () => {
            await this.welcome();
            await this.reconcileCards();
          });
        },
        reconnecting: () => {
          this.setStatus({
            status: 'error',
            detail: t('feishu.reconnecting'),
            checkedAt: new Date().toISOString(),
          });
        },
        error: (err) => {
          const detail = t('feishu.unavailable', { detail: this.ctx.redact(err.message) });
          if (this.status.detail !== detail) this.ctx.warn(detail);
          this.setStatus({ status: 'error', detail, checkedAt: new Date().toISOString() });
        },
      },
    );
    this.unsubscribe = this.ctx.conversation.subscribe((update) => {
      // Distinguish non-quiet check triggers (which emit `assistant.replying: true` synchronously in
      // the same transaction) from quiet-when-OK check alert notices (emitted standalone after done).
      if (
        update.kind === 'message' &&
        update.message.role === 'notice' &&
        update.message.routineId &&
        update.message.routineKind === 'check'
      ) {
        this.lastCheckNoticeId = update.message.id;
      } else if (
        update.kind === 'replying' &&
        update.replying &&
        this.lastCheckNoticeId !== undefined
      ) {
        this.checkTriggerIds.add(this.lastCheckNoticeId);
        this.lastCheckNoticeId = undefined;
      } else {
        this.lastCheckNoticeId = undefined;
      }
      void this.enqueue(() => this.onUpdate(update));
    });
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    const conn = this.connection;
    const reaction = this.activeReaction;
    this.activeReaction = undefined;
    if (conn && reaction && conn.removeReaction) {
      await conn.removeReaction(reaction.messageId, reaction.reactionId).catch(() => {});
    }
    this.connection?.close();
    this.connection = undefined;
    this.isReplying = false;
    this.pendingTurns = [];
    this.activeCheck = undefined;
    await Promise.allSettled([...this.pending]);
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.pending.add(work);
    void work.finally(() => this.pending.delete(work)).catch(() => {});
    return work;
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const next = this.queue
      .then(() => work())
      .catch((err: unknown) => {
        this.ctx.warn(t('feishu.sendFailed', { detail: this.ctx.redact((err as Error).message) }));
      });
    this.queue = next;
    return this.track(next);
  }

  private async clearActiveReaction(): Promise<void> {
    const reaction = this.activeReaction;
    this.activeReaction = undefined;
    if (!reaction || !this.connection?.removeReaction) return;
    await this.connection.removeReaction(reaction.messageId, reaction.reactionId).catch(() => {});
  }

  /**
   * Say hello once to whoever was just bound, so they see in Feishu that it works and where to
   * talk; sending also proves the app can reach them.
   */
  private async welcome(): Promise<void> {
    const bound = this.ctx.binding.bound();
    if (!bound || !this.connection || this.ctx.storage.get('welcomed') === bound.id) return;
    await this.connection.sendText(bound.id, t('feishu.welcome'));
    this.ctx.storage.set('welcomed', bound.id);
  }

  /**
   * Reconcile approval cards after startup or reconnect:
   * 1. Settle/clean any persisted `card.*` entries whose approvals were voided/settled while offline
   *    (for example by `gate.voidLeftovers()` on daemon restart).
   * 2. Send any currently `waiting` approval cards that were raised before Feishu connected.
   */
  private async reconcileCards(): Promise<void> {
    const connection = this.connection;
    const bound = this.ctx.binding.bound();
    if (!connection || !bound) return;

    const storedEntries = this.ctx.storage.list?.(CARD_PREFIX) ?? [];
    for (const entry of storedEntries) {
      const approvalId = entry.key.slice(CARD_PREFIX.length);
      if (!approvalId) continue;
      const stored = parseStoredCard(entry.value);
      if (!stored) {
        this.clearCardState(approvalId);
        continue;
      }
      const approval = this.ctx.approvals.get(approvalId);
      if (!approval) {
        this.clearCardState(approvalId);
        continue;
      }
      if (approval.state !== 'waiting') {
        if (stored.state !== approval.state) {
          try {
            await connection.updateCard(stored.messageId, settledCard(approval));
          } catch (err) {
            this.ctx.warn(
              t('feishu.sendFailed', { detail: this.ctx.redact((err as Error).message) }),
            );
          }
        }
        this.clearCardState(approvalId);
      }
    }

    const waiting = this.ctx.approvals.list?.() ?? [];
    for (const approval of waiting) {
      if (approval.state !== 'waiting') continue;
      if (!this.readCardState(approval.id)) {
        await this.sendApprovalCard(connection, bound.id, approval);
      }
    }
  }

  private async sendApprovalCard(
    connection: FeishuConnection,
    openId: string,
    approval: Approval,
  ): Promise<void> {
    const target = `/needs-you?approval=${encodeURIComponent(approval.id)}`;
    const links = {
      web: this.ctx.appLink(target),
      mobile: this.ctx.mobileLink?.(target),
    };
    let id: string | undefined;
    try {
      id = await connection.sendCard(openId, approvalCard(approval, links));
    } catch (err) {
      if (!links.mobile) throw err;
      // If Feishu rejects custom URL schemes in `multi_url`, retry with http(s)-only links so the
      // approval card is still delivered.
      id = await connection.sendCard(
        openId,
        approvalCard(approval, { web: links.web }, { httpOnly: true }),
      );
    }
    if (id) {
      this.writeCardState(approval.id, id, 'waiting');
      this.rememberReplyTarget(id, { approvalId: approval.id });
    }
  }

  private async sendOutboundMessage(
    connection: FeishuConnection,
    openId: string,
    text: string,
    options: {
      markdown?: boolean;
      title?: string;
      targetPath: '/chat' | '/routines';
      replyMessageId?: number;
    },
  ): Promise<void> {
    const appUrl = this.ctx.appLink(options.targetPath);
    const formatted = formatOutboundText(text, appUrl);
    const title = options.title?.trim() || undefined;
    let sentId: string | undefined;
    if (options.markdown && connection.sendMarkdown) {
      sentId = await connection.sendMarkdown(openId, formatted, title);
    } else {
      const body = title && !formatted.startsWith(title) ? `${title}\n\n${formatted}` : formatted;
      sentId = await connection.sendText(openId, body);
    }
    if (sentId && options.replyMessageId !== undefined) {
      this.rememberReplyTarget(sentId, { messageId: options.replyMessageId });
    }
  }

  private async sendOutboundAttachments(
    connection: FeishuConnection,
    openId: string,
    attachments: readonly ChatAttachment[],
    replyMessageId?: number,
  ): Promise<void> {
    if (attachments.length === 0 || !this.ctx.conversation.readAttachment) return;
    for (const att of attachments) {
      const loaded = this.ctx.conversation.readAttachment(att.id);
      if (!loaded) continue;
      let sentId: string | undefined;
      try {
        if (att.kind === 'image' && connection.sendImage) {
          sentId = await connection.sendImage(openId, loaded.bytes, loaded.meta.mimeType);
        } else if (connection.sendFile) {
          const fileName = loaded.meta.filename || `${att.id}.bin`;
          sentId = await connection.sendFile(openId, loaded.bytes, fileName);
        }
      } catch (err) {
        this.ctx.warn(t('feishu.sendFailed', { detail: this.ctx.redact((err as Error).message) }));
      }
      if (sentId && replyMessageId !== undefined) {
        this.rememberReplyTarget(sentId, { messageId: replyMessageId });
      }
    }
  }

  private async flushPendingTurns(): Promise<void> {
    const turns = this.pendingTurns;
    this.pendingTurns = [];
    if (turns.length === 0) return;
    const connection = this.connection;
    const bound = this.ctx.binding.bound();
    if (!connection || !bound) return;

    const seenAtt = new Set<string>();
    const attachments: ChatAttachment[] = [];
    for (const turn of turns) {
      for (const att of turn.attachments ?? []) {
        if (seenAtt.has(att.id)) continue;
        seenAtt.add(att.id);
        attachments.push(att);
      }
    }

    // Coalesce multi-turn tool calls: drop earlier tool-prelude turns when a later turn carries
    // the substantive answer or error, so Feishu does not get spammed with "我先查一下…" bubbles.
    const substantive: ChatMessage[] = [];
    for (let i = 0; i < turns.length; i++) {
      const turn = turns[i]!;
      const hasLaterContent = turns
        .slice(i + 1)
        .some((later) => Boolean(later.text.trim() || later.error));
      const isToolPrelude = (turn.activity?.length ?? 0) > 0 && !turn.error && hasLaterContent;
      if (isToolPrelude) continue;
      substantive.push(turn);
    }

    const parts = substantive
      .map((m) => (m.error ? `${m.text}\n${m.error}`.trim() : m.text.trim()))
      .filter(Boolean);
    const combined = parts.join('\n\n');
    const anchor = substantive.at(-1) ?? turns.at(-1)!;
    const targetPath = this.activeCheck ? '/routines' : '/chat';
    const title = this.activeCheck?.routineTitle;

    if (combined) {
      await this.sendOutboundMessage(connection, bound.id, combined, {
        markdown: true,
        ...(title ? { title } : {}),
        targetPath,
        replyMessageId: anchor.id,
      });
    }
    if (attachments.length > 0) {
      await this.sendOutboundAttachments(connection, bound.id, attachments, anchor.id);
    }
  }

  private async onMessage(message: IncomingMessage): Promise<void> {
    const connection = this.connection;
    if (
      !connection ||
      !message.senderId ||
      message.chatType !== 'p2p' ||
      message.senderType !== 'user'
    )
      return;
    const dedupeKey = message.messageId || message.eventId || '';
    if (dedupeKey && this.dedupe.hasOrAdd(dedupeKey)) return;

    const bound = this.ctx.binding.bound();
    if (bound?.id !== message.senderId) {
      if (message.text && this.ctx.binding.claim(message.text, { id: message.senderId })) {
        this.ctx.storage.set('welcomed', message.senderId);
        await connection.sendText(message.senderId, t('feishu.bound'));
      }
      // Someone else on the same tenant: no answer beyond how to bind, and only while nobody is.
      else if (!bound) await connection.sendText(message.senderId, t('feishu.notBound'));
      return;
    }

    const text = message.text?.trim() ?? '';
    const imageKeys = message.imageKeys ?? [];
    const incomingFiles = message.files ?? [];
    const totalAttachments = imageKeys.length + incomingFiles.length;
    if (!text && totalAttachments === 0) {
      await connection.sendText(message.senderId, t('feishu.textOnly'));
      return;
    }
    if (text.length > TEXT_MAX) {
      await connection.sendText(message.senderId, t('feishu.tooLong'));
      return;
    }
    if (totalAttachments > ATTACHMENT_MAX) {
      const msgKey =
        incomingFiles.length === 0 ? 'feishu.tooManyImages' : 'feishu.tooManyAttachments';
      await connection.sendText(message.senderId, t(msgKey, { max: ATTACHMENT_MAX }));
      return;
    }

    const attachments: AttachmentInput[] = [];
    if (imageKeys.length > 0) {
      if (!connection.downloadImage || !message.messageId) {
        await connection.sendText(message.senderId, t('feishu.imageFailed'));
        return;
      }
      try {
        for (const key of imageKeys) {
          attachments.push(await connection.downloadImage(message.messageId, key));
        }
      } catch (err) {
        this.ctx.warn(t('feishu.sendFailed', { detail: this.ctx.redact((err as Error).message) }));
        await connection.sendText(
          message.senderId,
          t(isTooLargeError(err) ? 'feishu.imageTooLarge' : 'feishu.imageFailed'),
        );
        return;
      }
    }
    if (incomingFiles.length > 0) {
      if (!connection.downloadFile || !message.messageId) {
        await connection.sendText(message.senderId, t('feishu.fileFailed'));
        return;
      }
      try {
        for (const file of incomingFiles) {
          const downloaded = await connection.downloadFile(message.messageId, file.fileKey);
          attachments.push({
            ...downloaded,
            ...(file.fileName ? { filename: file.fileName } : {}),
          });
        }
      } catch (err) {
        this.ctx.warn(t('feishu.sendFailed', { detail: this.ctx.redact((err as Error).message) }));
        await connection.sendText(
          message.senderId,
          t(isTooLargeError(err) ? 'feishu.fileTooLarge' : 'feishu.fileFailed'),
        );
        return;
      }
    }

    const about = message.parentId ? this.lookupReplyTarget(message.parentId) : undefined;
    if (message.messageId && connection.addReaction) {
      await this.clearActiveReaction();
      const reactionId = await connection
        .addReaction(message.messageId, TYPING_EMOJI)
        .catch(() => undefined);
      if (reactionId) this.activeReaction = { messageId: message.messageId, reactionId };
    }

    const buildOptions = (includeAbout: boolean) => {
      const opts: {
        attachments?: AttachmentInput[];
        about?: ReplyTarget;
      } = {
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(includeAbout && about ? { about } : {}),
      };
      return Object.keys(opts).length > 0 ? opts : undefined;
    };

    this.sending = { text, attachments: attachments.length };
    try {
      let sent: ChatMessage;
      try {
        sent = await this.ctx.conversation.send(text, buildOptions(true));
      } catch (err) {
        if (about && isStaleReferenceError(err)) {
          this.sending = { text, attachments: attachments.length };
          sent = await this.ctx.conversation.send(text, buildOptions(false));
        } else {
          throw err;
        }
      }
      if (message.messageId) this.rememberReplyTarget(message.messageId, { messageId: sent.id });
    } catch (err) {
      this.sending = undefined;
      await this.clearActiveReaction();
      await connection.sendText(
        message.senderId,
        err instanceof UserError ? err.message : t('feishu.assistantFailed'),
      );
    }
  }

  private async onUpdate(update: ChannelUpdate): Promise<void> {
    const connection = this.connection;
    const bound = this.ctx.binding.bound();
    if (!connection || !bound) return;

    if (update.kind === 'replying') {
      if (update.replying) {
        this.isReplying = true;
      } else {
        this.isReplying = false;
        await this.clearActiveReaction();
        await this.flushPendingTurns();
        this.activeCheck = undefined;
      }
      return;
    }

    if (update.kind === 'message') {
      const { message } = update;
      if (message.role === 'user') {
        await this.flushPendingTurns();
        const fromHere =
          update.fromChannel !== undefined
            ? update.fromChannel
            : this.sending !== undefined &&
              message.text === this.sending.text &&
              (message.attachments?.length ?? 0) === this.sending.attachments;
        this.setHere(fromHere);
        this.sending = undefined;
        return;
      }

      if (message.role === 'notice') {
        // Non-quiet scheduled `check` trigger: suppress raw instruction and forward its report instead.
        // Standalone quiet-when-OK alert notices (not followed by `replying: true`) fall through and deliver.
        if (
          message.routineId &&
          message.routineKind === 'check' &&
          this.checkTriggerIds.delete(message.id)
        ) {
          this.activeCheck = {
            routineId: message.routineId,
            ...(message.routineTitle ? { routineTitle: message.routineTitle } : {}),
          };
          return;
        }
        const isRoutineDelivery = Boolean(message.routineId) || message.routineKind === 'check';
        const isTrackedTaskNotice = this.hasTrackedTask(message.taskIds);
        const isApprovalOutcomeNotice = Date.now() <= this.recentApprovalUntil;
        if (!isRoutineDelivery && !this.here && !isTrackedTaskNotice && !isApprovalOutcomeNotice) {
          return;
        }
        const text = message.error ? `${message.text}\n${message.error}`.trim() : message.text;
        if (text) {
          const isMarkdownNotice =
            message.routineKind === 'brief' ||
            (Boolean(message.routineId) && message.routineKind === 'check');
          await this.sendOutboundMessage(connection, bound.id, text, {
            markdown: isMarkdownNotice,
            ...(isMarkdownNotice && message.routineTitle ? { title: message.routineTitle } : {}),
            targetPath: isRoutineDelivery ? '/routines' : '/chat',
            replyMessageId: message.id,
          });
        }
        return;
      }

      // Assistant reply (either for a scheduled `check` routine or a Feishu-originated conversation).
      if (this.activeCheck || this.here) {
        this.rememberTaskIds(message.taskIds);
        if (this.isReplying) {
          this.pendingTurns.push(message);
        } else {
          this.pendingTurns.push(message);
          await this.flushPendingTurns();
        }
      }
      return;
    }

    const { approval } = update;
    if (approval.proposal?.taskId && approval.state === 'approved') {
      this.rememberTaskIds([approval.proposal.taskId]);
    }
    const stored = this.readCardState(approval.id);
    if (approval.state === 'waiting' && !stored) {
      await this.sendApprovalCard(connection, bound.id, approval);
    } else if (approval.state !== 'waiting' && stored) {
      if (stored.state !== approval.state) {
        await connection.updateCard(stored.messageId, settledCard(approval));
      }
      if (approval.state === 'approved') {
        // Keep the messageId while `stillCurrent()` may still asynchronously void the approval.
        this.writeCardState(approval.id, stored.messageId, 'approved');
      } else {
        this.clearCardState(approval.id);
      }
    }
  }

  private async onPress(press: CardPress): Promise<CardReply> {
    const error = (content: string): CardReply => ({ toast: { type: 'error', content } });
    const bound = this.ctx.binding.bound();
    if (!bound || press.operatorId !== bound.id) return error(t('feishu.notYours'));
    const { approvalId, answer } = press.value;
    if (typeof approvalId !== 'string' || (answer !== 'once' && answer !== 'deny'))
      return error(t('feishu.badPress'));
    const approval = this.ctx.approvals.get(approvalId);
    if (!approval) return error(t('feishu.cardGone'));
    // A confirm-floor card whose content did not fit was never confirmable here.
    if (answer === 'once' && !confirmable(approval)) return error(t('feishu.card.tooLong'));
    try {
      const decided = this.ctx.approvals.decide(approvalId, answer);
      this.recentApprovalUntil = Date.now() + APPROVAL_NOTICE_WINDOW_MS;
      if (answer === 'once') {
        this.rememberTaskIds([
          decided.taskId,
          ...(decided.proposal?.taskId ? [decided.proposal.taskId] : []),
        ]);
      }
      const stored = this.readCardState(approvalId);
      if (stored) {
        if (decided.state === 'approved') {
          // Keep messageId so an asynchronous `voidApproved()` still updates the card in Feishu.
          this.writeCardState(approvalId, stored.messageId, 'approved');
        } else {
          this.clearCardState(approvalId);
        }
      }
      return {
        toast: {
          type: 'success',
          content: t(answer === 'deny' ? 'feishu.card.denied' : 'feishu.card.approved'),
        },
        card: { type: 'raw', data: settledCard(decided) },
      };
    } catch (err) {
      return error(err instanceof UserError ? err.message : t('feishu.badPress'));
    }
  }
}
