// Approval cards in Feishu: the approval anatomy in a reduced form (DESIGN 3, 15). What, where, why,
// whether it can be undone and who asks come first; then optional reply-to context and the content.
// Approving once and denying are the only answers here; other ways to allow stay in the app. A
// confirm-floor card shows its full content, and when that does not fit it offers no approval and
// links to the app instead (PRODUCT 6). Every text from the card is plain text, so outside content
// cannot format the card.
import type { Approval } from '@quokka/plugin-sdk';
import { t } from '@quokka/strings';
import { sliceSafe } from './markdown.ts';

export { sliceSafe };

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
/** Fields longer than this use full-width stacked layout instead of two-column `column_set`. */
const SHORT_FIELD_THRESHOLD = 40;
/** Safe serialized UTF-8 byte budget below Feishu's 30 KB interactive card limit. */
export const CARD_MAX_BYTES = 24_000;

interface PlainTextStyle {
  size?: 'normal' | 'notation';
  color?: 'default' | 'grey' | 'orange';
}

const plain = (content: string, style?: PlainTextStyle) => ({
  tag: 'plain_text',
  content,
  ...(style?.size ? { text_size: style.size } : {}),
  ...(style?.color ? { text_color: style.color } : {}),
});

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
  /** Only emit `http://` / `https://` URLs in `open_url` (used as fallback if Feishu rejects custom schemes). */
  httpOnly?: boolean;
}

export interface SettledCardOptions {
  /**
   * Card JSON schema version matching the originally sent card (`1` for legacy pre-upgrade cards,
   * `2` for Card JSON 2.0). Feishu rejects cross-version card updates.
   */
  schemaVersion?: 1 | 2;
}

function headerTags(approval: Approval): object[] {
  const effect = t(approval.reversible ? 'feishu.card.reversible' : 'feishu.card.irreversible');
  const tags: object[] = [
    {
      tag: 'text_tag',
      text: plain(effect),
      color: approval.reversible ? 'neutral' : 'orange',
    },
  ];
  if (approval.confirmFloor) {
    tags.push({
      tag: 'text_tag',
      text: plain(t('feishu.card.floor')),
      color: 'orange',
    });
  }
  return tags;
}

function fieldElements(label: string, value: string): object[] {
  return [
    { tag: 'div', text: plain(label, { size: 'notation', color: 'grey' }) },
    { tag: 'div', margin: '-4px 0px 0px 0px', text: plain(value) },
  ];
}

function metadataElements(where: string, why: string, shortFields: boolean): object[] {
  if (shortFields) {
    return [
      {
        tag: 'column_set',
        flex_mode: 'bisect',
        horizontal_spacing: '12px',
        background_style: 'default',
        columns: [
          {
            tag: 'column',
            width: 'weighted',
            weight: 1,
            vertical_align: 'top',
            vertical_spacing: '2px',
            elements: [
              {
                tag: 'div',
                text: plain(t('feishu.card.where'), { size: 'notation', color: 'grey' }),
              },
              { tag: 'div', text: plain(where) },
            ],
          },
          {
            tag: 'column',
            width: 'weighted',
            weight: 1,
            vertical_align: 'top',
            vertical_spacing: '2px',
            elements: [
              {
                tag: 'div',
                text: plain(t('feishu.card.why'), { size: 'notation', color: 'grey' }),
              },
              { tag: 'div', text: plain(why) },
            ],
          },
        ],
      },
    ];
  }
  return [
    ...fieldElements(t('feishu.card.where'), where),
    ...fieldElements(t('feishu.card.why'), why),
  ];
}

function shadedBox(elements: object[]): object {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    background_style: 'grey',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        vertical_align: 'top',
        vertical_spacing: '4px',
        padding: '8px',
        elements,
      },
    ],
  };
}

function replyToElements(approval: Approval): object[] {
  const reply = approval.replyTo;
  if (!reply?.text?.trim()) return [];
  const label = reply.author?.trim()
    ? t('feishu.card.replyToAuthor', { author: truncateText(reply.author.trim(), 80).text })
    : t('feishu.card.replyTo');
  const body = truncateText(reply.text.trim(), REPLY_TO_MAX).text;
  return [
    shadedBox([
      { tag: 'div', text: plain(label, { size: 'notation', color: 'grey' }) },
      { tag: 'div', text: plain(body) },
    ]),
  ];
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
          tag: 'column_set',
          flex_mode: 'none',
          horizontal_spacing: '8px',
          background_style: 'default',
          columns: [
            {
              tag: 'column',
              width: 'weighted',
              weight: 3,
              vertical_align: 'top',
              elements: [
                {
                  tag: 'button',
                  text: plain(approveLabel),
                  type: 'primary_filled',
                  width: 'fill',
                  behaviors: [
                    { type: 'callback', value: { approvalId: approval.id, answer: 'once' } },
                  ],
                },
              ],
            },
            {
              tag: 'column',
              width: 'weighted',
              weight: 2,
              vertical_align: 'top',
              elements: [
                {
                  tag: 'button',
                  text: plain(denyLabel),
                  type: 'default',
                  width: 'fill',
                  behaviors: [
                    { type: 'callback', value: { approvalId: approval.id, answer: 'deny' } },
                  ],
                },
              ],
            },
          ],
        },
      ]
    : [];
  const fullWhatElement =
    full && fits && title.shortened ? [{ tag: 'div', text: plain(approval.what) }] : [];
  const previewElements = !fits
    ? [{ tag: 'div', text: plain(preview, { color: 'orange' }) }]
    : preview
      ? [shadedBox([{ tag: 'div', text: plain(preview) }])]
      : [];
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      summary: { content: title.text },
    },
    header: {
      template: full ? 'orange' : 'blue',
      title: plain(title.text),
      text_tag_list: headerTags(approval),
    },
    body: {
      direction: 'vertical',
      padding: '12px 12px 12px 12px',
      vertical_spacing: '8px',
      elements: [
        ...fullWhatElement,
        ...metadataElements(where, why, shortFields),
        ...replyToElements(approval),
        { tag: 'hr' },
        ...previewElements,
        {
          tag: 'div',
          text: plain(t('feishu.card.who', { runtime: approval.runtime }), {
            size: 'notation',
            color: 'grey',
          }),
        },
        ...answers,
        ...(!fits || cut ? linkButton(links, options.httpOnly === true) : []),
      ],
    },
  };
}

/** Whether the full content fits a card (character and UTF-8 byte budget), so it may be confirmed here. */
export function confirmable(approval: Approval): boolean {
  if (!approval.confirmFloor) return true;
  if (approval.preview.length > FLOOR_MAX) return false;
  return jsonBytes(buildApprovalCard(approval, undefined, true)) <= CARD_MAX_BYTES;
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
      tag: 'button',
      text: plain(t('feishu.card.open')),
      type: 'default',
      width: 'fill',
      behaviors: [
        {
          type: 'open_url',
          default_url: fallback,
          pc_url: fallback,
          android_url: phone,
          ios_url: phone,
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
export function settledCard(approval: Approval, options: SettledCardOptions = {}): object {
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
  if (options.schemaVersion === 1) {
    return {
      config: { wide_screen_mode: true, update_multi: true },
      header: { template: 'grey', title: plain(title) },
      elements: [
        { tag: 'div', text: plain(`${t('feishu.card.where')}  ${where}`) },
        { tag: 'note', elements: [plain(state)] },
      ],
    };
  }
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      summary: { content: `${title} · ${state}` },
    },
    header: { template: 'grey', title: plain(title) },
    body: {
      direction: 'vertical',
      padding: '12px 12px 12px 12px',
      vertical_spacing: '6px',
      elements: [
        { tag: 'div', text: plain(`${t('feishu.card.where')}  ${where}`) },
        { tag: 'div', text: plain(state, { size: 'notation', color: 'grey' }) },
      ],
    },
  };
}
