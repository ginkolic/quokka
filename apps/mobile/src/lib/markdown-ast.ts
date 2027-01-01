// Pure Markdown parsing helpers (testable in Node without RN runtime) and native block-memoized
// Markdown renderer (DESIGN 6, 10). Safe URL protocols only; raw HTML stripped; HTTPS and
// first-party/workspace images render natively with tap-to-preview; code blocks scroll horizontally.
import { Marked, type Token, type Tokens } from 'marked';

const SAFE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

/**
 * Punctuation or symbol at the boundary of `**...**` (such as `**“更好”**`, `**含钙：**不能`,
 * `中文**(括号)**中文`, `中文**50%**提升`, or `中文**\`code\`**测试`). CommonMark flanking rules
 * reject emphasis when punctuation borders a CJK character with no whitespace; this inline
 * extension aligns mobile with Web's `@streamdown/cjk`.
 */
const EDGE_PUNCT_OR_SYMBOL = /^[\p{P}\p{S}]|[\p{P}\p{S}]$/u;
const CJK_STRONG_RE = /^\*\*([^\s*\n](?:(?:(?!\*\*)[^\n])*?[^\s*\n])?)\*\*/;

const mobileMarked = new Marked({
  gfm: true,
  breaks: false,
  extensions: [
    {
      name: 'strong',
      level: 'inline',
      start(src) {
        const idx = src.indexOf('**');
        return idx >= 0 ? idx : undefined;
      },
      tokenizer(src) {
        if (src.startsWith('***')) return undefined;
        const match = CJK_STRONG_RE.exec(src);
        if (!match) return undefined;
        const inner = match[1];
        if (!inner || !EDGE_PUNCT_OR_SYMBOL.test(inner)) return undefined;
        return {
          type: 'strong',
          raw: match[0],
          text: inner,
          tokens: this.lexer.inlineTokens(inner),
        };
      },
    },
  ],
});

export function safeHref(href: string | undefined): string | undefined {
  if (!href) return undefined;
  try {
    const url = new URL(href);
    return SAFE_PROTOCOLS.has(url.protocol) ? href : undefined;
  } catch {
    return undefined;
  }
}

const LEX_CACHE_MAX = 250;
const LEX_CACHE_MAX_CHARS = 50_000;
const lexCache = new Map<string, Token[]>();

export function lexMarkdown(source: string): Token[] {
  if (!source) return [];
  if (source.length <= LEX_CACHE_MAX_CHARS) {
    const cached = lexCache.get(source);
    if (cached) {
      // Refresh LRU recency.
      lexCache.delete(source);
      lexCache.set(source, cached);
      return cached;
    }
  }
  const tokens = mobileMarked.lexer(source);
  if (source.length <= LEX_CACHE_MAX_CHARS) {
    if (lexCache.size >= LEX_CACHE_MAX) {
      const oldestKey = lexCache.keys().next().value;
      if (oldestKey !== undefined) lexCache.delete(oldestKey);
    }
    lexCache.set(source, tokens);
  }
  return tokens;
}

/** Extract rendered H2 heading titles from Markdown, fast-pathing strings with no `##`. */
export function extractH2Titles(markdown: string): string[] {
  if (!markdown || !markdown.includes('##')) return [];
  const titles: string[] = [];
  for (const tok of lexMarkdown(markdown)) {
    if (tok.type === 'heading' && (tok as Tokens.Heading).depth === 2) {
      const h = tok as Tokens.Heading;
      const title = inlineText(h.tokens).trim() || h.text.trim();
      if (title) titles.push(title);
    }
  }
  return titles;
}

/** Extract rendered plain text from marked inline tokens (excludes link URLs and markdown syntax). */
export function inlineText(tokens: Token[] | undefined): string {
  if (!tokens || tokens.length === 0) return '';
  let out = '';
  for (const token of tokens) {
    switch (token.type) {
      case 'text': {
        const t = token as Tokens.Text;
        out += t.tokens ? inlineText(t.tokens) : t.text;
        break;
      }
      case 'strong':
      case 'em':
      case 'del': {
        const nested = token as Tokens.Strong | Tokens.Em | Tokens.Del;
        out += inlineText(nested.tokens);
        break;
      }
      case 'codespan':
        out += ` ${(token as Tokens.Codespan).text} `;
        break;
      case 'link': {
        const link = token as Tokens.Link;
        out += link.tokens && link.tokens.length > 0 ? inlineText(link.tokens) : link.text;
        break;
      }
      case 'image':
        out += (token as Tokens.Image).text ?? '';
        break;
      case 'br':
        out += '\n';
        break;
      case 'escape':
        out += (token as Tokens.Escape).text;
        break;
      case 'html':
        break;
      default:
        if ('text' in token && typeof token.text === 'string') {
          out += token.text;
        }
        break;
    }
  }
  return out;
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    cp >= 0x1f000
  );
}

const NARROW_CHARS = new Set([
  ' ',
  'i',
  'l',
  'I',
  '1',
  '.',
  ',',
  ':',
  ';',
  '|',
  "'",
  '"',
  '!',
  't',
  'f',
  'r',
  'j',
]);

function estimateTextWidth(text: string, fontSize: number): number {
  let maxLine = 0;
  for (const line of text.split('\n')) {
    let width = 0;
    for (const ch of line) {
      const cp = ch.codePointAt(0) ?? 0;
      if (isWideCodePoint(cp)) {
        width += fontSize * 1.04;
      } else if (NARROW_CHARS.has(ch)) {
        width += fontSize * 0.38;
      } else {
        width += fontSize * 0.62;
      }
    }
    if (width > maxLine) maxLine = width;
  }
  return maxLine;
}

export interface TableWidthOptions {
  containerWidth?: number;
  fontSize?: number;
  cellHorizontalPadding?: number;
  /** When true, column 0 has 0 left padding and later columns use `cellHorizontalPadding` as gutter. */
  flushOuterEdges?: boolean;
  minWidth?: number;
  maxWidth?: number;
}

const DEFAULT_MIN_COL_WIDTH = 52;
const DEFAULT_MAX_COL_WIDTH = 220;
const DEFAULT_FONT_SIZE = 14;
const DEFAULT_CELL_H_PADDING = 24;
const HEADER_WEIGHT_FACTOR = 1.06;
/** Minimum comfortable text width (in em) before a multi-line prose column prefers horizontal scroll. */
const COMFORTABLE_PROSE_EM = 6.5;

/**
 * Compute ordered-list marker width from body font size and the largest item number so 1-digit
 * markers stay tight while multi-digit markers (`10.`, `100.`) never wrap at any text scale.
 */
export function computeOrderedMarkerWidth(fontSize: number, maxNumber: number): number {
  const digits = String(Math.max(1, Math.floor(maxNumber))).length;
  if (digits === 1) return Math.ceil(fontSize * 1.15);
  return Math.ceil(fontSize * (0.6 + digits * 0.58));
}

export interface MarkdownBlockMemoSnapshot {
  raw: string;
  mode: string;
  fontSize: string;
  isFirst: boolean;
  hasNext: boolean;
  tone: 'primary' | 'secondary';
}

/** Pure memo comparator for MarkdownBlock so theme mode and fontSize switches always re-render. */
export function isSameMarkdownBlockRender(
  prev: MarkdownBlockMemoSnapshot,
  next: MarkdownBlockMemoSnapshot,
): boolean {
  return (
    prev.raw === next.raw &&
    prev.mode === next.mode &&
    prev.fontSize === next.fontSize &&
    prev.isFirst === next.isFirst &&
    prev.hasNext === next.hasNext &&
    prev.tone === next.tone
  );
}

/**
 * Whether an inline code span is long enough (e.g. a full CLI command or commit subject) that a
 * filled background highlight would wrap into ragged stacked grey blocks on narrow phone screens.
 */
export function isLongInlineCode(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 36 || (trimmed.length > 24 && /\s/.test(trimmed));
}

/**
 * Compute a single consistent width per column across header and body rows so columns stay aligned
 * in React Native's row-based Flex layout:
 * - Narrow tables expand within `containerWidth`, relieving clamped prose columns before short
 *   columns grow.
 * - 2- and 3-column prose tables on phones shrink only wide prose columns down to a comfortable
 *   readable floor so ordinary summary tables fit on screen without awkward horizontal clipping.
 * - Wider tables (4+ columns, large text, or unbreakable tokens) clamp wide columns cleanly and
 *   scroll horizontally while keeping short index columns (`#`, `1`) compact.
 */
export function computeTableColumnWidths(
  table: Tokens.Table,
  options: TableWidthOptions = {},
): number[] {
  const colCount = Math.max(table.header.length, ...table.rows.map((r) => r.length), 0);
  if (colCount === 0) return [];

  const fontSize = options.fontSize ?? DEFAULT_FONT_SIZE;
  const padding = options.cellHorizontalPadding ?? DEFAULT_CELL_H_PADDING;
  const flushOuterEdges = options.flushOuterEdges ?? false;
  const minWidth = options.minWidth ?? DEFAULT_MIN_COL_WIDTH;
  const containerWidth = options.containerWidth ?? 0;
  const target = containerWidth > 0 ? Math.floor(containerWidth) : 0;
  const colPad = (ci: number) => (flushOuterEdges && ci === 0 ? 0 : padding);
  const explicitMaxWidth = options.maxWidth;
  const wideFactor = colCount >= 4 ? 0.44 : 0.54;
  const maxWidth = Math.max(
    minWidth,
    explicitMaxWidth ??
      (target > 0
        ? Math.min(DEFAULT_MAX_COL_WIDTH, Math.max(140, Math.round(target * wideFactor)))
        : DEFAULT_MAX_COL_WIDTH),
  );

  const naturalWidths: number[] = [];
  const widths: number[] = [];
  for (let ci = 0; ci < colCount; ci++) {
    const pad = colPad(ci);
    const headerCell = table.header[ci];
    const headerText = headerCell ? inlineText(headerCell.tokens) || headerCell.text : '';
    let best = estimateTextWidth(headerText, fontSize) * HEADER_WEIGHT_FACTOR + pad;

    for (const row of table.rows) {
      const cell = row[ci];
      if (!cell) continue;
      const cellText = inlineText(cell.tokens) || cell.text;
      const w = estimateTextWidth(cellText, fontSize) + pad;
      if (w > best) best = w;
    }

    const colMin =
      flushOuterEdges && ci === 0
        ? options.minWidth !== undefined
          ? Math.max(36, minWidth - padding)
          : Math.max(24, Math.ceil(fontSize * 1.8))
        : minWidth;
    const natural = Math.max(colMin, Math.ceil(best));
    naturalWidths.push(natural);
    widths.push(Math.min(maxWidth, natural));
  }

  if (target > 0) {
    let total = widths.reduce((sum, w) => sum + w, 0);

    // For 2- and 3-column tables that barely overflow because wide prose columns took maxWidth,
    // proportionally tighten only the wide prose columns if every column stays comfortably readable.
    if (total > target && colCount <= 3 && explicitMaxWidth === undefined) {
      const floors = widths.map((w, ci) => {
        const proseFloor = Math.max(
          minWidth,
          Math.ceil(fontSize * COMFORTABLE_PROSE_EM) + colPad(ci),
        );
        return Math.min(w, proseFloor);
      });
      const floorTotal = floors.reduce((sum, f) => sum + f, 0);
      const hasShrinkable = widths.some((w, ci) => w > (floors[ci] ?? w));
      if (hasShrinkable && floorTotal <= target) {
        const spare = target - floorTotal;
        const weights = floors.map((f, ci) => {
          const excess = Math.max(0, (naturalWidths[ci] ?? f) - f);
          return excess > 0 ? Math.sqrt(excess) : 0;
        });
        const totalWeight = weights.reduce((sum, wt) => sum + wt, 0);
        const fitted = [...floors];
        if (spare > 0 && totalWeight > 0) {
          let granted = 0;
          for (let ci = 0; ci < fitted.length; ci++) {
            const wt = weights[ci] ?? 0;
            if (wt <= 0) continue;
            const cap = Math.max(0, (naturalWidths[ci] ?? fitted[ci]!) - fitted[ci]!);
            const add = Math.min(cap, Math.floor((spare * wt) / totalWeight));
            fitted[ci] = fitted[ci]! + add;
            granted += add;
          }
          let rem = spare - granted;
          for (let ci = fitted.length - 1; ci >= 0 && rem > 0; ci--) {
            if ((weights[ci] ?? 0) > 0) {
              fitted[ci] = fitted[ci]! + 1;
              rem--;
            }
          }
        }
        return fitted;
      }
    }

    if (total > 0 && total < target) {
      let spare = target - total;
      // First relieve columns that were clamped below their natural width so text avoids unnecessary
      // wrapping while short numeric/status columns stay compact.
      const deficits = widths.map((w, ci) => Math.max(0, (naturalWidths[ci] ?? w) - w));
      const totalDeficit = deficits.reduce((sum, d) => sum + d, 0);
      if (totalDeficit > 0) {
        const relief = Math.min(spare, totalDeficit);
        let granted = 0;
        for (let ci = 0; ci < widths.length; ci++) {
          const deficit = deficits[ci] ?? 0;
          if (deficit <= 0) continue;
          const add = Math.min(deficit, Math.floor((deficit * relief) / totalDeficit));
          widths[ci] = (widths[ci] ?? 0) + add;
          granted += add;
        }
        // Assign any rounding remainder to columns that still have a deficit.
        let rem = relief - granted;
        for (let ci = 0; ci < widths.length && rem > 0; ci++) {
          const cur = widths[ci] ?? 0;
          const nat = naturalWidths[ci] ?? cur;
          if (cur < nat) {
            widths[ci] = cur + 1;
            rem--;
          }
        }
        total = widths.reduce((sum, w) => sum + w, 0);
        spare = target - total;
      }

      if (spare > 0 && total > 0) {
        const scaled = widths.map((w) => Math.floor((w * target) / total));
        const scaledTotal = scaled.reduce((sum, w) => sum + w, 0);
        const last = scaled.length - 1;
        if (last >= 0 && scaled[last] !== undefined) {
          scaled[last] += target - scaledTotal;
        }
        return scaled;
      }
      return widths;
    }
  }

  return widths;
}

export interface ScrollTrackMetrics {
  /** Proportional width of the indicator thumb in [0.18, 1]. */
  thumbRatio: number;
  /** Leading offset ratio in [0, 1 - thumbRatio]. */
  offsetRatio: number;
}

/** Pure thumb/offset math for the quiet 2px horizontal scroll track on overflowing tables. */
export function computeScrollTrackMetrics(
  scrollX: number,
  contentWidth: number,
  viewportWidth: number,
): ScrollTrackMetrics {
  if (contentWidth <= 0 || viewportWidth <= 0 || contentWidth <= viewportWidth) {
    return { thumbRatio: 1, offsetRatio: 0 };
  }
  const thumbRatio = Math.max(0.18, Math.min(1, viewportWidth / contentWidth));
  const maxScroll = contentWidth - viewportWidth;
  const progress = Math.max(0, Math.min(1, scrollX / maxScroll));
  const offsetRatio = progress * (1 - thumbRatio);
  return { thumbRatio, offsetRatio };
}

export type TextLinkSegment =
  { kind: 'text'; text: string } | { kind: 'link'; text: string; href: string };

const PLAIN_URL_RE = /https?:\/\/[^\s<>"{}|\\^`[\]\u3000-\u303f\uff00-\uffef\u2018-\u201f]+/g;
const TRAILING_URL_PUNCT = /[.,;:!?'"\u2019\u201d]+$/;

function trimTrailingUrlPunct(raw: string): { url: string; trailing: string } {
  let url = raw;
  let trailing = '';
  while (url.length > 0) {
    const last = url[url.length - 1]!;
    if (last === ')' || last === ']') {
      const open = last === ')' ? '(' : '[';
      const opens = url.split(open).length - 1;
      const closes = url.split(last).length - 1;
      if (closes > opens) {
        url = url.slice(0, -1);
        trailing = last + trailing;
        continue;
      }
      break;
    }
    const punctMatch = TRAILING_URL_PUNCT.exec(url);
    if (punctMatch) {
      url = url.slice(0, -punctMatch[0].length);
      trailing = punctMatch[0] + trailing;
      continue;
    }
    break;
  }
  return { url, trailing };
}

/** Split plain user-bubble text into text runs and safe clickable HTTP(S) links. */
export function splitTextWithLinks(text: string): TextLinkSegment[] {
  if (!text || (!text.includes('http://') && !text.includes('https://'))) {
    return text ? [{ kind: 'text', text }] : [];
  }
  const segments: TextLinkSegment[] = [];
  let cursor = 0;
  PLAIN_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLAIN_URL_RE.exec(text)) !== null) {
    const start = match.index;
    const { url, trailing } = trimTrailingUrlPunct(match[0]);
    const href = safeHref(url);
    if (!href) continue;
    if (start > cursor) {
      segments.push({ kind: 'text', text: text.slice(cursor, start) });
    }
    segments.push({ kind: 'link', text: url, href });
    cursor = start + match[0].length - trailing.length;
  }
  if (cursor < text.length) {
    segments.push({ kind: 'text', text: text.slice(cursor) });
  }
  return segments;
}

/**
 * Format a conversation outline title cleanly when a user message is a bare URL: prefer the
 * assistant reply's first H2 heading paired with the hostname (or hostname alone) instead of
 * dumping a truncated opaque URL string into the outline drawer.
 */
export function formatOutlineTitle(
  rawText: string,
  sections: readonly string[],
  fallback: string,
): string {
  const normalized = rawText.replace(/\s+/g, ' ').trim();
  if (!normalized) return fallback;
  const candidate = safeHref(normalized);
  if (candidate && !/\s/.test(normalized)) {
    try {
      const host = new URL(candidate).hostname.replace(/^www\./i, '');
      const firstSection = sections.find((s) => s.trim().length > 0)?.trim();
      if (firstSection && host) return `${firstSection} · ${host}`;
      if (host) return host;
    } catch {
      // Fall back to normalized raw text.
    }
  }
  return normalized;
}

export type ParagraphSegment =
  { kind: 'inline'; tokens: Token[] } | { kind: 'image'; token: Tokens.Image };

/**
 * Split a paragraph's inline tokens into interleaved text runs and standalone image blocks so
 * React Native can lay out native `<Image>` views cleanly without nesting block views inside `<Text>`.
 * Also unwraps images nested inside links (`[![alt](img)](href)`), emphasis, or `text` sub-tokens.
 */
export function splitParagraphSegments(tokens: Token[] | undefined): ParagraphSegment[] {
  if (!tokens || tokens.length === 0) return [];
  const out: ParagraphSegment[] = [];
  let buf: Token[] = [];
  const flush = () => {
    if (buf.length === 0) return;
    // Skip whitespace-only text buffers between consecutive images.
    const hasContent = buf.some(
      (tok) => tok.type !== 'text' || Boolean((tok as Tokens.Text).text.trim()),
    );
    if (hasContent) out.push({ kind: 'inline', tokens: buf });
    buf = [];
  };
  const containsImage = (list: Token[] | undefined): boolean => {
    if (!list || list.length === 0) return false;
    for (const child of list) {
      if (child.type === 'image') return true;
      if (
        (child.type === 'link' ||
          child.type === 'strong' ||
          child.type === 'em' ||
          child.type === 'del' ||
          child.type === 'text') &&
        containsImage((child as { tokens?: Token[] }).tokens)
      ) {
        return true;
      }
    }
    return false;
  };
  const walk = (list: Token[]) => {
    for (const tok of list) {
      if (tok.type === 'image') {
        flush();
        out.push({ kind: 'image', token: tok as Tokens.Image });
        continue;
      }
      if (
        (tok.type === 'link' ||
          tok.type === 'strong' ||
          tok.type === 'em' ||
          tok.type === 'del' ||
          tok.type === 'text') &&
        containsImage((tok as { tokens?: Token[] }).tokens)
      ) {
        walk((tok as { tokens: Token[] }).tokens);
        continue;
      }
      buf.push(tok);
    }
  };
  walk(tokens);
  flush();
  return out;
}

export type { Token, Tokens };
