// Safe Markdown image URL resolution and embedded image target extraction, shared by Web,
// Mobile, and Daemon. Allows only HTTPS external URLs, first-party Quokka attachment/task image
// routes, and validated workspace-relative raster image paths (never http:, data:, file:, SVG,
// or path traversal).
import { attachmentUrl, taskImageUrl } from './needs-you.ts';

export const RASTER_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

const FIRST_PARTY_ATTACHMENT_RE = /^(?:\/api)?\/assistant\/attachments\/([\w-]{1,64})(?:[?#].*)?$/;
const FIRST_PARTY_TASK_IMAGE_RE = /^(?:\/api)?\/tasks\/([\w-]{1,64})\/image\?(.+)$/;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+.-]*:/;

export interface ResolvedMarkdownImage {
  /** Resolved fetchable URL for Web `<img src>` or Mobile `<Image source={{ uri }} />`. */
  url: string;
  /** True for external `https://` URLs (never attach Quokka auth headers!). */
  external: boolean;
  /** Normalized workspace-relative path when resolved to a task image. */
  workspacePath?: string;
  /** Attachment id when resolved to a first-party conversation attachment. */
  attachmentId?: string;
}

export interface ResolveMarkdownImageOptions {
  /** Current task id; enables resolving safe workspace-relative raster image paths. */
  taskId?: string;
  /** API base URL (defaults to `'/api'` on web; mobile passes `client.base`). */
  base?: string;
}

/**
 * Normalize and validate a workspace-relative raster image path.
 * Rejects absolute paths, drive letters, `..` traversal, `.git`/`.quokka`, and non-raster extensions.
 */
export function normalizeWorkspaceImagePath(raw: string): string | undefined {
  let cleaned = raw.trim();
  if (!cleaned || cleaned.includes('\0')) return undefined;
  // Strip optional query/hash fragments from Markdown image targets.
  const qIdx = cleaned.search(/[?#]/);
  if (qIdx >= 0) cleaned = cleaned.slice(0, qIdx);
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch {
    // Keep raw if not valid percent-encoding.
  }
  cleaned = cleaned.replaceAll('\\', '/').trim();
  if (!cleaned || cleaned.startsWith('/') || /^[a-zA-Z]:/.test(cleaned)) return undefined;
  while (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
  const segments = cleaned.split('/').filter((seg) => seg.length > 0 && seg !== '.');
  if (segments.length === 0) return undefined;
  for (const seg of segments) {
    if (seg === '..' || /[\x00-\x1f\x7f]/.test(seg)) return undefined;
  }
  const firstSeg = segments[0]!.toLowerCase().replace(/(?:::\$data|[. ])+$/g, '');
  if (firstSeg === '.git' || firstSeg === '.quokka') return undefined;
  const last = segments[segments.length - 1]!;
  const dot = last.lastIndexOf('.');
  if (dot <= 0) return undefined;
  const ext = last.slice(dot).toLowerCase();
  if (!RASTER_IMAGE_EXTS.has(ext)) return undefined;
  return segments.join('/');
}

/**
 * Resolve a Markdown `![alt](src)` target to a safe displayable URL, or `undefined` if disallowed.
 */
export function resolveMarkdownImageUrl(
  src: string | undefined,
  options: ResolveMarkdownImageOptions = {},
): ResolvedMarkdownImage | undefined {
  if (!src) return undefined;
  const trimmed = src.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return undefined;

  const base = options.base ?? '/api';

  // Reject protocol-relative URLs (`//example.com/...`) outright.
  if (trimmed.startsWith('//')) return undefined;

  // First-party Quokka API paths (relative to origin or `/api`).
  const attMatch = FIRST_PARTY_ATTACHMENT_RE.exec(trimmed);
  if (attMatch?.[1]) {
    const attachmentId = attMatch[1];
    return {
      url: attachmentUrl(attachmentId, base),
      external: false,
      attachmentId,
    };
  }

  const taskImgMatch = FIRST_PARTY_TASK_IMAGE_RE.exec(trimmed);
  if (taskImgMatch?.[1] && taskImgMatch[2]) {
    const taskId = taskImgMatch[1];
    const params = new URLSearchParams(taskImgMatch[2]);
    const norm = normalizeWorkspaceImagePath(params.get('path') ?? '');
    if (!norm) return undefined;
    return {
      url: taskImageUrl(taskId, norm, base),
      external: false,
      workspacePath: norm,
    };
  }

  // External URLs: strictly HTTPS only (blocks http:, javascript:, data:, file:, blob:, etc.).
  if (SCHEME_RE.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:' || !parsed.hostname) return undefined;
      return { url: parsed.href, external: true };
    } catch {
      return undefined;
    }
  }

  // Workspace-relative raster image paths (only when rendering inside a task context).
  if (options.taskId) {
    const norm = normalizeWorkspaceImagePath(trimmed);
    if (!norm) return undefined;
    return {
      url: taskImageUrl(options.taskId, norm, base),
      external: false,
      workspacePath: norm,
    };
  }

  return undefined;
}

/**
 * Parse Markdown image destinations outside fenced/inline code blocks and collect normalized
 * workspace image paths and first-party attachment ids so sibling galleries can avoid duplicates.
 */
export function extractMarkdownImageTargets(markdown: string): {
  workspacePaths: Set<string>;
  attachmentIds: Set<string>;
} {
  const workspacePaths = new Set<string>();
  const attachmentIds = new Set<string>();
  if (!markdown || !markdown.includes('![')) return { workspacePaths, attachmentIds };

  // Strip fenced code blocks and inline code spans before scanning image syntax.
  const stripped = markdown
    .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm, '')
    .replace(/`+[^`\n]*`+/g, '');

  let i = 0;
  while (i < stripped.length) {
    const bang = stripped.indexOf('![', i);
    if (bang < 0) break;
    // Find closing `]` (respecting escaped brackets).
    let closeBracket = bang + 2;
    let depth = 0;
    while (closeBracket < stripped.length) {
      const ch = stripped[closeBracket];
      if (ch === '\\') {
        closeBracket += 2;
        continue;
      }
      if (ch === '[') depth++;
      else if (ch === ']') {
        if (depth === 0) break;
        depth--;
      }
      closeBracket++;
    }
    if (closeBracket >= stripped.length || stripped[closeBracket + 1] !== '(') {
      i = bang + 2;
      continue;
    }
    // Parse destination inside `(...)`, handling `<...>` angle-bracket destinations and optional titles.
    let pos = closeBracket + 2;
    while (pos < stripped.length && (stripped[pos] === ' ' || stripped[pos] === '\t')) pos++;
    let dest = '';
    if (stripped[pos] === '<') {
      const endAngle = stripped.indexOf('>', pos + 1);
      if (endAngle > pos) {
        dest = stripped.slice(pos + 1, endAngle);
        pos = endAngle + 1;
      }
    } else {
      let parenDepth = 0;
      const start = pos;
      while (pos < stripped.length) {
        const ch = stripped[pos]!;
        if (ch === '\\' && pos + 1 < stripped.length) {
          pos += 2;
          continue;
        }
        if (ch === '(') parenDepth++;
        else if (ch === ')') {
          if (parenDepth === 0) break;
          parenDepth--;
        } else if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
          break;
        }
        pos++;
      }
      dest = stripped.slice(start, pos);
    }
    const closeParen = stripped.indexOf(')', pos);
    i = closeParen >= 0 ? closeParen + 1 : pos + 1;

    const trimmedDest = dest.trim();
    if (!trimmedDest) continue;

    const attMatch = FIRST_PARTY_ATTACHMENT_RE.exec(trimmedDest);
    if (attMatch?.[1]) {
      attachmentIds.add(attMatch[1]);
      continue;
    }
    const taskMatch = FIRST_PARTY_TASK_IMAGE_RE.exec(trimmedDest);
    if (taskMatch?.[2]) {
      const params = new URLSearchParams(taskMatch[2]);
      const norm = normalizeWorkspaceImagePath(params.get('path') ?? '');
      if (norm) workspacePaths.add(norm);
      continue;
    }
    if (!SCHEME_RE.test(trimmedDest) && !trimmedDest.startsWith('//')) {
      const norm = normalizeWorkspaceImagePath(trimmedDest);
      if (norm) workspacePaths.add(norm);
    }
  }

  return { workspacePaths, attachmentIds };
}
