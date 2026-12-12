// Runtime validation, sanitization and structured extraction for `TaskResultSummary` (#176).
// Shared by daemon (when settling worker turns and reading historical ledger rows) and clients
// (when rendering Today's Results and Chat task cards) so legacy tasks without `resultSummary`
// degrade gracefully without empty shells or naive body truncation.
import type { TaskResultSummary } from './index.ts';

/** Minimum character length for a conclusion to be considered informative (shorter -> omitted). */
export const TASK_CONCLUSION_MIN_CHARS = 4;

/** Maximum character length for a stored or rendered one-sentence conclusion. */
export const TASK_CONCLUSION_MAX_CHARS = 160;

/** Maximum number of output/changed file paths kept in `TaskResultSummary.outputs`. */
export const TASK_SUMMARY_MAX_OUTPUTS = 5;

/** How many earlier rounds keep their answer in `TaskResultSummary.earlier`. */
export const TASK_SUMMARY_MAX_EARLIER = 2;

/** Maximum character length of a single path in `TaskResultSummary.outputs`. */
export const TASK_SUMMARY_MAX_OUTPUT_PATH = 120;

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g;
const WHITESPACE_RE = /\s+/g;
const META_LINE_RE =
  /^(?:分支名?|提交|工作区|仓库|路径|branch|commit|workspace|repo(?:sitory)?|path)\s*[:：]/i;
const MARKDOWN_HEADING_RE = /^#{1,6}[ \t]+(\S.*)$/;
const MARKDOWN_RULE_RE = /^(?:[-*_]\s*){3,}$/;
const CONCLUSION_HEADING_RE =
  /^(?:结论|总结|摘要|结果|结果摘要|一句话结论|一句话总结|summary|conclusion|result|tl;?dr)$/i;
const CONCLUSION_INLINE_RE =
  /^(?:\*{1,2}|_{1,2})?(?:结论|总结|摘要|结果摘要|一句话结论|一句话总结|summary|conclusion|tl;?dr)(?:\*{1,2}|_{1,2})?[ \t]*[:：][ \t]*(\S.*)$/i;

const BOILERPLATE_CONCLUSIONS = new Set([
  'ok',
  'done',
  'completed',
  'finished',
  'success',
  '好的',
  '完成',
  '已完成',
  '任务已完成',
  '任务完成',
  '任务已停止',
  '任务被停止了',
]);

function stripMarkdownLinkPass(text: string, image: boolean): string {
  const token = image ? '![' : '[';
  let out = '';
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf(token, i);
    if (start < 0) {
      out += text.slice(i);
      break;
    }
    const labelStart = start + token.length;
    const closeBracket = text.indexOf(']', labelStart);
    if (closeBracket < 0) {
      out += text.slice(i);
      break;
    }
    if (text.charCodeAt(closeBracket + 1) !== 40 /* '(' */) {
      out += text.slice(i, closeBracket + 1);
      i = closeBracket + 1;
      continue;
    }
    const closeParen = text.indexOf(')', closeBracket + 2);
    if (closeParen < 0) {
      out += text.slice(i);
      break;
    }
    if (!image && closeBracket === labelStart) {
      out += text.slice(i, closeBracket + 1);
      i = closeBracket + 1;
      continue;
    }
    out += text.slice(i, start);
    out += text.slice(labelStart, closeBracket);
    i = closeParen + 1;
  }
  return out;
}

function stripTrailingHeadingHashes(text: string): string {
  let end = text.length;
  while (end > 0) {
    const ch = text.charCodeAt(end - 1);
    if (ch === 35 /* '#' */ || ch === 32 || ch === 9) end--;
    else break;
  }
  return text.slice(0, end);
}

function stripInlineMarkdown(text: string): string {
  return stripMarkdownLinkPass(stripMarkdownLinkPass(text, true), false)
    .replace(/^#{1,6}\s+/, '')
    .replace(/^(?:>\s*)+/, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
    .replace(/^\[[ xX]\]\s+/, '')
    .replace(/[*_`~]/g, '')
    .replace(CONTROL_CHARS_RE, '')
    .replace(WHITESPACE_RE, ' ')
    .trim();
}

function clampText(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  const sliced = chars.slice(0, maxChars).join('').trimEnd();
  // Prefer ending cleanly on a sentence boundary within the last ~40 chars if available.
  const punctIdx = Math.max(
    sliced.lastIndexOf('。'),
    sliced.lastIndexOf('；'),
    sliced.lastIndexOf('. '),
  );
  if (punctIdx >= Math.floor(maxChars * 0.55)) {
    return sliced.slice(0, punctIdx + 1).trim();
  }
  return `${sliced.replace(/[,，、;；:：]+$/, '').trimEnd()}…`;
}

/** Drops the marks that end a sentence. A loop, because `[…]+$` is slow on long runs of them. */
function withoutClosingMarks(text: string): string {
  let end = text.length;
  while (end > 0 && '。！!.'.includes(text[end - 1]!)) end -= 1;
  return text.slice(0, end);
}

/**
 * Validate and sanitize a one-sentence task conclusion.
 * Returns `undefined` when empty, non-string, boilerplate, or shorter than `TASK_CONCLUSION_MIN_CHARS`.
 */
export function sanitizeTaskConclusion(
  raw: unknown,
  options?: { noSummarySentinel?: string },
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = stripInlineMarkdown(raw);
  if (!cleaned) return undefined;
  if (options?.noSummarySentinel && cleaned === options.noSummarySentinel.trim()) {
    return undefined;
  }
  const normalized = withoutClosingMarks(cleaned).trim().toLowerCase();
  if (!normalized || BOILERPLATE_CONCLUSIONS.has(normalized)) {
    return undefined;
  }
  if (Array.from(normalized).length < TASK_CONCLUSION_MIN_CHARS) {
    return undefined;
  }
  return clampText(cleaned, TASK_CONCLUSION_MAX_CHARS);
}

function sanitizeNonNegativeInt(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 0) {
    return undefined;
  }
  return raw;
}

function sanitizeOutputPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .replaceAll('\\', '/')
    .replace(CONTROL_CHARS_RE, '')
    .replace(WHITESPACE_RE, ' ')
    .trim()
    .replace(/^(\.\/)+/, '');
  if (!cleaned) return undefined;
  const chars = Array.from(cleaned);
  return chars.length <= TASK_SUMMARY_MAX_OUTPUT_PATH
    ? cleaned
    : chars.slice(0, TASK_SUMMARY_MAX_OUTPUT_PATH).join('').trim();
}

/**
 * Runtime type-guard and sanitizer for `TaskResultSummary`.
 * Safely rejects malformed fields from untrusted worker data or legacy payloads, returning
 * `undefined` if no meaningful structured field survives validation.
 */
export function validateTaskResultSummary(
  raw: unknown,
  options?: { noSummarySentinel?: string },
): TaskResultSummary | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;

  const conclusion = sanitizeTaskConclusion(rec['conclusion'], options);
  const outputFilesCount = sanitizeNonNegativeInt(rec['outputFilesCount']);
  const changedFilesCount = sanitizeNonNegativeInt(rec['changedFilesCount']);

  let outputs: string[] | undefined;
  if (Array.isArray(rec['outputs'])) {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const item of rec['outputs']) {
      if (list.length >= TASK_SUMMARY_MAX_OUTPUTS) break;
      const clean = sanitizeOutputPath(item);
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      list.push(clean);
    }
    if (list.length > 0) outputs = list;
  }

  const earlier = Array.isArray(rec['earlier'])
    ? rec['earlier']
        .flatMap((item) => {
          const entry = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
          const round = sanitizeNonNegativeInt(entry['round']);
          const text = sanitizeTaskConclusion(entry['conclusion'], options);
          return round && text ? [{ round, conclusion: text }] : [];
        })
        .slice(-TASK_SUMMARY_MAX_EARLIER)
    : [];

  if (
    conclusion === undefined &&
    outputFilesCount === undefined &&
    changedFilesCount === undefined &&
    outputs === undefined &&
    earlier.length === 0
  ) {
    return undefined;
  }

  return {
    ...(conclusion !== undefined ? { conclusion } : {}),
    ...(outputFilesCount !== undefined ? { outputFilesCount } : {}),
    ...(changedFilesCount !== undefined ? { changedFilesCount } : {}),
    ...(outputs !== undefined ? { outputs } : {}),
    ...(earlier.length > 0 ? { earlier } : {}),
  };
}

/**
 * The answers of the latest rounds before `currentRound`, one sentence each. A reply without a
 * stated conclusion is represented by its first line of prose, so the round is never just missing.
 */
export function earlierRoundResults(
  rounds: readonly { num: number; reply?: string; stopped?: boolean }[],
  currentRound: number,
  noSummarySentinel?: string,
): { round: number; conclusion: string }[] {
  const options = noSummarySentinel ? { noSummarySentinel } : undefined;
  return rounds
    .filter((round) => round.num < currentRound && round.reply && !round.stopped)
    .flatMap((round) => {
      const prose = round
        .reply!.split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line && !/^(?:#|\||```|~~~)/.test(line) && !MARKDOWN_RULE_RE.test(line));
      const conclusion =
        extractStructuredConclusion({ replyText: round.reply, noSummarySentinel }) ??
        sanitizeTaskConclusion(prose, options);
      return conclusion ? [{ round: round.num, conclusion }] : [];
    })
    .slice(-TASK_SUMMARY_MAX_EARLIER);
}

function extractMarkedConclusionFromReply(
  replyText: string,
  noSummarySentinel?: string,
): string | undefined {
  const lines = replyText.split(/\r?\n/);
  let inFence = false;
  let inConclusionSection = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence || MARKDOWN_RULE_RE.test(trimmed)) continue;

    const headingMatch = MARKDOWN_HEADING_RE.exec(trimmed);
    if (headingMatch?.[1]) {
      const headingText = stripInlineMarkdown(stripTrailingHeadingHashes(headingMatch[1]))
        .replace(/[:：]+$/, '')
        .trim();
      inConclusionSection = CONCLUSION_HEADING_RE.test(headingText);
      continue;
    }

    const inlineMatch = CONCLUSION_INLINE_RE.exec(trimmed);
    if (inlineMatch?.[1]) {
      const candidate = sanitizeTaskConclusion(inlineMatch[1], {
        ...(noSummarySentinel ? { noSummarySentinel } : {}),
      });
      if (candidate) return candidate;
    }

    if (inConclusionSection) {
      if (trimmed.startsWith('|')) continue;
      const cleaned = stripInlineMarkdown(trimmed);
      if (!cleaned || META_LINE_RE.test(cleaned)) continue;
      const candidate = sanitizeTaskConclusion(cleaned, {
        ...(noSummarySentinel ? { noSummarySentinel } : {}),
      });
      if (candidate) return candidate;
    }
  }
  return undefined;
}

/**
 * Extract a structured one-sentence conclusion from task signals without blindly truncating long
 * multi-section body prose:
 * 1. Explicit `.quokka/research.json` `conclusion`
 * 2. Explicit conclusion section/label (`## 结论`, `结论：`, `Summary:`, `TL;DR:`) in worker reply
 * 3. First structured finding from `research.findings`
 * 4. The reply itself ONLY when it is already a concise short statement (<= 2 lines, <= 160 chars,
 *    no headings, code fences, or markdown tables)
 * Otherwise returns `undefined` so compact cards fall back cleanly to status + outputs + duration.
 */
export function extractStructuredConclusion(input: {
  researchConclusion?: string | undefined;
  findings?: readonly string[] | undefined;
  replyText?: string | undefined;
  noSummarySentinel?: string | undefined;
}): string | undefined {
  const opts = input.noSummarySentinel ? { noSummarySentinel: input.noSummarySentinel } : undefined;

  const fromResearchConclusion = sanitizeTaskConclusion(input.researchConclusion, opts);
  if (fromResearchConclusion) return fromResearchConclusion;

  if (input.replyText) {
    const marked = extractMarkedConclusionFromReply(input.replyText, input.noSummarySentinel);
    if (marked) return marked;
  }

  for (const finding of input.findings ?? []) {
    const clean = sanitizeTaskConclusion(finding, opts);
    if (clean) return clean;
  }

  if (input.replyText) {
    const trimmed = input.replyText.trim();
    const lines = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const hasRichStructure =
      trimmed.includes('```') ||
      trimmed.includes('~~~') ||
      lines.some((line) => MARKDOWN_HEADING_RE.test(line) || line.startsWith('|'));
    if (!hasRichStructure && lines.length > 0 && lines.length <= 2) {
      const joined = lines
        .filter((line) => !META_LINE_RE.test(stripInlineMarkdown(line)))
        .join(' ');
      const cleaned = stripInlineMarkdown(joined);
      if (Array.from(cleaned).length <= TASK_CONCLUSION_MAX_CHARS) {
        return sanitizeTaskConclusion(cleaned, opts);
      }
    }
  }

  return undefined;
}
