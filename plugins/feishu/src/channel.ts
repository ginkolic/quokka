// Feishu as a chat channel (PRODUCT 6). It answers only the one person the user bound with a
// one-time code: their direct messages go to the main assistant, and the assistant's replies come
// back while the conversation was started here. The daily brief and reminders always come; every
// card waiting on the user arrives as a card they can approve once or deny, and changes when it is
// settled anywhere.
import {
  UserError,
  type Channel,
  type ChannelUpdate,
  type ImageAttachmentInput,
  type PluginContext,
} from '@quokka/plugin-sdk';
import type { SourceStatus } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { approvalCard, confirmable, settledCard, sliceSafe } from './cards.ts';
import type {
  CardPress,
  CardReply,
  Connect,
  FeishuConnection,
  IncomingMessage,
} from './connection.ts';

const cardKey = (approvalId: string) => `card.${approvalId}`;
const REPLY_MAP_KEY = 'replyMap';
const REPLY_MAP_MAX = 250;
const TEXT_MAX = 8000;
const IMAGE_MAX = 4;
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

export class FeishuChannel implements Channel {
  private readonly ctx: PluginContext;
  private readonly connect: Connect;
  private connection: FeishuConnection | undefined;
  private unsubscribe: (() => void) | undefined;
  private status: Omit<SourceStatus, 'name'> = { status: 'idle' };
  /** What the bound person just said here, until the conversation shows it. */
  private sending: { text: string; images: number } | undefined;
  /** The latest message in the conversation came from here, so replies go back here. */
  private here = false;
  /** Work in flight, so stop can wait for it. */
  private readonly pending = new Set<Promise<unknown>>();
  /** Bounded Feishu message_id -> Quokka message/approval reference cache, backed by plugin storage. */
  private replyMap: Map<string, ReplyTarget> | undefined;

  constructor(ctx: PluginContext, connect: Connect) {
    this.ctx = ctx;
    this.connect = connect;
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
    const appId = this.ctx.config('appId');
    const appSecret = this.ctx.config('appSecret');
    if (!appId || !appSecret) {
      this.status = { status: 'error', detail: t('feishu.needsConfig') };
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
          this.status = { status: 'ok', checkedAt: new Date().toISOString() };
          // After connect() has returned, even when the connection is ready at once.
          void this.track(Promise.resolve().then(() => this.welcome())).catch((err: unknown) =>
            this.ctx.warn(
              t('feishu.sendFailed', { detail: this.ctx.redact((err as Error).message) }),
            ),
          );
        },
        error: (err) => {
          const detail = t('feishu.unavailable', { detail: this.ctx.redact(err.message) });
          if (this.status.detail !== detail) this.ctx.warn(detail);
          this.status = { status: 'error', detail, checkedAt: new Date().toISOString() };
        },
      },
    );
    this.unsubscribe = this.ctx.conversation.subscribe((update) => {
      void this.track(this.onUpdate(update)).catch((err: unknown) =>
        this.ctx.warn(t('feishu.sendFailed', { detail: this.ctx.redact((err as Error).message) })),
      );
    });
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.connection?.close();
    this.connection = undefined;
    await Promise.allSettled([...this.pending]);
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.pending.add(work);
    void work.finally(() => this.pending.delete(work)).catch(() => {});
    return work;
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

  private async onMessage(message: IncomingMessage): Promise<void> {
    const connection = this.connection;
    if (!connection || message.chatType !== 'p2p' || message.senderType !== 'user') return;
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
    if (!text && imageKeys.length === 0) {
      await connection.sendText(message.senderId, t('feishu.textOnly'));
      return;
    }
    if (text.length > TEXT_MAX) {
      await connection.sendText(message.senderId, t('feishu.tooLong'));
      return;
    }
    if (imageKeys.length > IMAGE_MAX) {
      await connection.sendText(message.senderId, t('feishu.tooManyImages', { max: IMAGE_MAX }));
      return;
    }
    const images: ImageAttachmentInput[] = [];
    if (imageKeys.length > 0) {
      if (!connection.downloadImage || !message.messageId) {
        await connection.sendText(message.senderId, t('feishu.imageFailed'));
        return;
      }
      try {
        for (const key of imageKeys) {
          images.push(await connection.downloadImage(message.messageId, key));
        }
      } catch (err) {
        this.ctx.warn(t('feishu.sendFailed', { detail: this.ctx.redact((err as Error).message) }));
        await connection.sendText(message.senderId, t('feishu.imageFailed'));
        return;
      }
    }
    const about = message.parentId ? this.lookupReplyTarget(message.parentId) : undefined;
    const sendOptions = {
      ...(images.length > 0 ? { images } : {}),
      ...(about ? { about } : {}),
    };
    this.sending = { text, images: images.length };
    try {
      const sent = await this.ctx.conversation.send(
        text,
        Object.keys(sendOptions).length > 0 ? sendOptions : undefined,
      );
      if (message.messageId) this.rememberReplyTarget(message.messageId, { messageId: sent.id });
    } catch (err) {
      this.sending = undefined;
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
    if (update.kind === 'message') {
      const { message } = update;
      if (message.role === 'user') {
        this.here =
          this.sending !== undefined &&
          message.text === this.sending.text &&
          (message.attachments?.length ?? 0) === this.sending.images;
        this.sending = undefined;
        return;
      }
      // The brief and reminders always come; replies only to a conversation started here.
      if (!message.routineId && !this.here) return;
      const text = message.error ? `${message.text}\n${message.error}`.trim() : message.text;
      if (text) {
        const target = message.routineId ? '/routines' : '/chat';
        const appUrl = this.ctx.mobileLink?.(target) ?? this.ctx.appLink(target);
        const sentId = await connection.sendText(bound.id, formatOutboundText(text, appUrl));
        if (sentId) this.rememberReplyTarget(sentId, { messageId: message.id });
      }
      return;
    }
    const { approval } = update;
    const sent = this.ctx.storage.get(cardKey(approval.id));
    if (approval.state === 'waiting' && !sent) {
      const target = `/needs-you?approval=${encodeURIComponent(approval.id)}`;
      const id = await connection.sendCard(
        bound.id,
        approvalCard(approval, {
          web: this.ctx.appLink(target),
          mobile: this.ctx.mobileLink?.(target),
        }),
      );
      if (id) {
        this.ctx.storage.set(cardKey(approval.id), id);
        this.rememberReplyTarget(id, { approvalId: approval.id });
      }
    } else if (approval.state !== 'waiting' && sent) {
      this.ctx.storage.set(cardKey(approval.id));
      await connection.updateCard(sent, settledCard(approval));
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
      this.ctx.storage.set(cardKey(approvalId));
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
