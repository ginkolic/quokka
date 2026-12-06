// The connection to Feishu (or Lark), with the user's own app: events and card presses arrive over
// Feishu's long connection, so Quokka needs no public address (PRODUCT 6); messages and
// cards go out through the message API. Everything else in the plugin talks to this interface,
// which tests replace.
import * as lark from '@larksuiteoapi/node-sdk';

export interface FeishuConfig {
  appId: string;
  appSecret: string;
  domain: 'feishu' | 'lark';
}

/** A message someone sent the app's bot. */
export interface IncomingMessage {
  /** `p2p` for a direct chat with the bot. */
  chatType: string;
  /** The sender's open_id. */
  senderId: string;
  /** `user` for a person. */
  senderType: string;
  /** Feishu message_id, required to download image resources and map native replies. */
  messageId?: string;
  /** Feishu parent_id when the user natively replied to an earlier message or card. */
  parentId?: string;
  /** The text, for a text or rich-text (post) message. */
  text?: string;
  /** Image keys, for an image or rich-text (post) message. */
  imageKeys?: string[];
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
  error(err: Error): void;
}

export interface FeishuConnection {
  close(): void;
  /** Resolves with the message id. */
  sendText(openId: string, text: string): Promise<string | undefined>;
  sendCard(openId: string, card: object): Promise<string | undefined>;
  updateCard(messageId: string, card: object): Promise<void>;
  /** Download an image attached to `messageId`. */
  downloadImage?(
    messageId: string,
    imageKey: string,
  ): Promise<{ bytes: Uint8Array; mimeType?: string }>;
}

export type Connect = (
  config: FeishuConfig,
  handlers: FeishuHandlers,
  events: ConnectionEvents,
) => FeishuConnection;

interface ApiResult {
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

const textOf = (content: string | undefined): string | undefined => {
  if (!content) return undefined;
  try {
    const text = (JSON.parse(content) as { text?: unknown }).text;
    return typeof text === 'string' ? text : undefined;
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

/** Extract plain text and embedded image keys from a Feishu rich-text (`post`) payload. */
function parsePost(content: string | undefined): { text?: string; imageKeys: string[] } {
  if (!content) return { imageKeys: [] };
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    const body = (parsed['content'] ? parsed : Object.values(parsed)[0]) as
      { title?: unknown; content?: unknown } | undefined;
    const lines: string[] = [];
    const imageKeys: string[] = [];
    if (typeof body?.title === 'string' && body.title.trim()) lines.push(body.title.trim());
    if (Array.isArray(body?.content)) {
      for (const paragraph of body.content) {
        if (!Array.isArray(paragraph)) continue;
        const parts: string[] = [];
        for (const node of paragraph as Record<string, unknown>[]) {
          if (node?.['tag'] === 'text' && typeof node['text'] === 'string')
            parts.push(node['text']);
          else if (node?.['tag'] === 'a' && typeof node['text'] === 'string')
            parts.push(node['text']);
          else if (node?.['tag'] === 'img' && typeof node['image_key'] === 'string')
            imageKeys.push(node['image_key']);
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

async function readStreamBounded(stream: NodeJS.ReadableStream, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error('image too large');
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
    onError: events.error,
  });
  const dispatcher = new lark.EventDispatcher({}).register<{
    'card.action.trigger': (data: {
      operator?: { open_id?: string };
      action?: { value?: unknown };
    }) => Promise<CardReply>;
  }>({
    'im.message.receive_v1': async (data) => {
      const msgType = data.message.message_type;
      let text: string | undefined;
      let imageKeys: string[] = [];
      if (msgType === 'text') text = textOf(data.message.content);
      else if (msgType === 'image') imageKeys = imageKeyOf(data.message.content);
      else if (msgType === 'post') {
        const post = parsePost(data.message.content);
        text = post.text;
        imageKeys = post.imageKeys;
      }
      await handlers.message({
        chatType: data.message.chat_type,
        senderId: data.sender.sender_id?.open_id ?? '',
        senderType: data.sender.sender_type,
        ...(data.message.message_id ? { messageId: data.message.message_id } : {}),
        ...(data.message.parent_id ? { parentId: data.message.parent_id } : {}),
        ...(text === undefined ? {} : { text }),
        ...(imageKeys.length > 0 ? { imageKeys } : {}),
      });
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
  const send = async (openId: string, msgType: 'text' | 'interactive', content: object) =>
    checked(
      (await client.im.v1.message.create({
        params: { receive_id_type: 'open_id' },
        data: { receive_id: openId, msg_type: msgType, content: JSON.stringify(content) },
      })) as ApiResult,
    );
  return {
    close: () => ws.close({ force: true }),
    sendText: (openId, text) => send(openId, 'text', { text }),
    sendCard: (openId, card) => send(openId, 'interactive', card),
    updateCard: async (messageId, card) => {
      checked(
        (await client.im.v1.message.patch({
          path: { message_id: messageId },
          data: { content: JSON.stringify(card) },
        })) as ApiResult,
      );
    },
    downloadImage: async (messageId, imageKey) => {
      const res = await client.im.v1.messageResource.get({
        params: { type: 'image' },
        path: { message_id: messageId, file_key: imageKey },
      });
      const bytes = await readStreamBounded(res.getReadableStream(), MAX_IMAGE_BYTES);
      const rawType = (res.headers as Record<string, unknown> | undefined)?.['content-type'];
      const mimeType = typeof rawType === 'string' ? rawType.split(';', 1)[0]?.trim() : undefined;
      return {
        bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        ...(mimeType && mimeType.startsWith('image/') ? { mimeType } : {}),
      };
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
