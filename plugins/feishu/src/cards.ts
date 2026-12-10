// Approval cards in Feishu: the approval anatomy in a reduced form (DESIGN 3, 15). What, where, why,
// whether it can be undone and who asks come first; then optional reply-to context and the content.
// Approving once and denying are the only answers here; other ways to allow stay in the app. A
// confirm-floor card shows its full content, and when that does not fit it offers no approval and
// links to the app instead (PRODUCT 6). Every text from the card is plain text, so outside content
// cannot format the card.
import type { Approval } from '@quokka/plugin-sdk';
import { t } from '@quokka/strings';

/** Longer previews are cut, and the rest is in the app. */
export const PREVIEW_MAX = 1500;
/** A confirm-floor card longer than this cannot be confirmed in Feishu. */
export const FLOOR_MAX = 3000;
/** Maximum length for single-line card header titles. */
export const TITLE_MAX = 120;
/** Maximum length for non-confirm-floor metadata fields (`where`, `why`). */
export const FIELD_MAX = 300;
/** Maximum length for plain-text `replyTo` excerpts shown on approval cards. */
export const REPLY_TO_MAX = 400;
/** Fields longer than this use full-width layout instead of narrow two-column `is_short`. */
const SHORT_FIELD_THRESHOLD = 40;
/** Safe serialized UTF-8 byte budget below Feishu's 30 KB interactive card limit. */
export const CARD_MAX_BYTES = 24_000;

const plain = (content: string) => ({ tag: 'plain_text', content });

/** Slice to at most `maxChars` UTF-16 code units without splitting a surrogate pair. */
export function sliceSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return '';
  let end = maxChars;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function truncateText(text: string, maxChars: number): { text: string; cut: boolean } {
  if (text.length <= maxChars) return { text, cut: false };
  return { text: `${sliceSafe(text, Math.max(1, maxChars - 1)).trimEnd()}…`, cut: true };
}

function singleLineTitle(text: string): { text: string; shortened: boolean } {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  const truncated = truncateText(collapsed, TITLE_MAX);
  return { text: truncated.text, shortened: truncated.cut || collapsed !== text.trim() };
}

function jsonBytes(value: object): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function safeCardUrl(raw: string | undefined, httpOnly: boolean): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return trimmed;
    if (!httpOnly && parsed.protocol === 'quokka:') return trimmed;
    return undefined;
  } catch {
    return undefined;
  }
}

export interface ApprovalCardOptions {
  /** Only emit `http://` / `https://` URLs in `multi_url` (used as fallback if Feishu rejects custom schemes). */
  httpOnly?: boolean;
}

function replyToElements(approval: Approval): object[] {
  const reply = approval.replyTo;
  if (!reply?.text?.trim()) return [];
  const label = reply.author?.trim()
    ? t('feishu.card.replyToAuthor', { author: truncateText(reply.author.trim(), 80).text })
    : t('feishu.card.replyTo');
  const body = truncateText(reply.text.trim(), REPLY_TO_MAX).text;
  return [{ tag: 'div', text: plain(`${label}\n${body}`) }];
}

function buildApprovalCard(
  approval: Approval,
  links: CardLinks | string | undefined,
  fits: boolean,
  previewLimit = PREVIEW_MAX,
  options: ApprovalCardOptions = {},
): object {
  const full = approval.confirmFloor;
  const isProposal = approval.proposal !== undefined;
  const cut = !full && approval.preview.length > previewLimit;
  const preview = cut
    ? `${sliceSafe(approval.preview, previewLimit)}…\n${t('feishu.card.rest')}`
    : fits
      ? approval.preview
      : t('feishu.card.tooLong');
  const title = singleLineTitle(approval.what);
  const where = full && fits ? approval.where : truncateText(approval.where, FIELD_MAX).text;
  const why = full && fits ? approval.why : truncateText(approval.why, FIELD_MAX).text;
  const shortFields =
    where.length <= SHORT_FIELD_THRESHOLD &&
    why.length <= SHORT_FIELD_THRESHOLD &&
    !where.includes('\n') &&
    !why.includes('\n');
  const approveLabel = isProposal
    ? t('feishu.card.startTask')
    : t(full ? 'feishu.card.confirm' : 'feishu.card.approve');
  const denyLabel = isProposal ? t('feishu.card.skipTask') : t('feishu.card.deny');
  const answers = fits
    ? [
        {
          tag: 'action',
          actions: [
            {
              tag: 'button',
              text: plain(approveLabel),
              type: 'primary',
              value: { approvalId: approval.id, answer: 'once' },
            },
            {
              tag: 'button',
              text: plain(denyLabel),
              type: 'default',
              value: { approvalId: approval.id, answer: 'deny' },
            },
          ],
        },
      ]
    : [];
  const fullWhatElement =
    full && fits && title.shortened ? [{ tag: 'div', text: plain(approval.what) }] : [];
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: full ? 'orange' : 'blue', title: plain(title.text) },
    elements: [
      ...fullWhatElement,
      {
        tag: 'div',
        fields: [
          { is_short: shortFields, text: plain(`${t('feishu.card.where')}\n${where}`) },
          { is_short: shortFields, text: plain(`${t('feishu.card.why')}\n${why}`) },
        ],
      },
      { tag: 'div', text: plain(marks(approval)) },
      ...replyToElements(approval),
      { tag: 'hr' },
      { tag: 'div', text: plain(preview) },
      { tag: 'note', elements: [plain(t('feishu.card.who', { runtime: approval.runtime }))] },
      ...answers,
      ...(!fits || cut ? linkButton(links, options.httpOnly === true) : []),
    ],
  };
}

/** Whether the full content fits a card (character and UTF-8 byte budget), so it may be confirmed here. */
export function confirmable(approval: Approval): boolean {
  if (!approval.confirmFloor) return true;
  if (approval.preview.length > FLOOR_MAX) return false;
  return jsonBytes(buildApprovalCard(approval, undefined, true)) <= CARD_MAX_BYTES;
}

function marks(approval: Approval): string {
  const effect = t(approval.reversible ? 'feishu.card.reversible' : 'feishu.card.irreversible');
  return approval.confirmFloor ? `${effect} · ${t('feishu.card.floor')}` : effect;
}

export interface CardLinks {
  web?: string | undefined;
  mobile?: string | undefined;
}

function linkButton(links: CardLinks | string | undefined, httpOnly = false) {
  const web = safeCardUrl(typeof links === 'string' ? links : links?.web, httpOnly);
  const mobile = safeCardUrl(typeof links === 'string' ? undefined : links?.mobile, httpOnly);
  const fallback = web ?? mobile;
  if (!fallback) return [];
  const phone = mobile ?? fallback;
  return [
    {
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: plain(t('feishu.card.open')),
          type: 'default',
          multi_url: { url: fallback, pc_url: fallback, android_url: phone, ios_url: phone },
        },
      ],
    },
  ];
}

/** A card waiting on the user. */
export function approvalCard(
  approval: Approval,
  links: CardLinks | string | undefined,
  options: ApprovalCardOptions = {},
): object {
  const fits = confirmable(approval);
  const card = buildApprovalCard(approval, links, fits, PREVIEW_MAX, options);
  if (!approval.confirmFloor && jsonBytes(card) > CARD_MAX_BYTES) {
    return buildApprovalCard(approval, links, fits, Math.min(PREVIEW_MAX, 600), options);
  }
  return card;
}

/** A card that was answered, ran out of time, or stopped applying. */
export function settledCard(approval: Approval): object {
  const state =
    approval.state === 'approved'
      ? t('feishu.card.approved')
      : approval.state === 'denied'
        ? t('feishu.card.denied')
        : approval.state === 'expired'
          ? t('feishu.card.expired')
          : approval.answer === 'revise'
            ? t('feishu.card.revised')
            : t('feishu.card.void');
  const title = singleLineTitle(approval.what).text;
  const where = truncateText(approval.where, FIELD_MAX).text;
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: 'grey', title: plain(title) },
    elements: [
      { tag: 'div', text: plain(`${t('feishu.card.where')}  ${where}`) },
      { tag: 'note', elements: [plain(state)] },
    ],
  };
}
