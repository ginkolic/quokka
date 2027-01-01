// Feishu outbound Markdown preparation: cleans Quokka-internal attachment and relative links,
// normalizes CommonMark/GFM quirks for Feishu's `post` (`md` tag) and Card JSON 2.0 `markdown`
// renderers, detects GFM tables for Card 2.0 routing, performs Markdown-aware truncation that
// never leaves unclosed code fences or broken links, and provides a clean plain-text fallback.
import { t } from '@quokka/strings';

/** Safe outbound Feishu text cap; anything longer links to the app (DESIGN 2). */
export const OUTBOUND_TEXT_MAX = 3000;
export const OUTBOUND_TEXT_MAX_BYTES = 12_000;

/** Feishu Card JSON 2.0 allows at most 4 tables inside a single `markdown` element. */
const CARD_MARKDOWN_MAX_TABLES = 4;
const CARD_SUMMARY_MAX = 100;

/** Pictures and files referenced by Quokka's internal attachment route. */
export const QUOKKA_ATTACHMENT = /(!?)\[([^\]]*)\]\(\/api\/assistant\/attachments\/([\w-]+)\)/g;
/** Workspace raster images referenced by Quokka's first-party task image route. */
export const QUOKKA_TASK_IMAGE =
  /(!?)\[([^\]]*)\]\((?:\/api)?\/tasks\/([\w-]{1,64})\/image\?([^)\s]+)\)/g;

const FEISHU_IMAGE_KEY = /^img_[A-Za-z0-9_-]+$/;
const ATX_HEADING = /^#{1,6}\s+/;
const BLOCKQUOTE_LINE = /^\s*>/;
const LIST_LINE = /^\s*(?:[-*+]\s+|\d+[.)]\s+)/;
const LIST_CONT_LINE = /^\s{2,}\S/;
const CODE_PLACEHOLDER_LINE = /^\x00CB(\d+)\x00$/;

/** Linear-time GFM table delimiter row check (avoids regex backtracking on whitespace). */
function isTableDelimiterLine(line: string): boolean {
  let trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  const cells = trimmed.split('|');
  if (cells.length === 0) return false;
  return cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()));
}

/** Linear-time CommonMark thematic break check (`---`, `***`, `___` with optional spaces). */
function isHorizontalRule(line: string): boolean {
  const compact = line.replace(/\s+/g, '');
  if (compact.length < 3) return false;
  const ch = compact[0];
  if (ch !== '-' && ch !== '*' && ch !== '_') return false;
  for (let i = 1; i < compact.length; i++) {
    if (compact[i] !== ch) return false;
  }
  return true;
}

/** Slice to at most `maxChars` UTF-16 code units without splitting a surrogate pair. */
export function sliceSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return '';
  let end = maxChars;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function isHttpUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const encoded = trimmed.replace(/\s+/g, '%20');
  try {
    const parsed = new URL(encoded);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return encoded;
    return undefined;
  } catch {
    return undefined;
  }
}

interface FenceState {
  char: '`' | '~';
  len: number;
}

function matchFenceOpen(line: string): FenceState | undefined {
  const match = line.match(/^\s{0,3}(`{3,}|~{3,})/);
  if (!match) return undefined;
  const marker = match[1]!;
  const char = marker[0] as '`' | '~';
  // CommonMark: backtick fence info strings cannot contain backticks.
  if (char === '`' && line.slice(match[0].length).includes('`')) return undefined;
  return { char, len: marker.length };
}

function isFenceClose(line: string, open: FenceState): boolean {
  const indent = line.length - line.trimStart().length;
  if (indent > 3) return false;
  const trimmed = line.trim();
  if (trimmed.length < open.len) return false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== open.char) return false;
  }
  return true;
}

/**
 * Extract fenced code blocks into placeholders so Markdown rewrites never mangle code contents.
 * Unclosed fences at EOF are closed cleanly so trailing prose or links are never swallowed.
 */
function protectFencedCodeBlocks(input: string): { text: string; blocks: string[] } {
  const lines = input.split('\n');
  const out: string[] = [];
  const blocks: string[] = [];
  let open: FenceState | undefined;
  let buf: string[] = [];

  for (const line of lines) {
    if (!open) {
      const started = matchFenceOpen(line);
      if (started) {
        open = started;
        buf = [line];
      } else {
        out.push(line);
      }
      continue;
    }
    buf.push(line);
    if (isFenceClose(line, open)) {
      const idx = blocks.push(buf.join('\n')) - 1;
      out.push(`\x00CB${idx}\x00`);
      open = undefined;
      buf = [];
    }
  }

  if (open) {
    buf.push(open.char.repeat(open.len));
    const idx = blocks.push(buf.join('\n')) - 1;
    out.push(`\x00CB${idx}\x00`);
  }

  return { text: out.join('\n'), blocks };
}

/** Extract inline code spans into placeholders so link/HTML regexes never touch inline code. */
function protectInlineCode(input: string): { text: string; spans: string[] } {
  const spans: string[] = [];
  const text = input.replace(/(`+)([^\n`]+?)\1/g, (match) => {
    const idx = spans.push(match) - 1;
    return `\x00IC${idx}\x00`;
  });
  return { text, spans };
}

function restorePlaceholders(
  text: string,
  blocks: readonly string[],
  spans: readonly string[],
): string {
  let out = text.replace(/\x00IC(\d+)\x00/g, (_m, i: string) => spans[Number(i)] ?? '');
  out = out.replace(/\x00CB(\d+)\x00/g, (_m, i: string) => blocks[Number(i)] ?? '');
  return out;
}

/** Compute the set of line indices that belong to valid GFM tables (outside fenced code blocks). */
function findTableLineIndices(lines: readonly string[]): Set<number> {
  const tableLines = new Set<number>();
  for (let i = 0; i + 1 < lines.length; i++) {
    const header = lines[i]!;
    const sep = lines[i + 1]!;
    if (!header.includes('|') || !sep.includes('|')) continue;
    if (CODE_PLACEHOLDER_LINE.test(header) || CODE_PLACEHOLDER_LINE.test(sep)) continue;
    if (!isTableDelimiterLine(sep)) continue;
    tableLines.add(i);
    tableLines.add(i + 1);
    let j = i + 2;
    while (j < lines.length) {
      const row = lines[j]!;
      if (!row.trim() || !row.includes('|') || CODE_PLACEHOLDER_LINE.test(row)) break;
      tableLines.add(j);
      j++;
    }
    i = j - 1;
  }
  return tableLines;
}

/** Return true if `markdown` contains at least one GFM table outside fenced code blocks. */
export function hasMarkdownTable(markdown: string): boolean {
  const cleaned = markdown.replace(/\r\n?/g, '\n').replace(/\x00/g, '');
  const { text } = protectFencedCodeBlocks(cleaned);
  return findTableLineIndices(text.split('\n')).size > 0;
}

export interface ExtractedTaskImage {
  taskId: string;
  path: string;
}

export interface ExtractAttachmentsResult {
  text: string;
  attachmentIds: string[];
  taskImages: ExtractedTaskImage[];
}

/**
 * Extract `/api/assistant/attachments/<id>` and `/api/tasks/<taskId>/image?path=...` Markdown
 * references from outbound text so the channel can upload and deliver them natively via Feishu
 * image/file APIs while removing broken local URLs.
 */
export function extractQuokkaAttachments(markdown: string): ExtractAttachmentsResult {
  const cleaned = markdown.replace(/\r\n?/g, '\n').replace(/\x00/g, '');
  const { text: withoutFences, blocks } = protectFencedCodeBlocks(cleaned);
  const { text: withoutInline, spans } = protectInlineCode(withoutFences);
  const ids = new Set<string>();
  const taskImages: ExtractedTaskImage[] = [];
  const seenTaskImg = new Set<string>();
  let rewritten = withoutInline.replace(
    QUOKKA_ATTACHMENT,
    (_all, image: string, label: string, id: string) => {
      ids.add(id);
      return image ? '' : label.trim();
    },
  );
  rewritten = rewritten.replace(
    QUOKKA_TASK_IMAGE,
    (all, image: string, label: string, taskId: string, query: string) => {
      const rawPath = new URLSearchParams(query).get('path')?.trim() ?? '';
      const norm = rawPath.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
      const segments = norm.split('/').filter((s) => s.length > 0 && s !== '.');
      if (
        segments.length === 0 ||
        segments.includes('..') ||
        segments[0]?.toLowerCase() === '.git' ||
        segments[0]?.toLowerCase() === '.quokka'
      ) {
        return all;
      }
      const safePath = segments.join('/');
      const key = `${taskId}\0${safePath}`;
      if (!seenTaskImg.has(key)) {
        seenTaskImg.add(key);
        taskImages.push({ taskId, path: safePath });
      }
      return image ? '' : label.trim();
    },
  );
  return {
    text: restorePlaceholders(rewritten, blocks, spans).trim(),
    attachmentIds: [...ids],
    taskImages,
  };
}

function rewriteLinksAndImages(
  text: string,
  resolveAppLink?: (path: string) => string | undefined,
): string {
  // Rewrite Markdown images: keep Feishu `img_*` keys, turn http(s) URLs into clickable links,
  // and drop local/relative paths that Feishu cannot render.
  let out = text.replace(
    /(?<!\\)!\[((?:[^\]\\\n]|\\.)*)\]\(((?:[^()\n\\]|\\.|(?:\([^()\n]*\)))+)\)/g,
    (_all, rawAlt: string, rawTarget: string) => {
      const alt = rawAlt.trim();
      const target =
        rawTarget
          .trim()
          .replace(/^<(.+)>$/, '$1')
          .split(/\s+/)[0] ?? '';
      if (FEISHU_IMAGE_KEY.test(target)) return `![${alt}](${target})`;
      const http = isHttpUrl(target);
      if (http) return `[${alt || http}](${http})`;
      return alt;
    },
  );

  // Rewrite Markdown links: resolve `/...` paths through `resolveAppLink` when configured, keep
  // valid http(s) URLs, and strip invalid relative/file/custom URLs that trigger Feishu 230001.
  out = out.replace(
    /(?<![\\!])\[((?:[^\]\\\n]|\\.)+)\]\(((?:[^()\n\\]|\\.|(?:\([^()\n]*\)))+)\)/g,
    (_all, rawLabel: string, rawTarget: string) => {
      const label = rawLabel.trim();
      const target =
        rawTarget
          .trim()
          .replace(/^<(.+)>$/, '$1')
          .split(/\s+/)[0] ?? '';
      if (target.startsWith('/') && !target.startsWith('/api/')) {
        const resolved = resolveAppLink?.(target);
        const safe = resolved ? isHttpUrl(resolved) : undefined;
        return safe ? `[${label}](${safe})` : label;
      }
      const http = isHttpUrl(target);
      if (http) return `[${label}](${http})`;
      return label;
    },
  );
  return out;
}

function convertSetextHeadings(lines: string[], tableLines: ReadonlySet<number>): string[] {
  const result: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const next = i + 1 < lines.length ? lines[i + 1]! : undefined;
    if (
      next !== undefined &&
      !tableLines.has(i) &&
      !tableLines.has(i + 1) &&
      line.trim().length > 0 &&
      !CODE_PLACEHOLDER_LINE.test(line) &&
      !ATX_HEADING.test(line) &&
      !BLOCKQUOTE_LINE.test(line) &&
      !LIST_LINE.test(line) &&
      !isHorizontalRule(line)
    ) {
      const nextTrimmed = next.trim();
      if (/^={3,}$/.test(nextTrimmed)) {
        result.push(`# ${line.trim()}`);
        i++;
        continue;
      }
      if (/^-{3,}$/.test(nextTrimmed)) {
        result.push(`## ${line.trim()}`);
        i++;
        continue;
      }
    }
    result.push(line);
  }
  return result;
}

function sanitizeHtmlForFeishu(text: string): string {
  const lines = text.split('\n');
  const tableLines = findTableLineIndices(lines);
  const sanitized = lines.map((line, idx) => {
    if (CODE_PLACEHOLDER_LINE.test(line)) return line;
    let out = line;
    // Preserve `<at user_id="...">...</at>` and `<u>...</u>` (supported natively by Feishu).
    const preserved: string[] = [];
    out = out.replace(/<at\b[^>]*>[\s\S]*?<\/at>|<\/?u\b[^>]*>/gi, (m) => {
      const i = preserved.push(m) - 1;
      return `\x00HT${i}\x00`;
    });

    // Replace `<br>` cleanly: inside table cells, use ` / ` so the row isn't shattered.
    out = out.replace(/<br\s*\/?>/gi, tableLines.has(idx) ? ' / ' : '\n');
    out = out.replace(/<hr\s*\/?>/gi, tableLines.has(idx) ? ' — ' : '\n\n---\n\n');
    out = out.replace(/<(?:b|strong)\b[^>]*>([\s\S]*?)<\/(?:b|strong)>/gi, '**$1**');
    out = out.replace(/<(?:i|em)\b[^>]*>([\s\S]*?)<\/(?:i|em)>/gi, '*$1*');
    out = out.replace(/<(?:s|del|strike)\b[^>]*>([\s\S]*?)<\/(?:s|del|strike)>/gi, '~~$1~~');
    out = out.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, '`$1`');
    out = out.replace(
      /<summary\b[^>]*>([\s\S]*?)<\/summary>/gi,
      tableLines.has(idx) ? '**$1**' : '\n\n**$1**\n\n',
    );
    out = out.replace(
      /<\/?(?:details|div|span|p|section|article|header|footer|small|sub|sup)\b[^>]*>/gi,
      '',
    );
    // Feishu `post` `md` explicitly does not support email autolinks like `<user@example.com>`.
    out = out.replace(/<([A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)>/g, '$1');

    out = out.replace(/\x00HT(\d+)\x00/g, (_m, i: string) => preserved[Number(i)] ?? '');
    return out;
  });
  return sanitized.join('\n');
}

type LineKind =
  'blank' | 'code' | 'heading' | 'hr' | 'table' | 'blockquote' | 'list' | 'list_cont' | 'prose';

function classifyLines(lines: readonly string[]): LineKind[] {
  const tableLines = findTableLineIndices(lines);
  const kinds: LineKind[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) {
      kinds.push('blank');
    } else if (CODE_PLACEHOLDER_LINE.test(line)) {
      kinds.push('code');
    } else if (tableLines.has(i)) {
      kinds.push('table');
    } else if (ATX_HEADING.test(line)) {
      kinds.push('heading');
    } else if (isHorizontalRule(line)) {
      kinds.push('hr');
    } else if (BLOCKQUOTE_LINE.test(line)) {
      kinds.push('blockquote');
    } else if (LIST_LINE.test(line)) {
      kinds.push('list');
    } else if (
      LIST_CONT_LINE.test(line) &&
      i > 0 &&
      (kinds[i - 1] === 'list' || kinds[i - 1] === 'list_cont')
    ) {
      kinds.push('list_cont');
    } else {
      kinds.push('prose');
    }
  }
  return kinds;
}

function shouldKeepSingleNewline(prev: LineKind, curr: LineKind): boolean {
  if (prev === 'table' && curr === 'table') return true;
  if (prev === 'blockquote' && curr === 'blockquote') return true;
  if ((prev === 'list' || prev === 'list_cont') && (curr === 'list' || curr === 'list_cont')) {
    return true;
  }
  return false;
}

export interface NormalizeMarkdownOptions {
  /** Optional message title already displayed as the post/card header (deduplicates a matching leading heading). */
  title?: string;
  /** Resolve Quokka-internal `/...` paths to absolute https:// URLs when remote access is enabled. */
  appLink?: (path: string) => string | undefined;
}

/**
 * Normalize standard Markdown produced by Quokka / LLMs for clean rendering in Feishu `post` (`md`)
 * and Card JSON 2.0 `markdown`:
 * - Protects fenced code blocks and inline code spans from transformations.
 * - Rewrites non-Feishu images and relative/invalid links.
 * - Converts Setext headings and unsupported raw HTML (`<br>`, `<b>`, `<details>`, email autolinks).
 * - Demotes oversized H1–H3 headings to H4/H5 (matching `@larksuiteoapi/node-sdk` style rules) and
 *   strips a redundant leading heading when `title` is already rendered as the header.
 * - Guarantees `\n\n` separation around tables, blockquotes, code blocks, headings, lists, and
 *   multi-line prose so CommonMark 0.31 soft-breaks never merge separate lines.
 */
export function normalizeFeishuMarkdown(
  markdown: string,
  options: NormalizeMarkdownOptions = {},
): string {
  const cleaned = markdown.replace(/\r\n?/g, '\n').replace(/\x00/g, '').trim();
  if (!cleaned) return '';

  const { text: noFences, blocks } = protectFencedCodeBlocks(cleaned);
  const { text: noInline, spans } = protectInlineCode(noFences);

  let body = rewriteLinksAndImages(noInline, options.appLink);
  body = sanitizeHtmlForFeishu(body);

  let lines = body.split('\n');
  lines = convertSetextHeadings(lines, findTableLineIndices(lines));
  body = lines.join('\n');

  // Drop a redundant first heading when the exact same text is already set as the post/card title
  // and additional body lines follow.
  const title = options.title?.trim();
  if (title) {
    const firstNonEmpty = lines.findIndex((l) => l.trim().length > 0);
    const hasMore =
      firstNonEmpty >= 0 && lines.slice(firstNonEmpty + 1).some((l) => l.trim().length > 0);
    if (firstNonEmpty >= 0 && hasMore) {
      const headingMatch = lines[firstNonEmpty]!.match(/^#{1,6}\s+(.+)$/);
      if (headingMatch) {
        const headingText = headingMatch[1]!.replace(/^\*\*(.+)\*\*$/, '$1').trim();
        if (headingText === title) {
          lines.splice(firstNonEmpty, 1);
          body = lines.join('\n');
        }
      }
    }
  }

  // Demote oversized H1–H3 headings so they fit chat typography cleanly (matches Lark SDK rules).
  if (/^#{1,3}\s+/m.test(body)) {
    body = body.replace(/^#{2,6}\s+(.+)$/gm, '##### $1');
    body = body.replace(/^#\s+(.+)$/gm, '#### $1');
  }

  // Enforce Feishu block separation (`\n\n` around tables, blockquotes, code blocks, headings,
  // lists, and adjacent prose lines) while keeping tables, lists, and blockquotes tight inside.
  const spacedLines = body.split('\n');
  const kinds = classifyLines(spacedLines);
  const rebuilt: string[] = [];
  let lastNonBlankKind: LineKind | undefined;

  for (let i = 0; i < spacedLines.length; i++) {
    const line = spacedLines[i]!;
    const kind = kinds[i]!;
    if (kind === 'blank') {
      if (rebuilt.length > 0 && rebuilt[rebuilt.length - 1] !== '') {
        rebuilt.push('');
      }
      lastNonBlankKind = undefined;
      continue;
    }
    if (lastNonBlankKind !== undefined && !shouldKeepSingleNewline(lastNonBlankKind, kind)) {
      rebuilt.push('');
    }
    rebuilt.push(line);
    lastNonBlankKind = kind;
  }

  body = rebuilt.join('\n');
  body = restorePlaceholders(body, blocks, spans);
  return body.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Convert Markdown to clean readable plain text for `msg_type: 'text'` fallback, stripping syntax
 * markers and unescaping backslash-escaped punctuation (such as `brief.ts`'s `\_`, `\#`, `\[`).
 */
export function markdownToPlainText(markdown: string, title?: string): string {
  const cleaned = markdown.replace(/\r\n?/g, '\n').replace(/\x00/g, '').trim();
  const { text: noFences, blocks } = protectFencedCodeBlocks(cleaned);
  const { text: noInline, spans } = protectInlineCode(noFences);

  let out = noInline
    // Links & images: keep readable text + URL without brackets that confuse Feishu's text parser.
    .replace(
      /(?<!\\)!\[((?:[^\]\\\n]|\\.)*)\]\(((?:[^()\n\\]|\\.|(?:\([^()\n]*\)))+)\)/g,
      (_m, alt: string, url: string) => {
        const a = alt.trim();
        const u = url.trim();
        return isHttpUrl(u) ? (a ? `${a} (${u})` : u) : a;
      },
    )
    .replace(
      /(?<![\\!])\[((?:[^\]\\\n]|\\.)+)\]\(((?:[^()\n\\]|\\.|(?:\([^()\n]*\)))+)\)/g,
      (_m, label: string, url: string) => {
        const l = label.trim();
        const u = url.trim();
        if (!isHttpUrl(u)) return l;
        return l === u ? u : `${l} (${u})`;
      },
    )
    // Headings & emphasis markers.
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    // Unescape Markdown backslash escapes (e.g. `brief.ts` `plain()`).
    .replace(/\\([\\`*_[\]()<>#!|~-])/g, '$1');

  // Unwrap inline code spans cleanly (without unescaping backslashes inside code).
  out = out.replace(/\x00IC(\d+)\x00/g, (_m, i: string) => {
    const raw = spans[Number(i)] ?? '';
    return raw.replace(/^`+/, '').replace(/`+$/, '');
  });

  // Unwrap fenced code blocks cleanly, keeping the raw code intact.
  out = out.replace(/\x00CB(\d+)\x00/g, (_m, i: string) => {
    const raw = blocks[Number(i)] ?? '';
    const lines = raw.split('\n');
    if (lines.length >= 2) {
      return lines.slice(1, -1).join('\n');
    }
    return raw;
  });

  out = out.replace(/\n{3,}/g, '\n\n').trim();
  const cleanTitle = title?.trim();
  if (cleanTitle && !out.startsWith(cleanTitle)) {
    return out ? `${cleanTitle}\n\n${out}` : cleanTitle;
  }
  return out;
}

/** Find the currently open fenced code block (if any) at the end of `excerpt`. */
function findOpenCodeFence(excerpt: string): FenceState | undefined {
  let open: FenceState | undefined;
  for (const line of excerpt.split('\n')) {
    if (!open) {
      const started = matchFenceOpen(line);
      if (started) open = started;
    } else if (isFenceClose(line, open)) {
      open = undefined;
    }
  }
  return open;
}

/** Clean up dangling incomplete Markdown syntax (half-cut link, lone table header, odd backtick). */
function trimBrokenMarkdownTail(excerpt: string): string {
  let out = excerpt.trimEnd();
  if (!out) return out;
  const openFence = findOpenCodeFence(out);
  if (openFence) {
    // If the excerpt ends right on the opening fence line itself (no code lines yet), drop it.
    const lastNl = out.lastIndexOf('\n');
    const lastLine = lastNl >= 0 ? out.slice(lastNl + 1) : out;
    if (matchFenceOpen(lastLine)) {
      return (lastNl >= 0 ? out.slice(0, lastNl) : '').trimEnd();
    }
    return out;
  }

  // Drop a dangling incomplete Markdown link `[label](https://...` or unclosed `[label` at tail.
  const lastNl = out.lastIndexOf('\n');
  const lastLine = lastNl >= 0 ? out.slice(lastNl + 1) : out;
  const openBracket = lastLine.lastIndexOf('[');
  if (openBracket >= 0 && lastLine[openBracket - 1] !== '\\') {
    const afterBracket = lastLine.slice(openBracket + 1);
    const closeBracket = afterBracket.indexOf(']');
    const isDangling =
      closeBracket < 0 ||
      (afterBracket[closeBracket + 1] === '(' &&
        !afterBracket.slice(closeBracket + 2).includes(')'));
    if (isDangling) {
      const start =
        openBracket > 0 && lastLine[openBracket - 1] === '!' ? openBracket - 1 : openBracket;
      const cutAt = (lastNl >= 0 ? lastNl + 1 : 0) + start;
      if (cutAt >= Math.floor(out.length * 0.7)) {
        out = out.slice(0, cutAt).trimEnd();
      }
    }
  }

  // Drop a lone unclosed inline backtick on the last line.
  const nlAfter = out.lastIndexOf('\n');
  const tailLine = nlAfter >= 0 ? out.slice(nlAfter + 1) : out;
  const backticks = (tailLine.match(/(?<!\\)`/g) ?? []).length;
  if (backticks % 2 === 1) {
    const lastTick = out.lastIndexOf('`');
    if (lastTick >= Math.floor(out.length * 0.7)) {
      out = out.slice(0, lastTick).trimEnd();
    }
  }

  // Drop trailing broken table fragments: header without delimiter, header+delimiter without
  // rows, or a half-cut piped row that lost its closing `|`.
  const lines = out.split('\n');
  while (lines.length >= 1) {
    const last = lines[lines.length - 1]!;
    const prev = lines.length >= 2 ? lines[lines.length - 2]! : '';
    if (isTableDelimiterLine(last)) {
      lines.pop();
      if (lines.length >= 1 && lines[lines.length - 1]!.includes('|')) {
        lines.pop();
      }
      continue;
    }
    if (last.trimStart().startsWith('|') && !isTableDelimiterLine(last) && !prev.includes('|')) {
      lines.pop();
      continue;
    }
    if (last.trimStart().startsWith('|') && !last.trimEnd().endsWith('|') && prev.includes('|')) {
      lines.pop();
      continue;
    }
    break;
  }
  out = lines.join('\n').trimEnd();
  return out;
}

/**
 * Trim overly long outbound assistant replies or briefs and append a link to the app, keeping
 * UTF-16 surrogate pairs, UTF-8 byte caps, fenced code blocks, and inline Markdown intact.
 */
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
  const plainSuffix = `…\n\n${footer}`;
  const buildFinal = (rawExcerpt: string): string => {
    const cleaned = trimBrokenMarkdownTail(rawExcerpt);
    const openFence = findOpenCodeFence(cleaned);
    if (openFence) {
      const closing = openFence.char.repeat(openFence.len);
      return `${cleaned}\n${closing}\n\n…\n\n${footer}`;
    }
    return `${cleaned}${plainSuffix}`;
  };

  // Reserve room for worst-case closing fence + suffix.
  const reserveChars = plainSuffix.length + 12;
  const reserveBytes = Buffer.byteLength(plainSuffix, 'utf8') + 16;
  const maxBodyBytes = Math.max(256, OUTBOUND_TEXT_MAX_BYTES - reserveBytes);
  const maxBodyChars = Math.max(128, OUTBOUND_TEXT_MAX - reserveChars);

  let excerpt = sliceSafe(text, maxBodyChars);
  while (Buffer.byteLength(excerpt, 'utf8') > maxBodyBytes && excerpt.length > 0) {
    excerpt = sliceSafe(excerpt, Math.floor(excerpt.length * 0.85));
  }

  const minBreak = Math.floor(excerpt.length * 0.7);
  const lastBreak = Math.max(excerpt.lastIndexOf('\n'), excerpt.lastIndexOf(' '));
  if (lastBreak >= minBreak) {
    excerpt = excerpt.slice(0, lastBreak);
  }

  let final = buildFinal(excerpt);
  while (
    (final.length > OUTBOUND_TEXT_MAX ||
      Buffer.byteLength(final, 'utf8') > OUTBOUND_TEXT_MAX_BYTES) &&
    excerpt.length > 0
  ) {
    excerpt = sliceSafe(excerpt, Math.floor(excerpt.length * 0.85));
    final = buildFinal(excerpt);
  }
  return final;
}

/**
 * Split Markdown into segments that each contain at most `CARD_MARKDOWN_MAX_TABLES` GFM tables so
 * Feishu Card JSON 2.0 renders every table cleanly without hitting its 4-table-per-element cap.
 */
function splitMarkdownByTableCap(markdown: string): string[] {
  const { text: noFences, blocks } = protectFencedCodeBlocks(markdown);
  const lines = noFences.split('\n');
  const tableLines = findTableLineIndices(lines);

  const chunks: string[][] = [[]];
  let tableCount = 0;
  let inTable = false;

  for (let i = 0; i < lines.length; i++) {
    const isTable = tableLines.has(i);
    if (isTable && !inTable) {
      if (tableCount >= CARD_MARKDOWN_MAX_TABLES) {
        chunks.push([]);
        tableCount = 0;
      }
      tableCount++;
      inTable = true;
    } else if (!isTable) {
      inTable = false;
    }
    chunks[chunks.length - 1]!.push(lines[i]!);
  }

  return chunks
    .map((group) => restorePlaceholders(group.join('\n'), blocks, []).trim())
    .filter(Boolean);
}

/**
 * Build a Feishu Card JSON 2.0 payload (`msg_type: 'interactive'`) for rich Markdown content
 * (especially messages containing GFM tables, which render reliably on Card 2.0 across clients).
 */
export function buildMarkdownCard(markdown: string, title?: string): object {
  const cleanTitle = title?.trim();
  const plainSummarySource =
    cleanTitle || markdownToPlainText(markdown).replace(/\s+/g, ' ').trim();
  const summary =
    plainSummarySource.length > CARD_SUMMARY_MAX
      ? `${sliceSafe(plainSummarySource, CARD_SUMMARY_MAX - 1).trimEnd()}…`
      : plainSummarySource;
  const sections = splitMarkdownByTableCap(markdown);
  const elements = (sections.length > 0 ? sections : [markdown]).map((content) => ({
    tag: 'markdown',
    content,
  }));

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'fill',
      ...(summary ? { summary: { content: summary } } : {}),
    },
    ...(cleanTitle
      ? {
          header: {
            template: 'default',
            title: { tag: 'plain_text', content: sliceSafe(cleanTitle, 120) },
          },
        }
      : {}),
    body: {
      direction: 'vertical',
      padding: '12px 12px 12px 12px',
      vertical_spacing: '8px',
      elements,
    },
  };
}
