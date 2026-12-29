// Feishu (Lark) as a plugin (PRODUCT 6, 7): chat with the main assistant, receive the daily brief
// and reminders, and answer approval cards, with the user's own Feishu app over its long
// connection. It answers only the one person the user bound. Setting up is one scan: Feishu
// creates the app, hands back its credentials, and the person who scanned is the one bound. Filling
// in an existing app's id and secret and sending a one-time code stays as the fallback.
import { UserError, definePlugin, type Plugin } from '@quokka/plugin-sdk';
import { t } from '@quokka/strings';
import {
  FeishuChannel,
  formatOutboundText,
  OUTBOUND_TEXT_MAX,
  OUTBOUND_TEXT_MAX_BYTES,
} from './channel.ts';
import { connect, register, type Connect, type Register } from './connection.ts';

export {
  approvalCard,
  CARD_MAX_BYTES,
  confirmable,
  FIELD_MAX,
  FLOOR_MAX,
  PREVIEW_MAX,
  REPLY_TO_MAX,
  settledCard,
  sliceSafe,
  TITLE_MAX,
  type ApprovalCardOptions,
  type CardLinks,
  type SettledCardOptions,
} from './cards.ts';
export {
  buildMarkdownCard,
  extractQuokkaAttachments,
  hasMarkdownTable,
  markdownToPlainText,
  normalizeFeishuMarkdown,
  type ExtractAttachmentsResult,
  type NormalizeMarkdownOptions,
} from './markdown.ts';
export { formatOutboundText, OUTBOUND_TEXT_MAX, OUTBOUND_TEXT_MAX_BYTES };
export {
  buildPostPayload,
  createDedupeCache,
  deliverMarkdown,
  isFallbackEligibleError,
  parseFile,
  parsePost,
  ResourceTooLargeError,
  stripMentions,
} from './connection.ts';
export type {
  ApiResult,
  CardPress,
  CardReply,
  Connect,
  ConnectionEvents,
  CreateFeishuMessage,
  FeishuConfig,
  FeishuConnection,
  FeishuHandlers,
  FeishuMention,
  IncomingFile,
  IncomingMessage,
  Register,
  Registered,
} from './connection.ts';

export interface FeishuOptions {
  /** Replaces the connection to Feishu, for tests. */
  connect?: Connect;
  /** Replaces creating an app by scanning, for tests. */
  register?: Register;
}

const PROMPT = [
  'Feishu channel:',
  '- Feishu is connected as a 1:1 direct-message channel for the bound user (replies, briefs,',
  '  reminders, and approval cards sync there). This plugin does not provide tools to list Feishu',
  '  group chats, contacts, or Feishu docs.',
].join('\n');

export function feishuPlugin(options: FeishuOptions = {}): Plugin {
  return definePlugin({
    manifest: {
      id: 'feishu',
      name: t('plugin.feishu.name'),
      summary: t('plugin.feishu.summary'),
      programs: [],
      services: ['open.feishu.cn', 'open.larksuite.com'],
      effects: [],
      settings: [
        {
          key: 'appId',
          label: t('plugin.feishu.appId'),
          kind: 'text',
          hint: t('plugin.feishu.appIdHint'),
        },
        { key: 'appSecret', label: t('plugin.feishu.appSecret'), kind: 'secret' },
        {
          key: 'domain',
          label: t('plugin.feishu.domain'),
          kind: 'choice',
          options: [
            { value: 'feishu', label: t('plugin.feishu.domainFeishu') },
            { value: 'lark', label: t('plugin.feishu.domainLark') },
          ],
        },
      ],
      binding: { hint: t('plugin.feishu.bindingHint') },
      setup: { label: t('plugin.feishu.setup'), hint: t('plugin.feishu.setupHint') },
    },
    async setup({ signal, show }) {
      try {
        const app = await (options.register ?? register)({
          signal,
          show: (url, expiresInMs) => show({ url, expiresInMs }),
          // Feishu puts the scanning user's name in place of {user}.
          name: t('plugin.feishu.appName', { user: '{user}' }),
          description: t('plugin.feishu.appDescription'),
        });
        return {
          config: { appId: app.appId, appSecret: app.appSecret, domain: app.domain },
          ...(app.openId ? { bind: { id: app.openId } } : {}),
        };
      } catch (err) {
        const code = (err as { code?: unknown }).code;
        if (code === 'access_denied') throw new UserError(t('feishu.setup.denied'));
        if (code === 'expired_token') throw new UserError(t('feishu.setup.expired'));
        if (code === 'abort') throw err;
        throw new UserError(t('feishu.setup.failed', { detail: (err as Error).message }));
      }
    },
    activate(ctx) {
      return {
        channels: [new FeishuChannel(ctx, options.connect ?? connect)],
        prompt: PROMPT,
      };
    },
  });
}
