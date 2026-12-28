// Research progress (real plan steps), findings, caveat, and read sources for tasks (#111).
//
// Sources of truth & precedence:
// 1. Progress (plan): native runtime plan events (Codex `turn/plan/updated`, ACP `plan`) take
//    precedence over `.quokka/research.json` `plan`. When neither exists, `plan` is omitted
//    (the daemon never fabricates planned steps).
// 2. Findings + caveat: `.quokka/research.json` `findings` and `caveat`.
// 3. Sources: daemon-observed cross-boundary reads (web_fetch / browsed http(s) URLs and
//    read-only `@mount/<alias>/...` files) come first, deduplicated by normalized `ref` (URL
//    domain + path without query/fragment) while preserving the validated http(s) `url` for
//    clickable verification. Ordinary workspace/repo `read_file` calls are intentionally skipped
//    as execution noise. `.quokka/research.json` `sources` enrich matching refs with `note`,
//    `status` and `kind`; file-only sources appear after observed ones (and never override a
//    daemon-observed URL).
//
// `.quokka/research.json` is untrusted worker output: control characters are stripped, oversized
// arrays/strings are truncated, unknown fields are ignored, and invalid JSON / wrong version /
// >64 KB files are silently ignored with a debug log so tasks are never disrupted.
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { debuglog } from 'node:util';
import {
  sanitizeTaskConclusion,
  type TaskResearch,
  type TaskResearchPlanStatus,
  type TaskResearchPlanStep,
  type TaskResearchSource,
  type TaskResearchSourceKind,
  type TaskResearchSourceStatus,
} from '@quokka/protocol';
import { inside, localPath } from './permissions.ts';

export const RESEARCH_FILE_REL = '.quokka/research.json';
export const RESEARCH_FILE_MAX_BYTES = 64 * 1024;
export const RESEARCH_MAX_PLAN = 12;
export const RESEARCH_MAX_FINDINGS = 8;
export const RESEARCH_MAX_SOURCES = 30;
export const RESEARCH_MAX_TEXT = 200;
export const RESEARCH_MAX_CAVEAT = 120;
export const RESEARCH_FILE_THROTTLE_MS = 2000;

const debug = debuglog('quokka:research');

const VALID_PLAN_STATUS = new Set<string>(['done', 'current', 'planned']);
const VALID_SOURCE_KIND = new Set<string>(['doc', 'readme', 'web', 'file']);
const VALID_SOURCE_STATUS = new Set<string>(['done', 'partial']);

const COMMON_FILE_EXTENSIONS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'mts',
  'cts',
  'md',
  'mdx',
  'txt',
  'rst',
  'json',
  'jsonl',
  'yaml',
  'yml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'env',
  'lock',
  'css',
  'scss',
  'less',
  'html',
  'htm',
  'xml',
  'svg',
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'ico',
  'pdf',
  'csv',
  'tsv',
  'sql',
  'tsp',
  'py',
  'rs',
  'go',
  'java',
  'kt',
  'rb',
  'php',
  'c',
  'h',
  'cpp',
  'hpp',
  'cs',
  'swift',
  'sh',
  'bash',
  'zsh',
  'ps1',
  'bat',
  'cmd',
  'log',
]);

const COMMON_WEB_TLDS = new Set([
  'com',
  'org',
  'net',
  'io',
  'dev',
  'ai',
  'app',
  'gov',
  'edu',
  'info',
  'biz',
  'xyz',
  'site',
  'tech',
  'cloud',
  'wiki',
  'cn',
  'uk',
  'jp',
  'de',
  'fr',
  'au',
  'ca',
  'eu',
  'me',
  'tv',
  'gg',
  'so',
  'to',
  'co',
]);

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g;
const WHITESPACE_CONTROL_RE = /[\t\r\n]+/g;

function truncateChars(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return chars.slice(0, max).join('').trim();
}

/** Strip control characters, collapse line breaks, and truncate to `maxLen` characters. */
export function sanitizeResearchText(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(WHITESPACE_CONTROL_RE, ' ').replace(CONTROL_CHARS_RE, '').trim();
  if (!cleaned) return undefined;
  const truncated = truncateChars(cleaned, maxLen);
  return truncated || undefined;
}

function looksLikeWebRef(cleaned: string): boolean {
  if (/^https?:\/\//i.test(cleaned)) return true;
  if (
    cleaned.startsWith('/') ||
    cleaned.startsWith('./') ||
    cleaned.startsWith('../') ||
    cleaned.startsWith('~/') ||
    cleaned.startsWith('\\') ||
    /^[A-Za-z]:[\\/]/.test(cleaned) ||
    cleaned.includes('\\')
  ) {
    return false;
  }
  const withoutQuery = cleaned.split(/[?#]/, 1)[0] ?? '';
  const firstSegment = withoutQuery.split('/', 1)[0] ?? '';
  if (!firstSegment || !firstSegment.includes('.') || firstSegment.includes('..')) return false;
  if (!/^[a-z0-9.-]+(:\d+)?$/i.test(firstSegment)) return false;
  if (firstSegment.startsWith('.') || firstSegment.endsWith('.')) return false;
  const hostOnly = firstSegment.replace(/:\d+$/, '').toLowerCase();
  const labels = hostOnly.split('.');
  const lastLabel = labels.at(-1) ?? '';
  if (!lastLabel || !/^[a-z]{2,}$/.test(lastLabel)) return false;
  if (labels.length >= 3) {
    return !COMMON_FILE_EXTENSIONS.has(lastLabel);
  }
  return COMMON_WEB_TLDS.has(lastLabel);
}

/**
 * Normalize a source reference into plain display text:
 * - URLs keep `host` (lowercase) + `pathname` (without trailing `/`), dropping query and fragment.
 * - Local paths use `/` separators and strip leading `./`.
 * Always stripped of control characters and truncated to `RESEARCH_MAX_TEXT`.
 */
export function normalizeSourceRef(raw: string): { ref: string; isWeb: boolean } | undefined {
  const cleaned = sanitizeResearchText(raw, 2048);
  if (!cleaned) return undefined;

  if (/^https?:\/\//i.test(cleaned)) {
    try {
      const url = new URL(cleaned);
      const host = url.host.toLowerCase();
      if (!host) return undefined;
      const pathname = url.pathname.replace(/\/+$/, '');
      const ref = truncateChars(`${host}${pathname}`, RESEARCH_MAX_TEXT);
      return ref ? { ref, isWeb: true } : undefined;
    } catch {
      const stripped = cleaned
        .replace(/^https?:\/\//i, '')
        .split(/[?#]/, 1)[0]!
        .replace(/\/+$/, '');
      const ref = truncateChars(stripped, RESEARCH_MAX_TEXT);
      return ref ? { ref, isWeb: true } : undefined;
    }
  }

  if (looksLikeWebRef(cleaned)) {
    try {
      const url = new URL(`https://${cleaned}`);
      const host = url.host.toLowerCase();
      const pathname = url.pathname.replace(/\/+$/, '');
      const ref = truncateChars(`${host}${pathname}`, RESEARCH_MAX_TEXT);
      return ref ? { ref, isWeb: true } : undefined;
    } catch {
      const stripped = cleaned.split(/[?#]/, 1)[0]!.replace(/\/+$/, '');
      const ref = truncateChars(stripped, RESEARCH_MAX_TEXT);
      return ref ? { ref, isWeb: true } : undefined;
    }
  }

  let local = cleaned;
  if (local.startsWith('file://')) {
    try {
      local = decodeURIComponent(local.slice('file://'.length));
    } catch {
      local = local.slice('file://'.length);
    }
    if (/^\/[A-Za-z]:[\\/]/.test(local)) local = local.slice(1);
  }
  local = local.replaceAll('\\', '/').replace(/^(\.\/)+/, '');
  if (local.length > 1) local = local.replace(/\/+$/, '');
  if (!local || local === '.') return undefined;
  const ref = truncateChars(local, RESEARCH_MAX_TEXT);
  return ref ? { ref, isWeb: false } : undefined;
}

/** Infer `kind` when not provided: README -> `readme`, local path -> `file`, otherwise -> `web`. */
export function inferSourceKind(ref: string, observedAsFile: boolean): TaskResearchSourceKind {
  const lastSegment = ref.split('/').pop() ?? '';
  if (/^readme(\.[^/]+)?$/i.test(lastSegment)) return 'readme';
  if (observedAsFile || !looksLikeWebRef(ref)) return 'file';
  return 'web';
}

export function isInternalQuokkaPath(ref: string): boolean {
  const normalized = ref.replaceAll('\\', '/').toLowerCase();
  return (
    normalized === '.quokka' ||
    normalized.startsWith('.quokka/') ||
    normalized.includes('/.quokka/')
  );
}

/** A source observed directly by the daemon from a worker's tool events. */
export interface ObservedSource {
  ref: string;
  isLocal: boolean;
  /** Validated http(s) URL for external web sources observed directly by the daemon. */
  url?: string;
}

/** Validate and normalize an external `http://` or `https://` URL (rejects credentials & non-http schemes). */
export function sanitizeSourceUrl(raw: unknown): string | undefined {
  const cleaned = sanitizeResearchText(raw, 2048);
  if (!cleaned || !/^https?:\/\//i.test(cleaned)) return undefined;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (!parsed.host || parsed.username || parsed.password) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

/** Normalize an observed `http://` or `https://` URL from a tool event. */
export function observeUrl(raw: unknown): ObservedSource | undefined {
  const url = sanitizeSourceUrl(raw);
  if (!url) return undefined;
  const norm = normalizeSourceRef(url);
  if (!norm) return undefined;
  return { ref: norm.ref, isLocal: false, url };
}

/** Normalize an observed read-only mount file path (`@mount/<alias>/...`) without exposing host paths. */
export function observeMountFilePath(rawPath: unknown): ObservedSource | undefined {
  if (typeof rawPath !== 'string') return undefined;
  const cleaned = sanitizeResearchText(rawPath, 2048);
  if (!cleaned) return undefined;
  const normalized = cleaned.replaceAll('\\', '/');
  if (!normalized.startsWith('@mount/')) return undefined;
  const parts = normalized.split('/');
  if (parts.length < 3 || !parts[1] || parts.some((seg) => seg === '..' || seg === '.')) {
    return undefined;
  }
  const trimmed = normalized.replace(/\/+$/, '');
  const ref = truncateChars(trimmed, RESEARCH_MAX_TEXT);
  return ref ? { ref, isLocal: true } : undefined;
}

function canonical(file: string): string {
  try {
    return realpathSync.native(file);
  } catch {
    const parent = dirname(file);
    return parent === file ? file : join(canonical(parent), basename(file));
  }
}

/** Normalize an observed local file read path relative to `workspace`, skipping `.quokka/` internals. */
export function observeFilePath(workspace: string, rawPath: unknown): ObservedSource | undefined {
  if (typeof rawPath !== 'string') return undefined;
  const trimmed = rawPath.trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed)) return undefined;
  const abs = localPath(
    trimmed.startsWith('file://') || /^[/\\]|^[A-Za-z]:/.test(trimmed)
      ? trimmed
      : resolve(workspace, trimmed),
  );
  const rootReal = canonical(resolve(workspace));
  const absReal = canonical(abs);
  const shown = inside(rootReal, absReal)
    ? relative(rootReal, absReal).replaceAll('\\', '/')
    : absReal.replaceAll('\\', '/');
  if (!shown || shown === '.' || isInternalQuokkaPath(shown)) return undefined;
  const norm = normalizeSourceRef(shown);
  if (!norm) return undefined;
  return { ref: norm.ref, isLocal: true };
}

const FETCH_TOOL_RE =
  /(?:^|[._/-])(web_?fetch|fetch(?:_?url|_?page|_?web)?|read_?url(?:_?content)?|open_?url|open_?page|find_?in_?page|browse(?:_?url|_?page)?|read_?web|read_?page|get_?url|get_?page|scrape)(?:$|[._/-])/i;

const READ_FILE_TOOL_RE =
  /(?:^|[._/-])(read|read_?file|view_?file(?:_?outline)?|view_?code_?item|open_?file|file_?read|image_?view|cat)(?:$|[._/-])/i;

const URL_ARG_KEYS = [
  'url',
  'Url',
  'URL',
  'uri',
  'URI',
  'href',
  'target_url',
  'targetUrl',
  'link',
  'page_url',
  'pageUrl',
] as const;

const PATH_ARG_KEYS = [
  'path',
  'Path',
  'file',
  'File',
  'file_path',
  'filePath',
  'AbsolutePath',
  'TargetFile',
  'filename',
  'fileName',
] as const;

/** Extract observed read sources (URLs and file paths) from a worker tool invocation. */
export function extractObservedSourcesFromTool(
  toolName: string,
  input: Record<string, unknown>,
  workspace: string,
  hints: {
    kind?: 'read' | 'fetch' | 'other';
    locations?: readonly string[];
    title?: string;
  } = {},
): ObservedSource[] {
  const out: ObservedSource[] = [];
  const seen = new Set<string>();
  const add = (item: ObservedSource | undefined) => {
    if (!item || seen.has(item.ref)) return;
    seen.add(item.ref);
    out.push(item);
  };

  const isFetch = hints.kind === 'fetch' || FETCH_TOOL_RE.test(toolName);
  const isRead = hints.kind === 'read' || READ_FILE_TOOL_RE.test(toolName);

  if (isFetch) {
    for (const key of URL_ARG_KEYS) {
      add(observeUrl(input[key]));
    }
    if (Array.isArray(input['urls'])) {
      for (const u of input['urls']) add(observeUrl(u));
    }
    for (const loc of hints.locations ?? []) {
      add(observeUrl(loc));
    }
    if (out.length === 0 && hints.title) {
      const matches = hints.title.match(/https?:\/\/[^\s"'<>)\]]+/gi);
      if (matches) {
        for (const m of matches) {
          add(observeUrl(m.replace(/[.,;:!?]+$/, '')));
        }
      }
    }
  }

  if (isRead) {
    for (const loc of hints.locations ?? []) {
      if (/^https?:\/\//i.test(loc.trim())) add(observeUrl(loc));
      else add(observeMountFilePath(loc));
    }
    for (const key of PATH_ARG_KEYS) {
      add(observeMountFilePath(input[key]));
    }
    for (const arrKey of ['paths', 'files'] as const) {
      if (Array.isArray(input[arrKey])) {
        for (const p of input[arrKey]) add(observeMountFilePath(p));
      }
    }
  }

  return out;
}

/** Normalize a native plan list from Codex (`turn/plan/updated`) or ACP (`plan` sessionUpdate). */
export interface RawPlanEntry {
  text: unknown;
  detail?: unknown;
  status: unknown;
}

function mapPlanStatus(raw: unknown): TaskResearchPlanStatus | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim();
  if (s === 'done' || s === 'completed') return 'done';
  if (s === 'current' || s === 'in_progress' || s === 'inProgress') return 'current';
  if (s === 'planned' || s === 'pending') return 'planned';
  return undefined;
}

export function normalizeNativePlan(entries: readonly RawPlanEntry[]): TaskResearchPlanStep[] {
  const out: TaskResearchPlanStep[] = [];
  for (const entry of entries) {
    if (out.length >= RESEARCH_MAX_PLAN) break;
    const text = sanitizeResearchText(entry.text, RESEARCH_MAX_TEXT);
    const status = mapPlanStatus(entry.status);
    if (!text || !status) continue;
    const detail = sanitizeResearchText(entry.detail, RESEARCH_MAX_TEXT);
    out.push({
      text,
      ...(detail ? { detail } : {}),
      status,
    });
  }
  return out;
}

export interface ParsedFileSource {
  ref: string;
  isWeb: boolean;
  url?: string;
  kind?: TaskResearchSourceKind;
  note?: string;
  status?: TaskResearchSourceStatus;
}

export interface ParsedResearchFile {
  plan?: TaskResearchPlanStep[];
  findings?: string[];
  caveat?: string;
  conclusion?: string;
  sources?: ParsedFileSource[];
}

/** Parse and sanitize `.quokka/research.json` text (v1). Returns `undefined` when invalid. */
export function parseResearchJson(
  raw: string,
  onDebug: (msg: string) => void = (msg) => debug('%s', msg),
): ParsedResearchFile | undefined {
  if (Buffer.byteLength(raw, 'utf8') > RESEARCH_FILE_MAX_BYTES) {
    onDebug(`ignoring ${RESEARCH_FILE_REL}: exceeds ${RESEARCH_FILE_MAX_BYTES} byte limit`);
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    onDebug(`ignoring ${RESEARCH_FILE_REL}: invalid JSON (${(err as Error).message})`);
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    onDebug(`ignoring ${RESEARCH_FILE_REL}: root must be a JSON object`);
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj['version'] !== 1) {
    onDebug(`ignoring ${RESEARCH_FILE_REL}: unsupported version (${String(obj['version'])})`);
    return undefined;
  }

  const result: ParsedResearchFile = {};

  if (Array.isArray(obj['plan'])) {
    const plan: TaskResearchPlanStep[] = [];
    for (const item of obj['plan']) {
      if (plan.length >= RESEARCH_MAX_PLAN) break;
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const text = sanitizeResearchText(rec['text'], RESEARCH_MAX_TEXT);
      const rawStatus = typeof rec['status'] === 'string' ? rec['status'].trim() : '';
      if (!text || !VALID_PLAN_STATUS.has(rawStatus)) continue;
      const detail = sanitizeResearchText(rec['detail'], RESEARCH_MAX_TEXT);
      plan.push({
        text,
        ...(detail ? { detail } : {}),
        status: rawStatus as TaskResearchPlanStatus,
      });
    }
    if (plan.length > 0) result.plan = plan;
  }

  if (Array.isArray(obj['findings'])) {
    const findings: string[] = [];
    for (const item of obj['findings']) {
      if (findings.length >= RESEARCH_MAX_FINDINGS) break;
      const text = sanitizeResearchText(item, RESEARCH_MAX_TEXT);
      if (text) findings.push(text);
    }
    if (findings.length > 0) result.findings = findings;
  }

  const caveat = sanitizeResearchText(obj['caveat'], RESEARCH_MAX_CAVEAT);
  if (caveat) result.caveat = caveat;

  const conclusion = sanitizeTaskConclusion(obj['conclusion']);
  if (conclusion) result.conclusion = conclusion;

  if (Array.isArray(obj['sources'])) {
    const sources: ParsedFileSource[] = [];
    const byRef = new Map<string, ParsedFileSource>();
    for (const item of obj['sources']) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec['ref'] !== 'string') continue;
      const norm = normalizeSourceRef(rec['ref']);
      if (!norm) continue;
      const explicitUrl = sanitizeSourceUrl(rec['url']);
      const refUrl = /^https?:\/\//i.test(rec['ref'].trim())
        ? sanitizeSourceUrl(rec['ref'])
        : undefined;
      // Untrusted `.quokka/research.json` may only attach a URL whose normalized host+path matches `ref`.
      const url =
        explicitUrl && normalizeSourceRef(explicitUrl)?.ref === norm.ref
          ? explicitUrl
          : refUrl && normalizeSourceRef(refUrl)?.ref === norm.ref
            ? refUrl
            : undefined;
      const rawKind = typeof rec['kind'] === 'string' ? rec['kind'].trim() : '';
      const kind = VALID_SOURCE_KIND.has(rawKind) ? (rawKind as TaskResearchSourceKind) : undefined;
      const note = sanitizeResearchText(rec['note'], RESEARCH_MAX_TEXT);
      const rawStatus = typeof rec['status'] === 'string' ? rec['status'].trim() : '';
      const status = VALID_SOURCE_STATUS.has(rawStatus)
        ? (rawStatus as TaskResearchSourceStatus)
        : undefined;

      const existing = byRef.get(norm.ref);
      if (existing) {
        if (!existing.url && url) existing.url = url;
        if (!existing.kind && kind) existing.kind = kind;
        if (!existing.note && note) existing.note = note;
        if (!existing.status && status) existing.status = status;
        continue;
      }
      if (sources.length >= RESEARCH_MAX_SOURCES) continue;
      const entry: ParsedFileSource = {
        ref: norm.ref,
        isWeb: norm.isWeb,
        ...(url ? { url } : {}),
        ...(kind ? { kind } : {}),
        ...(note ? { note } : {}),
        ...(status ? { status } : {}),
      };
      sources.push(entry);
      byRef.set(norm.ref, entry);
    }
    if (sources.length > 0) result.sources = sources;
  }

  return result;
}

export type ResearchFileReadResult =
  | { status: 'missing' }
  | { status: 'invalid' }
  | { status: 'ok'; data: ParsedResearchFile; mtimeMs: number; size: number };

/** Safely read and validate `<workspace>/.quokka/research.json` (never throws). */
export function readResearchFile(
  workspacePath: string,
  onDebug: (msg: string) => void = (msg) => debug('%s', msg),
): ResearchFileReadResult {
  const filePath = join(workspacePath, '.quokka', 'research.json');
  let st;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'missing' };
    onDebug(`ignoring ${RESEARCH_FILE_REL}: stat failed (${(err as Error).message})`);
    return { status: 'invalid' };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    onDebug(`ignoring ${RESEARCH_FILE_REL}: must be a regular file`);
    return { status: 'invalid' };
  }
  if (st.size > RESEARCH_FILE_MAX_BYTES) {
    onDebug(
      `ignoring ${RESEARCH_FILE_REL}: file size ${st.size} exceeds ${RESEARCH_FILE_MAX_BYTES}`,
    );
    return { status: 'invalid' };
  }
  let buf: Buffer;
  try {
    buf = readFileSync(filePath);
  } catch (err) {
    onDebug(`ignoring ${RESEARCH_FILE_REL}: read failed (${(err as Error).message})`);
    return { status: 'invalid' };
  }
  if (buf.byteLength > RESEARCH_FILE_MAX_BYTES) {
    onDebug(
      `ignoring ${RESEARCH_FILE_REL}: buffer size ${buf.byteLength} exceeds ${RESEARCH_FILE_MAX_BYTES}`,
    );
    return { status: 'invalid' };
  }
  const data = parseResearchJson(buf.toString('utf8'), onDebug);
  if (!data) return { status: 'invalid' };
  return { status: 'ok', data, mtimeMs: st.mtimeMs, size: st.size };
}

/** Merge native plan, daemon-observed sources, and `.quokka/research.json` into a `TaskResearch`. */
export function mergeResearch(
  input: {
    nativePlan?: readonly TaskResearchPlanStep[] | undefined;
    observedSources: readonly ObservedSource[];
    file?: ParsedResearchFile | undefined;
  },
  now = Date.now(),
): TaskResearch | undefined {
  const plan =
    input.nativePlan !== undefined
      ? input.nativePlan.length > 0
        ? [...input.nativePlan].slice(0, RESEARCH_MAX_PLAN)
        : undefined
      : input.file?.plan && input.file.plan.length > 0
        ? [...input.file.plan].slice(0, RESEARCH_MAX_PLAN)
        : undefined;

  const findings =
    input.file?.findings && input.file.findings.length > 0
      ? [...input.file.findings].slice(0, RESEARCH_MAX_FINDINGS)
      : undefined;

  const caveat = input.file?.caveat ? input.file.caveat : undefined;

  const fileByRef = new Map<string, ParsedFileSource>();
  for (const src of input.file?.sources ?? []) {
    if (!fileByRef.has(src.ref)) fileByRef.set(src.ref, src);
  }

  const sources: TaskResearchSource[] = [];
  const seen = new Set<string>();

  for (const obs of input.observedSources) {
    if (sources.length >= RESEARCH_MAX_SOURCES) break;
    if (seen.has(obs.ref)) continue;
    seen.add(obs.ref);
    const meta = fileByRef.get(obs.ref);
    // Daemon-observed URL always takes precedence over untrusted `.quokka/research.json` URL.
    const url = obs.url ?? meta?.url;
    sources.push({
      ref: obs.ref,
      ...(url ? { url } : {}),
      kind: meta?.kind ?? inferSourceKind(obs.ref, obs.isLocal),
      ...(meta?.note ? { note: meta.note } : {}),
      ...(meta?.status ? { status: meta.status } : {}),
    });
  }

  for (const src of input.file?.sources ?? []) {
    if (sources.length >= RESEARCH_MAX_SOURCES) break;
    if (seen.has(src.ref)) continue;
    seen.add(src.ref);
    sources.push({
      ref: src.ref,
      ...(src.url ? { url: src.url } : {}),
      kind: src.kind ?? inferSourceKind(src.ref, !src.isWeb),
      ...(src.note ? { note: src.note } : {}),
      ...(src.status ? { status: src.status } : {}),
    });
  }

  const hasSources = sources.length > 0;
  if (!plan && !findings && !caveat && !hasSources) return undefined;

  return {
    ...(plan ? { plan } : {}),
    ...(findings ? { findings } : {}),
    ...(caveat ? { caveat } : {}),
    ...(hasSources ? { sources } : {}),
    updatedAt: new Date(now).toISOString(),
  };
}

function contentSignature(r: TaskResearch | undefined): string {
  if (!r) return '';
  return JSON.stringify({
    plan: r.plan ?? null,
    findings: r.findings ?? null,
    caveat: r.caveat ?? null,
    sources: r.sources ?? null,
  });
}

export function researchContentEqual(
  a: TaskResearch | undefined,
  b: TaskResearch | undefined,
): boolean {
  return contentSignature(a) === contentSignature(b);
}

/** Internal persisted representation stored in `task_research.data`. */
export interface StoredTaskResearch {
  v: 1;
  research: TaskResearch;
  observed?: ObservedSource[];
  hasNativePlan?: boolean;
}

export function parseStoredTaskResearch(raw: string | undefined): StoredTaskResearch | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const rec = parsed as Record<string, unknown>;
    if (rec['v'] === 1 && rec['research'] && typeof rec['research'] === 'object') {
      const observed = Array.isArray(rec['observed'])
        ? rec['observed'].flatMap((o): ObservedSource[] => {
            if (
              !o ||
              typeof o !== 'object' ||
              typeof (o as ObservedSource).ref !== 'string' ||
              typeof (o as ObservedSource).isLocal !== 'boolean'
            ) {
              return [];
            }
            const url = sanitizeSourceUrl((o as ObservedSource).url);
            return [
              {
                ref: (o as ObservedSource).ref,
                isLocal: (o as ObservedSource).isLocal,
                ...(url ? { url } : {}),
              },
            ];
          })
        : undefined;
      return {
        v: 1,
        research: rec['research'] as TaskResearch,
        ...(observed ? { observed } : {}),
        ...(rec['hasNativePlan'] === true ? { hasNativePlan: true } : {}),
      };
    }
    // Backward/direct compatibility if raw TaskResearch was stored.
    if (typeof rec['updatedAt'] === 'string') {
      return { v: 1, research: rec as unknown as TaskResearch };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function serializeStoredTaskResearch(
  research: TaskResearch,
  observed: readonly ObservedSource[],
  hasNativePlan = false,
): string {
  const payload: StoredTaskResearch = {
    v: 1,
    research,
    ...(observed.length > 0 ? { observed: [...observed] } : {}),
    ...(hasNativePlan ? { hasNativePlan: true } : {}),
  };
  return JSON.stringify(payload);
}

export interface ResearchTrackerOptions {
  workspacePath: string;
  initial?: StoredTaskResearch;
  onChange: (
    research: TaskResearch | undefined,
    observed: ObservedSource[],
    hasNativePlan: boolean,
    now: number,
  ) => void;
  now?: () => number;
  onDebug?: (msg: string) => void;
}

/**
 * Tracks live research state for a running task across steps and turns:
 * - Accepts native plan updates (immediate push).
 * - Accepts daemon-observed read sources (deduplicated, immediate push on new ref).
 * - Checks `.quokka/research.json` on step end (mtime-checked, max once per 2s) and on turn end
 *   (forced final check), pushing only when merged content changes.
 */
export class ResearchTracker {
  private readonly workspacePath: string;
  private readonly onChange: ResearchTrackerOptions['onChange'];
  private readonly now: () => number;
  private readonly onDebug: (msg: string) => void;

  private nativePlan: TaskResearchPlanStep[] | undefined;
  private readonly observedSources: ObservedSource[] = [];
  private readonly observedByRef = new Map<string, ObservedSource>();
  private fileData: ParsedResearchFile | undefined;
  private hasLoadedFile = false;
  private lastReadAt: number | undefined;
  private lastCheckedDir: string | undefined;
  private lastStat: { mtimeMs: number; size: number } | undefined;
  private current: TaskResearch | undefined;

  constructor(options: ResearchTrackerOptions) {
    this.workspacePath = options.workspacePath;
    this.onChange = options.onChange;
    this.now = options.now ?? (() => Date.now());
    this.onDebug = options.onDebug ?? ((msg) => debug('%s', msg));
    if (options.initial) {
      this.current = options.initial.research;
      if (options.initial.hasNativePlan && options.initial.research.plan) {
        this.nativePlan = [...options.initial.research.plan];
      }
      for (const obs of options.initial.observed ?? []) {
        if (this.observedSources.length >= RESEARCH_MAX_SOURCES) break;
        if (this.observedByRef.has(obs.ref)) continue;
        const copy: ObservedSource = {
          ref: obs.ref,
          isLocal: obs.isLocal,
          ...(obs.url ? { url: obs.url } : {}),
        };
        this.observedByRef.set(obs.ref, copy);
        this.observedSources.push(copy);
      }
      // Seed fileData from existing `.quokka/research.json` if present (e.g. on resume), without emitting.
      const existing = readResearchFile(this.workspacePath, this.onDebug);
      if (existing.status === 'ok') {
        this.fileData = existing.data;
        this.hasLoadedFile = true;
        this.lastCheckedDir = this.workspacePath;
        this.lastStat = { mtimeMs: existing.mtimeMs, size: existing.size };
      }
    }
  }

  /** Record a native plan event from Codex or ACP and push immediately if changed. */
  setNativePlan(entries: readonly RawPlanEntry[]): void {
    this.nativePlan = normalizeNativePlan(entries);
    this.emitIfChanged();
  }

  /** Record daemon-observed cross-boundary read sources (URLs or mount paths) and push immediately if changed. */
  addObservedSources(items: readonly ObservedSource[]): void {
    let changed = false;
    for (const item of items) {
      const existing = this.observedByRef.get(item.ref);
      if (existing) {
        if (!existing.url && item.url) {
          existing.url = item.url;
          changed = true;
        }
        continue;
      }
      if (this.observedSources.length >= RESEARCH_MAX_SOURCES) break;
      const copy: ObservedSource = {
        ref: item.ref,
        isLocal: item.isLocal,
        ...(item.url ? { url: item.url } : {}),
      };
      this.observedByRef.set(item.ref, copy);
      this.observedSources.push(copy);
      changed = true;
    }
    if (changed) this.emitIfChanged();
  }

  /**
   * Check `<workspace>/.quokka/research.json` (or an active copy workspace directory when running
   * isolated/parallel copies).
   * - When `force` is false (step end): throttled to at most one read every 2 seconds, and skipped
   *   when mtime & size have not changed since the last read.
   * - When `force` is true (turn end): bypasses the 2-second throttle so final updates are never lost.
   */
  checkFile(options: { force?: boolean; workspacePath?: string } = {}): void {
    const targetDir = options.workspacePath ?? this.workspacePath;
    const switchedDir = targetDir !== this.lastCheckedDir;
    const now = this.now();
    if (
      !options.force &&
      !switchedDir &&
      this.lastReadAt !== undefined &&
      now - this.lastReadAt < RESEARCH_FILE_THROTTLE_MS
    ) {
      return;
    }

    const filePath = join(targetDir, '.quokka', 'research.json');
    let st;
    try {
      st = lstatSync(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        if (this.hasLoadedFile && targetDir === this.workspacePath) {
          this.fileData = undefined;
          this.hasLoadedFile = false;
          this.lastStat = undefined;
          this.emitIfChanged();
        }
        return;
      }
      this.onDebug(`ignoring ${RESEARCH_FILE_REL}: stat failed (${(err as Error).message})`);
      return;
    }

    if (
      !options.force &&
      !switchedDir &&
      this.lastStat &&
      st.mtimeMs === this.lastStat.mtimeMs &&
      st.size === this.lastStat.size
    ) {
      return;
    }

    this.lastReadAt = now;
    this.lastCheckedDir = targetDir;
    this.lastStat = { mtimeMs: st.mtimeMs, size: st.size };

    const result = readResearchFile(targetDir, this.onDebug);
    if (result.status === 'ok') {
      this.fileData = result.data;
      this.hasLoadedFile = true;
      this.emitIfChanged();
    } else if (
      result.status === 'missing' &&
      this.hasLoadedFile &&
      targetDir === this.workspacePath
    ) {
      this.fileData = undefined;
      this.hasLoadedFile = false;
      this.lastStat = undefined;
      this.emitIfChanged();
    }
    // When status === 'invalid', ignore the invalid file without crashing or clearing valid state.
  }

  snapshot(): TaskResearch | undefined {
    return this.current;
  }

  /** Optional one-sentence conclusion written by the worker in `.quokka/research.json`. */
  getConclusion(): string | undefined {
    return this.fileData?.conclusion;
  }

  private emitIfChanged(): void {
    const now = this.now();
    const next = mergeResearch(
      {
        nativePlan: this.nativePlan,
        observedSources: this.observedSources,
        file: this.fileData,
      },
      now,
    );
    if (researchContentEqual(this.current, next)) return;
    this.current = next;
    this.onChange(next, [...this.observedSources], this.nativePlan !== undefined, now);
  }
}
