// The connection to Feishu (or Lark), with the user's own app: events and card presses arrive over
// Feishu's long connection, so Quokka needs no public address (PRODUCT 6); messages and
// cards go out through the message API. Everything else in the plugin talks to this interface,
// which tests replace.
import * as lark from '@larksuiteoapi/node-sdk';
import { buildMarkdownCard, hasMarkdownTable, markdownToPlainText } from './markdown.ts';

export interface FeishuConfig {
  appId: string;
  appSecret: string;
  domain: 'feishu' | 'lark';
}

/** A file attached to a Feishu message. */
export interface IncomingFile {
  fileKey: string;
  fileName?: string;
}

/** A message someone sent the app's bot. */
export interface IncomingMessage {
  /** `p2p` for a direct chat with the bot. */
  chatType: string;
  /** The sender's open_id. */
  senderId: string;
  /** `user` for a person. */
  senderType: string;
  /** Feishu event_id, used as fallback deduplication key when message_id is absent. */
  eventId?: string;
  /** Feishu message_id, required to download resources, react, deduplicate, and map replies. */
  messageId?: string;
  /** Feishu parent_id when the user natively replied to an earlier message or card. */
  parentId?: string;
  /** The text, for a text or rich-text (post) message. */
  text?: string;
  /** Image keys, for an image or rich-text (post) message. */
  imageKeys?: string[];
  /** File keys, for a file message. */
  files?: IncomingFile[];
}

/** A button pressed on a card the bot sent. */
export interface CardPress {
  operatorId: string;
  value: Record<string, unknown>;
}

/** What Feishu shows after a press: a short toast, and the card replaced. */
export interface CardReply {
  toast?: { type: 'success' | 'error' | 'info'; content: string };
  card?: { type: 'raw'; data: object };
}

export interface FeishuHandlers {
  message(message: IncomingMessage): Promise<void>;
  press(press: CardPress): Promise<CardReply>;
}

export interface ConnectionEvents {
  ready(): void;
  reconnecting?(): void;
  error(err: Error): void;
}

export interface FeishuConnection {
  close(): void;
  /** Resolves with the message id. */
  sendText(openId: string, text: string): Promise<string | undefined>;
  /** Send Markdown rendered via Feishu rich text (`post` with `md` tag) or Card JSON 2.0 (for tables). */
  sendMarkdown?(openId: string, markdown: string, title?: string): Promise<string | undefined>;
  /** Upload and send an image message to `openId`. */
  sendImage?(openId: string, bytes: Uint8Array, mimeType?: string): Promise<string | undefined>;
  /** Upload and send a file message to `openId`. */
  sendFile?(openId: string, bytes: Uint8Array, fileName: string): Promise<string | undefined>;
  sendCard(openId: string, card: object): Promise<string | undefined>;
  updateCard(messageId: string, card: object): Promise<void>;
  /** Download an image attached to `messageId`. */
  downloadImage?(
    messageId: string,
    imageKey: string,
  ): Promise<{ bytes: Uint8Array; mimeType?: string }>;
  /** Download a file attached to `messageId`. */
  downloadFile?(
    messageId: string,
    fileKey: string,
  ): Promise<{ bytes: Uint8Array; mimeType?: string }>;
  /** Add an emoji reaction (e.g. `Typing`) to a message; returns the `reaction_id`. */
  addReaction?(messageId: string, emojiType: string): Promise<string | undefined>;
  /** Remove an emoji reaction previously added by the bot. */
  removeReaction?(messageId: string, reactionId: string): Promise<void>;
}

export type Connect = (
  config: FeishuConfig,
  handlers: FeishuHandlers,
  events: ConnectionEvents,
) => FeishuConnection;

export interface ApiResult {
  code?: number;
  msg?: string;
  data?: { message_id?: string };
}

function checked(result: ApiResult): string | undefined {
  if (result.code !== undefined && result.code !== 0)
    throw new Error(result.msg || `Feishu error ${result.code}`);
  return result.data?.message_id;
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Safe JSON byte ceiling below Feishu's 30 KB `post` message cap. */
const POST_MAX_BYTES = 26_000;
const DEDUPE_MAX = 500;
const DEDUPE_TTL_MS = 5 * 60_000;

/**
 * Build a Feishu `post` payload wrapping `markdown` in a `md` node. Includes both `zh_cn` and
 * `en_us` locales whenever the combined JSON fits safely under Feishu's 30 KB limit so English
 * Feishu and Lark clients never display an empty body; otherwise falls back to the domain locale.
 */
export function buildPostPayload(
  markdown: string,
  title: string | undefined,
  domain: 'feishu' | 'lark' = 'feishu',
): object {
  const postBody = {
    ...(title ? { title } : {}),
    content: [[{ tag: 'md', text: markdown }]],
  };
  const bilingual = { zh_cn: postBody, en_us: postBody };
  if (Buffer.byteLength(JSON.stringify(bilingual), 'utf8') <= POST_MAX_BYTES) {
    return bilingual;
  }
  return domain === 'lark' ? { en_us: postBody } : { zh_cn: postBody };
}

/**
 * Whether an error or non-zero Feishu response code represents a format/schema rejection that
 * should degrade gracefully (`interactive` -> `post` -> `text`) instead of dropping the message.
 * Auth, permission, rate-limit, and network/timeout errors are never downgraded.
 */
export function isFallbackEligibleError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const raw = err as {
    status?: unknown;
    code?: unknown;
    response?: { status?: unknown; data?: { code?: unknown } };
    data?: { code?: unknown };
  };
  const status =
    typeof raw.response?.status === 'number'
      ? raw.response.status
      : typeof raw.status === 'number'
        ? raw.status
        : undefined;
  const feishuCode =
    typeof raw.response?.data?.code === 'number'
      ? raw.response.data.code
      : typeof raw.data?.code === 'number'
        ? raw.data.code
        : typeof raw.code === 'number'
          ? raw.code
          : undefined;
  if (status === 401 || status === 403 || status === 429) return false;
  if (feishuCode === 99991400 || feishuCode === 99991401) return false;
  if (status === 400 || status === 422) return true;
  if (feishuCode !== undefined && feishuCode !== 0) return true;
  return false;
}

export type CreateFeishuMessage = (
  openId: string,
  msgType: 'text' | 'post' | 'interactive',
  content: object,
) => Promise<ApiResult>;

/**
 * Deliver Markdown to Feishu with automatic table routing and resilient degradation:
 * 1. Messages containing GFM tables try Card JSON 2.0 (`interactive`) first for reliable table
 *    rendering across clients; on format/HTTP 4xx rejection, degrade to `post` (`md`).
 * 2. Regular Markdown sends via bilingual `post` (`md`); on non-zero `code` or thrown HTTP 4xx
 *    Axios error, degrade to cleaned plain `text` instead of dropping the message.
 */
export async function deliverMarkdown(
  openId: string,
  markdown: string,
  title: string | undefined,
  options: { domain: 'feishu' | 'lark'; create: CreateFeishuMessage },
): Promise<string | undefined> {
  const trySend = async (
    msgType: 'post' | 'interactive',
    content: object,
  ): Promise<{ ok: true; id: string | undefined } | { ok: false }> => {
    try {
      const res = await options.create(openId, msgType, content);
      if (res.code !== undefined && res.code !== 0) {
        if (isFallbackEligibleError(res)) return { ok: false };
        return { ok: true, id: checked(res) };
      }
      return { ok: true, id: checked(res) };
    } catch (err) {
      if (isFallbackEligibleError(err)) return { ok: false };
      throw err;
    }
  };

  if (hasMarkdownTable(markdown)) {
    const cardAttempt = await trySend('interactive', buildMarkdownCard(markdown, title));
    if (cardAttempt.ok) return cardAttempt.id;
  }

  const postAttempt = await trySend('post', buildPostPayload(markdown, title, options.domain));
  if (postAttempt.ok) return postAttempt.id;

  return checked(
    await options.create(openId, 'text', { text: markdownToPlainText(markdown, title) }),
  );
}

export class ResourceTooLargeError extends Error {
  readonly code = 'too_large' as const;
  constructor(kind: 'image' | 'file') {
    super(`${kind} too large`);
  }
}

/** Bounded LRU+TTL deduplication cache for at-least-once Feishu WebSocket deliveries. */
export function createDedupeCache(maxEntries = DEDUPE_MAX, ttlMs = DEDUPE_TTL_MS) {
  const seen = new Map<string, number>();
  return {
    /** Returns true if `key` was already seen within `ttlMs`; otherwise records it and returns false. */
    hasOrAdd(key: string, now = Date.now()): boolean {
      if (!key) return false;
      const existing = seen.get(key);
      if (existing !== undefined && now - existing < ttlMs) {
        return true;
      }
      seen.delete(key);
      seen.set(key, now);
      if (seen.size > maxEntries) {
        for (const [k, ts] of seen) {
          if (seen.size <= maxEntries && now - ts < ttlMs) break;
          seen.delete(k);
        }
      }
      return false;
    },
  };
}

export interface FeishuMention {
  key?: string;
  name?: string;
  mentioned_type?: string;
  id?: { open_id?: string };
}

/**
 * Clean Feishu `@_user_N` mention placeholders in text messages using the event's `mentions` array.
 * In direct chats (`p2p`), app/leading bot mentions are stripped while other named mentions become
 * `@name`. Uses literal replacement (never dynamic regex) to stay ReDoS-safe.
 */
export function stripMentions(
  text: string,
  mentions?: readonly FeishuMention[],
  chatType = 'p2p',
): string {
  if (!text || !mentions || mentions.length === 0) return text;
  let result = text;
  const sorted = [...mentions]
    .filter(
      (m): m is FeishuMention & { key: string } => typeof m.key === 'string' && m.key.length > 0,
    )
    .sort((a, b) => b.key.length - a.key.length);
  for (const mention of sorted) {
    const isBot = mention.mentioned_type === 'app' || (chatType === 'p2p' && !mention.id?.open_id);
    const name = typeof mention.name === 'string' ? mention.name.trim() : '';
    const replacement = isBot ? '' : name ? `@${name}` : '';
    result = result.split(mention.key).join(replacement);
  }
  return result.replace(/[ \t]{2,}/g, ' ').trim();
}

const textOf = (
  content: string | undefined,
  mentions?: readonly FeishuMention[],
  chatType = 'p2p',
): string | undefined => {
  if (!content) return undefined;
  try {
    const text = (JSON.parse(content) as { text?: unknown }).text;
    return typeof text === 'string' ? stripMentions(text, mentions, chatType) : undefined;
  } catch {
    return undefined;
  }
};

const imageKeyOf = (content: string | undefined): string[] => {
  if (!content) return [];
  try {
    const key = (JSON.parse(content) as { image_key?: unknown }).image_key;
    return typeof key === 'string' && key ? [key] : [];
  } catch {
    return [];
  }
};

/** Extract file key and optional filename from a Feishu `file` message payload. */
export function parseFile(content: string | undefined): IncomingFile[] {
  if (!content) return [];
  try {
    const parsed = JSON.parse(content) as { file_key?: unknown; file_name?: unknown };
    const fileKey = typeof parsed.file_key === 'string' ? parsed.file_key.trim() : '';
    if (!fileKey) return [];
    const fileName = typeof parsed.file_name === 'string' ? parsed.file_name.trim() : '';
    return [{ fileKey, ...(fileName ? { fileName } : {}) }];
  } catch {
    return [];
  }
}

/** Extract plain text (preserving links, code blocks, markdown and mentions) and image keys from a Feishu `post` payload. */
export function parsePost(content: string | undefined): { text?: string; imageKeys: string[] } {
  if (!content) return { imageKeys: [] };
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    const rawBody = parsed['content']
      ? parsed
      : (parsed['zh_cn'] ??
        parsed['en_us'] ??
        Object.values(parsed).find((v) => v !== null && typeof v === 'object'));
    const body = rawBody as { title?: unknown; content?: unknown } | undefined;
    const lines: string[] = [];
    const imageKeys: string[] = [];
    if (typeof body?.title === 'string' && body.title.trim()) lines.push(body.title.trim());
    if (Array.isArray(body?.content)) {
      for (const paragraph of body.content) {
        if (!Array.isArray(paragraph)) continue;
        const parts: string[] = [];
        for (const node of paragraph as Record<string, unknown>[]) {
          const tag = node?.['tag'];
          if ((tag === 'text' || tag === 'md') && typeof node['text'] === 'string') {
            parts.push(node['text']);
          } else if (tag === 'a') {
            const label = typeof node['text'] === 'string' ? node['text'].trim() : '';
            const href = typeof node['href'] === 'string' ? node['href'].trim() : '';
            if (href && label && label !== href) parts.push(`[${label}](${href})`);
            else if (label || href) parts.push(label || href);
          } else if (tag === 'code_block' && typeof node['text'] === 'string') {
            const lang =
              typeof node['language'] === 'string' ? node['language'].trim().toLowerCase() : '';
            const code = node['text'].replace(/\n+$/, '');
            if (code) parts.push(`\n\`\`\`${lang}\n${code}\n\`\`\`\n`);
          } else if (tag === 'at' && typeof node['user_name'] === 'string') {
            const userName = node['user_name'].trim();
            if (userName) parts.push(`@${userName}`);
          } else if (tag === 'hr') {
            parts.push('\n---\n');
          } else if (tag === 'img' && typeof node['image_key'] === 'string' && node['image_key']) {
            imageKeys.push(node['image_key']);
          }
        }
        const line = parts.join('').trim();
        if (line) lines.push(line);
      }
    }
    const text = lines.join('\n').trim();
    return { ...(text ? { text } : {}), imageKeys };
  } catch {
    return { imageKeys: [] };
  }
}

function feishuFileType(
  fileName: string,
): 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream' {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.pdf')) return 'pdf';
  if (lower.endsWith('.doc') || lower.endsWith('.docx')) return 'doc';
  if (lower.endsWith('.xls') || lower.endsWith('.xlsx')) return 'xls';
  if (lower.endsWith('.ppt') || lower.endsWith('.pptx')) return 'ppt';
  if (lower.endsWith('.mp4')) return 'mp4';
  if (lower.endsWith('.opus')) return 'opus';
  return 'stream';
}

async function readStreamBounded(
  stream: NodeJS.ReadableStream,
  maxBytes: number,
  kind: 'image' | 'file',
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new ResourceTooLargeError(kind);
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/** The real connection, through Feishu's official SDK. */
export const connect: Connect = (config, handlers, events) => {
  const domain = config.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu;
  const base = {
    appId: config.appId,
    appSecret: config.appSecret,
    domain,
    loggerLevel: lark.LoggerLevel.error,
  };
  const client = new lark.Client(base);
  const ws = new lark.WSClient({
    ...base,
    onReady: events.ready,
    onReconnected: events.ready,
    onReconnecting: () => events.reconnecting?.(),
    onError: events.error,
    handshakeTimeoutMs: 15_000,
    wsConfig: { pingTimeout: 60 },
  });
  const dedupe = createDedupeCache();
  const dispatcher = new lark.EventDispatcher({}).register<{
    'card.action.trigger': (data: {
      operator?: { open_id?: string };
      action?: { value?: unknown };
    }) => Promise<CardReply>;
  }>({
    'im.message.receive_v1': async (data) => {
      const dedupeKey = data.message.message_id || data.event_id || '';
      if (dedupeKey && dedupe.hasOrAdd(dedupeKey)) return;
      const msgType = data.message.message_type;
      let text: string | undefined;
      let imageKeys: string[] = [];
      let files: IncomingFile[] = [];
      if (msgType === 'text') {
        text = textOf(data.message.content, data.message.mentions, data.message.chat_type);
      } else if (msgType === 'image') {
        imageKeys = imageKeyOf(data.message.content);
      } else if (msgType === 'file') {
        files = parseFile(data.message.content);
      } else if (msgType === 'post') {
        const post = parsePost(data.message.content);
        text = post.text;
        imageKeys = post.imageKeys;
      }
      const incoming: IncomingMessage = {
        chatType: data.message.chat_type,
        senderId: data.sender.sender_id?.open_id ?? '',
        senderType: data.sender.sender_type,
        ...(data.event_id ? { eventId: data.event_id } : {}),
        ...(data.message.message_id ? { messageId: data.message.message_id } : {}),
        ...(data.message.parent_id ? { parentId: data.message.parent_id } : {}),
        ...(text === undefined ? {} : { text }),
        ...(imageKeys.length > 0 ? { imageKeys } : {}),
        ...(files.length > 0 ? { files } : {}),
      };
      // Ack the WebSocket event immediately so slow image/file downloads never trigger Feishu retries.
      void handlers.message(incoming).catch(() => {});
    },
    'card.action.trigger': async (data) => {
      const value = data.action?.value;
      return handlers.press({
        operatorId: data.operator?.open_id ?? '',
        value: value && typeof value === 'object' ? (value as Record<string, unknown>) : {},
      });
    },
  });
  void ws
    .start({ eventDispatcher: dispatcher })
    .catch((err: unknown) => events.error(err as Error));
  const createMessage = async (
    openId: string,
    msgType: 'text' | 'post' | 'image' | 'file' | 'interactive',
    content: object,
  ): Promise<ApiResult> =>
    (await client.im.v1.message.create({
      params: { receive_id_type: 'open_id' },
      data: { receive_id: openId, msg_type: msgType, content: JSON.stringify(content) },
    })) as ApiResult;
  const send = async (
    openId: string,
    msgType: 'text' | 'post' | 'image' | 'file' | 'interactive',
    content: object,
  ) => checked(await createMessage(openId, msgType, content));
  const downloadResource = async (
    messageId: string,
    fileKey: string,
    type: 'image' | 'file',
  ): Promise<{ bytes: Uint8Array; mimeType?: string }> => {
    const res = await client.im.v1.messageResource.get({
      params: { type },
      path: { message_id: messageId, file_key: fileKey },
    });
    const maxBytes = type === 'image' ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
    const bytes = await readStreamBounded(res.getReadableStream(), maxBytes, type);
    const rawType = (res.headers as Record<string, unknown> | undefined)?.['content-type'];
    const mimeType = typeof rawType === 'string' ? rawType.split(';', 1)[0]?.trim() : undefined;
    const validMime =
      type === 'image'
        ? mimeType && mimeType.startsWith('image/')
          ? mimeType
          : undefined
        : mimeType || undefined;
    return {
      bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      ...(validMime ? { mimeType: validMime } : {}),
    };
  };
  return {
    close: () => ws.close({ force: true }),
    sendText: (openId, text) => send(openId, 'text', { text }),
    sendMarkdown: (openId, markdown, title) =>
      deliverMarkdown(openId, markdown, title, {
        domain: config.domain,
        create: (to, msgType, content) => createMessage(to, msgType, content),
      }),
    sendImage: async (openId, bytes) => {
      const uploaded = await client.im.v1.image.create({
        data: { image_type: 'message', image: Buffer.from(bytes) },
      });
      const imageKey = uploaded?.image_key;
      if (!imageKey) throw new Error('Feishu image upload failed');
      return send(openId, 'image', { image_key: imageKey });
    },
    sendFile: async (openId, bytes, fileName) => {
      const uploaded = await client.im.v1.file.create({
        data: {
          file_type: feishuFileType(fileName),
          file_name: fileName,
          file: Buffer.from(bytes),
        },
      });
      const fileKey = uploaded?.file_key;
      if (!fileKey) throw new Error('Feishu file upload failed');
      return send(openId, 'file', { file_key: fileKey });
    },
    sendCard: (openId, card) => send(openId, 'interactive', card),
    updateCard: async (messageId, card) => {
      checked(
        (await client.im.v1.message.patch({
          path: { message_id: messageId },
          data: { content: JSON.stringify(card) },
        })) as ApiResult,
      );
    },
    downloadImage: (messageId, imageKey) => downloadResource(messageId, imageKey, 'image'),
    downloadFile: (messageId, fileKey) => downloadResource(messageId, fileKey, 'file'),
    addReaction: async (messageId, emojiType) => {
      const res = await client.im.v1.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: emojiType } },
      });
      if (res.code !== undefined && res.code !== 0) return undefined;
      return res.data?.reaction_id;
    },
    removeReaction: async (messageId, reactionId) => {
      await client.im.v1.messageReaction.delete({
        path: { message_id: messageId, reaction_id: reactionId },
      });
    },
  };
};

/** What creating an app by scanning comes back with. */
export interface Registered {
  appId: string;
  appSecret: string;
  domain: 'feishu' | 'lark';
  /** The open_id of whoever scanned. */
  openId?: string;
}

/**
 * Create a Feishu app by scanning: `show` gets the link to draw as a code; resolves once the user
 * confirmed in Feishu. Rejects with an error whose `code` is `access_denied`, `expired_token` or
 * `abort` when they declined, it ran out of time, or it was stopped.
 */
export type Register = (io: {
  signal: AbortSignal;
  show(url: string, expiresInMs: number): void;
  name: string;
  description: string;
}) => Promise<Registered>;

/** The real one, through the SDK's device-authorization flow. */
export const register: Register = async ({ signal, show, name, description }) => {
  const result = await lark.registerApp({
    signal,
    // Only a new app: never one whose settings someone else relies on.
    createOnly: true,
    appPreset: { name, desc: description },
    // Asked for on the confirm page; Feishu may leave them out, and the user can still add them.
    addons: {
      scopes: {
        tenant: [
          'im:message',
          'im:message:send_as_bot',
          'im:message.p2p_msg:readonly',
          'im:resource',
        ],
      },
      events: { items: { tenant: ['im.message.receive_v1'] } },
      callbacks: { items: ['card.action.trigger'] },
    },
    onQRCodeReady: (info) => show(info.url, info.expireIn * 1000),
  });
  const openId = result.user_info?.open_id;
  return {
    appId: result.client_id,
    appSecret: result.client_secret,
    domain: result.user_info?.tenant_brand === 'lark' ? 'lark' : 'feishu',
    ...(openId ? { openId } : {}),
  };
};
