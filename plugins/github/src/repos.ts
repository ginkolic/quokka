// Read-only GitHub queries for repositories, issues and pull requests, through the user's own
// signed-in `gh`. All identifiers are validated before being passed as arguments, and all returned
// text is trimmed and redacted.
import { UserError } from '@quokka/plugin-sdk';
import { t } from '@quokka/strings';
import type { RunGh } from './notifications.ts';
import { parseRepository } from './threads.ts';

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const CONTROL = /[\x00-\x1f\x7f]/;
const QUERY_MAX = 200;
const DESC_MAX = 200;
const TITLE_MAX = 300;
const REPO_LIMIT_DEFAULT = 20;
const REPO_LIMIT_MAX = 50;
const ISSUE_LIMIT_DEFAULT = 15;
const ISSUE_LIMIT_MAX = 100;

const SEARCH_REPO_FIELDS =
  'fullName,description,isPrivate,isArchived,isFork,language,defaultBranch,updatedAt,url';
const LIST_REPO_FIELDS =
  'nameWithOwner,description,isPrivate,isArchived,isFork,primaryLanguage,defaultBranchRef,updatedAt,url';
const SEARCH_ISSUE_FIELDS =
  'number,title,state,author,repository,closedAt,updatedAt,url,isPullRequest';
const LIST_PR_FIELDS =
  'number,title,state,isDraft,author,headRefName,baseRefName,mergedAt,closedAt,updatedAt,url';
const LIST_ISSUE_FIELDS = 'number,title,state,author,labels,closedAt,updatedAt,url';

const cut = (value: unknown, redact: (text: string) => string, max: number): string => {
  if (typeof value !== 'string') return '';
  const clean = redact(value.trim());
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
};

export function parseOwner(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!OWNER.test(value)) throw new UserError(t('github.badOwner', { owner: value }));
  return value;
}

export function parseUserFilter(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value === '@me') return value;
  if (!OWNER.test(value)) throw new UserError(t('github.badUser', { user: value }));
  return value;
}

export function parseQuery(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value.length > QUERY_MAX || CONTROL.test(value))
    throw new UserError(t('github.badQuery', { max: QUERY_MAX }));
  return value;
}

export function clampLimit(raw: unknown, fallback: number, max: number): number {
  const value = typeof raw === 'number' && Number.isFinite(raw) ? Math.trunc(raw) : fallback;
  return Math.min(Math.max(value, 1), max);
}

export interface RepoSummary {
  repository: string;
  description?: string;
  private: boolean;
  archived: boolean;
  fork: boolean;
  language?: string;
  defaultBranch?: string;
  updatedAt?: string;
  url?: string;
}

export interface ListReposOptions {
  query?: string;
  owner?: string;
  scope?: 'mine' | 'all';
  limit?: number;
}

interface ApiRepo {
  full_name?: string;
  description?: string | null;
  private?: boolean;
  archived?: boolean;
  fork?: boolean;
  language?: string | null;
  default_branch?: string;
  updated_at?: string;
  html_url?: string;
  topics?: string[];
}

interface SearchRepo {
  fullName?: string;
  description?: string | null;
  isPrivate?: boolean;
  isArchived?: boolean;
  isFork?: boolean;
  language?: string | null;
  defaultBranch?: string;
  updatedAt?: string;
  url?: string;
}

interface ListedRepo {
  nameWithOwner?: string;
  description?: string | null;
  isPrivate?: boolean;
  isArchived?: boolean;
  isFork?: boolean;
  primaryLanguage?: { name?: string } | null;
  defaultBranchRef?: { name?: string } | null;
  updatedAt?: string;
  url?: string;
}

function mapSearchRepo(r: SearchRepo, redact: (text: string) => string): RepoSummary | undefined {
  if (typeof r.fullName !== 'string' || !r.fullName) return undefined;
  const description = cut(r.description, redact, DESC_MAX);
  return {
    repository: r.fullName,
    ...(description ? { description } : {}),
    private: Boolean(r.isPrivate),
    archived: Boolean(r.isArchived),
    fork: Boolean(r.isFork),
    ...(typeof r.language === 'string' && r.language ? { language: r.language } : {}),
    ...(typeof r.defaultBranch === 'string' && r.defaultBranch
      ? { defaultBranch: r.defaultBranch }
      : {}),
    ...(typeof r.updatedAt === 'string' ? { updatedAt: r.updatedAt } : {}),
    ...(typeof r.url === 'string' ? { url: r.url } : {}),
  };
}

function mapListedRepo(r: ListedRepo, redact: (text: string) => string): RepoSummary | undefined {
  if (typeof r.nameWithOwner !== 'string' || !r.nameWithOwner) return undefined;
  const description = cut(r.description, redact, DESC_MAX);
  const language = r.primaryLanguage?.name;
  const defaultBranch = r.defaultBranchRef?.name;
  return {
    repository: r.nameWithOwner,
    ...(description ? { description } : {}),
    private: Boolean(r.isPrivate),
    archived: Boolean(r.isArchived),
    fork: Boolean(r.isFork),
    ...(typeof language === 'string' && language ? { language } : {}),
    ...(typeof defaultBranch === 'string' && defaultBranch ? { defaultBranch } : {}),
    ...(typeof r.updatedAt === 'string' ? { updatedAt: r.updatedAt } : {}),
    ...(typeof r.url === 'string' ? { url: r.url } : {}),
  };
}

function mapApiRepo(r: ApiRepo, redact: (text: string) => string): RepoSummary | undefined {
  if (typeof r.full_name !== 'string' || !r.full_name) return undefined;
  const description = cut(r.description, redact, DESC_MAX);
  return {
    repository: r.full_name,
    ...(description ? { description } : {}),
    private: Boolean(r.private),
    archived: Boolean(r.archived),
    fork: Boolean(r.fork),
    ...(typeof r.language === 'string' && r.language ? { language: r.language } : {}),
    ...(typeof r.default_branch === 'string' && r.default_branch
      ? { defaultBranch: r.default_branch }
      : {}),
    ...(typeof r.updated_at === 'string' ? { updatedAt: r.updated_at } : {}),
    ...(typeof r.html_url === 'string' ? { url: r.html_url } : {}),
  };
}

function matchesApiRepo(r: ApiRepo, tokens: string[]): boolean {
  const haystack = [
    r.full_name ?? '',
    r.description ?? '',
    r.language ?? '',
    ...(Array.isArray(r.topics) ? r.topics : []),
  ]
    .join(' ')
    .toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

async function searchReposCli(
  run: RunGh,
  limit: number,
  redact: (text: string) => string,
  owner?: string,
  query?: string,
): Promise<RepoSummary[]> {
  const args = ['search', 'repos', '--limit', String(limit), '--json', SEARCH_REPO_FIELDS];
  if (owner) args.push('--owner', owner);
  if (query) args.push('--', query);
  const raw = JSON.parse(await run(args)) as unknown;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((r) => {
    const mapped = mapSearchRepo(r as SearchRepo, redact);
    return mapped ? [mapped] : [];
  });
}

/** List or search repositories through `gh`. Defaults to the signed-in user's accessible repos. */
export async function listRepos(
  run: RunGh,
  options: ListReposOptions,
  redact: (text: string) => string,
): Promise<RepoSummary[]> {
  const scope = options.scope ?? 'mine';
  const limit = clampLimit(options.limit, REPO_LIMIT_DEFAULT, REPO_LIMIT_MAX);
  const owner = options.owner ? parseOwner(options.owner) : undefined;
  const query = options.query ? parseQuery(options.query) : undefined;

  if (scope === 'all') {
    if (!query && !owner) throw new UserError(t('github.needSearchQuery'));
    return searchReposCli(run, limit, redact, owner, query);
  }
  if (owner) {
    if (query) return searchReposCli(run, limit, redact, owner, query);
    const raw = JSON.parse(
      await run(['repo', 'list', owner, '--limit', String(limit), '--json', LIST_REPO_FIELDS]),
    ) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((r) => {
      const mapped = mapListedRepo(r as ListedRepo, redact);
      return mapped ? [mapped] : [];
    });
  }

  // `user/repos` returns owned, collaborator and org repositories (public and private), newest first.
  const raw = JSON.parse(await run(['api', 'user/repos?sort=updated&per_page=100'])) as unknown;
  const list = Array.isArray(raw) ? (raw as ApiRepo[]) : [];
  if (!query) {
    return list.slice(0, limit).flatMap((r) => {
      const mapped = mapApiRepo(r, redact);
      return mapped ? [mapped] : [];
    });
  }
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matched = list.filter((r) => matchesApiRepo(r, tokens));
  if (matched.length > 0 || list.length < 100) {
    return matched.slice(0, limit).flatMap((r) => {
      const mapped = mapApiRepo(r, redact);
      return mapped ? [mapped] : [];
    });
  }
  // Users with more than 100 accessible repositories may be looking for an older one.
  try {
    return await searchReposCli(run, limit, redact, '@me', query);
  } catch {
    return [];
  }
}

export interface IssueSummary {
  kind: 'issue' | 'pull request';
  repository?: string;
  number: number;
  title: string;
  state?: string;
  draft?: boolean;
  author?: string;
  branch?: string;
  baseBranch?: string;
  labels?: string[];
  mergedAt?: string;
  closedAt?: string;
  updatedAt?: string;
  url?: string;
}

/** One page of a search, and whether GitHub had more than the limit let through. */
export interface IssueSearchResult {
  items: IssueSummary[];
  more: boolean;
}

export interface SearchIssuesOptions {
  kind?: 'all' | 'issue' | 'pr';
  repository?: string;
  owner?: string;
  query?: string;
  labels?: string[];
  state?: 'open' | 'closed' | 'merged' | 'all';
  author?: string;
  assignee?: string;
  /** Only what was merged, closed or updated (whichever `state` is about) from this date or time. */
  since?: string;
  /** The end of that range, included. */
  until?: string;
  limit?: number;
}

const LABEL_MAX = 100;
const LABELS_MAX = 5;

export function parseLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const value = entry.trim();
    if (!value || value.length > LABEL_MAX || CONTROL.test(value)) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
    if (out.length >= LABELS_MAX) break;
  }
  return out;
}

/**
 * Extract inline `label:"..."` or `label:word` qualifiers out of a free-text query so `gh search`
 * receives them via `--label` instead of double-escaping quotes inside a positional query string.
 */
function extractInlineLabels(rawQuery: string | undefined): {
  query?: string;
  labels: string[];
} {
  if (!rawQuery) return { labels: [] };
  const labels: string[] = [];
  const stripped = rawQuery
    .replace(/(?:^|\s)label:(?:"([^"]+)"|'([^']+)'|(\S+))/gi, (_m, dq, sq, bare) => {
      const found = String(dq ?? sq ?? bare ?? '').trim();
      if (found && found.length <= LABEL_MAX && !CONTROL.test(found)) labels.push(found);
      return ' ';
    })
    .replace(/\s+/g, ' ')
    .trim();
  return { ...(stripped ? { query: stripped } : {}), labels };
}

function mergeLabels(explicit: readonly string[], extracted: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const label of [...explicit, ...extracted]) {
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(label);
    if (out.length >= LABELS_MAX) break;
  }
  return out;
}

async function resolveRedirectedRepo(
  run: RunGh,
  repository: string,
): Promise<{ status: 'renamed'; fullName: string } | { status: 'same' } | { status: 'missing' }> {
  try {
    const raw = (await run(['api', `repos/${repository}`, '--jq', '.full_name'])).trim();
    if (!raw) return { status: 'missing' };
    const canonical = parseRepository(raw);
    if (canonical.toLowerCase() !== repository.toLowerCase()) {
      return { status: 'renamed', fullName: canonical };
    }
    return { status: 'same' };
  } catch {
    return { status: 'missing' };
  }
}

interface RawSearchItem {
  number?: number;
  title?: string;
  state?: string;
  isPullRequest?: boolean;
  isDraft?: boolean;
  author?: { login?: string } | null;
  repository?: { nameWithOwner?: string } | string | null;
  headRefName?: string;
  baseRefName?: string;
  labels?: { name?: string }[];
  mergedAt?: string | null;
  closedAt?: string | null;
  updatedAt?: string;
  url?: string;
}

const DATE_OR_TIME = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2}))?$/;

/** An ISO 8601 date, or a date and time with its zone, as GitHub's search takes it. */
export function parseSearchDate(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!DATE_OR_TIME.test(value) || Number.isNaN(Date.parse(value)))
    throw new UserError(t('github.badDate', { date: value.slice(0, 40) }));
  return value;
}

/** The range the way GitHub writes it; undefined without either end. */
function dateRange(since: string | undefined, until: string | undefined): string | undefined {
  if (since && until) return `${since}..${until}`;
  if (since) return `>=${since}`;
  return until ? `<=${until}` : undefined;
}

function repoOf(raw: RawSearchItem['repository'], fallback?: string): string | undefined {
  if (typeof raw === 'string' && raw) return raw;
  if (raw && typeof raw === 'object' && typeof raw.nameWithOwner === 'string' && raw.nameWithOwner)
    return raw.nameWithOwner;
  return fallback;
}

function mapIssueItem(
  item: RawSearchItem,
  kind: 'issue' | 'pull request',
  redact: (text: string) => string,
  fallbackRepo?: string,
): IssueSummary | undefined {
  if (typeof item.number !== 'number') return undefined;
  const repository = repoOf(item.repository, fallbackRepo);
  const labels = Array.isArray(item.labels)
    ? item.labels.flatMap((l) => (typeof l?.name === 'string' && l.name ? [l.name] : []))
    : [];
  return {
    kind,
    ...(repository ? { repository } : {}),
    number: item.number,
    title: cut(item.title, redact, TITLE_MAX),
    ...(typeof item.state === 'string' ? { state: item.state.toLowerCase() } : {}),
    ...(item.isDraft ? { draft: true } : {}),
    ...(typeof item.author?.login === 'string' ? { author: item.author.login } : {}),
    ...(typeof item.headRefName === 'string' && item.headRefName
      ? { branch: item.headRefName }
      : {}),
    ...(typeof item.baseRefName === 'string' && item.baseRefName
      ? { baseBranch: item.baseRefName }
      : {}),
    ...(labels.length > 0 ? { labels } : {}),
    ...(item.mergedAt ? { mergedAt: item.mergedAt } : {}),
    // GitHub's search gives an open item a zero date instead of none.
    ...(item.closedAt && !item.closedAt.startsWith('0001-') && !item.mergedAt
      ? { closedAt: item.closedAt }
      : {}),
    ...(typeof item.updatedAt === 'string' ? { updatedAt: item.updatedAt } : {}),
    ...(typeof item.url === 'string' ? { url: item.url } : {}),
  };
}

/**
 * Search or list issues and pull requests in one repository or across GitHub. Asks for one more
 * than the limit, so a list that was cut short says so instead of passing for the whole.
 */
export async function searchIssues(
  run: RunGh,
  options: SearchIssuesOptions,
  redact: (text: string) => string,
  allowRedirectRetry = true,
): Promise<IssueSearchResult> {
  const state = options.state ?? 'open';
  // Only pull requests can be merged, and `gh search issues` has no such filter.
  const asked = options.kind ?? 'all';
  const kind = state === 'merged' && asked === 'all' ? 'pr' : asked;
  if (state === 'merged' && kind === 'issue') throw new UserError(t('github.badState', { state }));
  const limit = clampLimit(options.limit, ISSUE_LIMIT_DEFAULT, ISSUE_LIMIT_MAX);
  const page = (raw: unknown, toItem: (item: RawSearchItem) => IssueSummary | undefined) => {
    const all = Array.isArray(raw) ? (raw as RawSearchItem[]) : [];
    return {
      items: all.slice(0, limit).flatMap((item) => toItem(item) ?? []),
      more: all.length > limit,
    };
  };
  const range = dateRange(
    options.since ? parseSearchDate(options.since) : undefined,
    options.until ? parseSearchDate(options.until) : undefined,
  );
  const rangeField = state === 'merged' || state === 'closed' ? state : 'updated';
  const repository = options.repository ? parseRepository(options.repository) : undefined;
  const owner = !repository && options.owner ? parseOwner(options.owner) : undefined;
  const rawQuery = options.query ? parseQuery(options.query) : undefined;
  const explicitLabels = parseLabels(options.labels);
  const inline = extractInlineLabels(rawQuery);
  const query = inline.query;
  const labels = mergeLabels(explicitLabels, inline.labels);
  const author = options.author ? parseUserFilter(options.author) : undefined;
  const assignee = options.assignee ? parseUserFilter(options.assignee) : undefined;

  if (repository && kind === 'pr') {
    const args = [
      'pr',
      'list',
      '--repo',
      repository,
      '--state',
      state,
      '--limit',
      String(limit + 1),
      '--json',
      LIST_PR_FIELDS,
    ];
    if (author) args.push(`--author=${author}`);
    if (assignee) args.push(`--assignee=${assignee}`);
    for (const label of labels) args.push('--label', label);
    const search = [query, range && `${rangeField}:${range}`].filter(Boolean).join(' ');
    if (search) args.push(`--search=${search}`);
    return page(JSON.parse(await run(args)), (item) =>
      mapIssueItem(item, 'pull request', redact, repository),
    );
  }

  if (repository && kind === 'issue') {
    const args = [
      'issue',
      'list',
      '--repo',
      repository,
      '--state',
      state,
      '--limit',
      String(limit + 1),
      '--json',
      LIST_ISSUE_FIELDS,
    ];
    if (author) args.push(`--author=${author}`);
    if (assignee) args.push(`--assignee=${assignee}`);
    for (const label of labels) args.push('--label', label);
    const search = [query, range && `${rangeField}:${range}`].filter(Boolean).join(' ');
    if (search) args.push(`--search=${search}`);
    return page(JSON.parse(await run(args)), (item) =>
      mapIssueItem(item, 'issue', redact, repository),
    );
  }

  const sub = kind === 'pr' ? 'prs' : 'issues';
  const args = ['search', sub, '--limit', String(limit + 1), '--json', SEARCH_ISSUE_FIELDS];
  if (kind === 'all') args.push('--include-prs');
  if (repository) args.push('--repo', repository);
  else if (owner) args.push('--owner', owner);
  if (state === 'open' || state === 'closed') args.push('--state', state);
  else if (state === 'merged') args.push('--merged');
  if (author) args.push('--author', author);
  if (assignee) args.push('--assignee', assignee);
  for (const label of labels) args.push('--label', label);
  if (range) args.push(rangeField === 'merged' ? '--merged-at' : `--${rangeField}`, range);
  if (!repository && !owner && !query && !author && !assignee && labels.length === 0) {
    args.push('--involves', '@me');
  }
  if (query) args.push('--', query);
  let rawText: string;
  try {
    rawText = await run(args);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (repository && allowRedirectRetry && /invalid search query|422|not found/i.test(msg)) {
      const resolved = await resolveRedirectedRepo(run, repository);
      if (resolved.status === 'renamed') {
        return searchIssues(run, { ...options, repository: resolved.fullName }, redact, false);
      }
      if (resolved.status === 'missing') {
        throw new UserError(t('github.repoNotFoundOrRenamed', { repository }), { cause: err });
      }
    }
    throw err;
  }
  return page(JSON.parse(rawText), (entry) =>
    mapIssueItem(
      // A merged pull request closes as it merges; the search only has the one date.
      state === 'merged' && entry.closedAt ? { ...entry, mergedAt: entry.closedAt } : entry,
      kind === 'pr' || entry.isPullRequest ? 'pull request' : 'issue',
      redact,
      repository,
    ),
  );
}

const CODE_LIMIT_DEFAULT = 10;
const CODE_LIMIT_MAX = 20;
const FILE_MAX = 12_000;
const DIR_ENTRIES_MAX = 100;
const FRAGMENT_MAX = 300;
const PATH_MAX = 300;
const LANGUAGE = /^[A-Za-z0-9][A-Za-z0-9+#._ -]{0,40}$/;
const SEARCH_CODE_FIELDS = 'path,repository,sha,textMatches,url';

function trimSlashes(input: string): string {
  let start = 0;
  let end = input.length;
  while (start < end && input.charCodeAt(start) === 47 /* '/' */) start++;
  while (end > start && input.charCodeAt(end - 1) === 47 /* '/' */) end--;
  return input.slice(start, end);
}

export function parseRepoPath(raw: unknown): string {
  const value = typeof raw === 'string' ? trimSlashes(raw.trim()) : '';
  if (!value) return '';
  if (
    value.length > PATH_MAX ||
    CONTROL.test(value) ||
    value.includes('\\') ||
    value.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
  )
    throw new UserError(t('github.badPath', { path: value }));
  return value;
}

export function parseLanguage(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!LANGUAGE.test(value)) throw new UserError(t('github.badLanguage', { language: value }));
  return value;
}

export interface ReadRepoFileOptions {
  repository: string;
  path?: string;
  ref?: string;
  /** Optional 1-based start line (inclusive) to read a slice of a large file. */
  startLine?: number;
  /** Optional 1-based end line (inclusive). */
  endLine?: number;
}

export interface RepoDirEntry {
  name: string;
  path: string;
  type: string;
  size?: number;
}

export type RepoFileResult =
  | {
      kind: 'directory';
      repository: string;
      path: string;
      entries: RepoDirEntry[];
      truncated?: boolean;
    }
  | {
      kind: 'file';
      repository: string;
      path: string;
      size?: number;
      url?: string;
      content: string;
      totalLines?: number;
      startLine?: number;
      endLine?: number;
      truncated?: boolean;
    };

interface ApiContentEntry {
  type?: string;
  name?: string;
  path?: string;
  size?: number;
  encoding?: string;
  content?: string;
  html_url?: string;
}

/** Read a file or list a directory in a repository without cloning it. */
export async function readRepoFile(
  run: RunGh,
  options: ReadRepoFileOptions,
  redact: (text: string) => string,
): Promise<RepoFileResult> {
  const repository = parseRepository(options.repository);
  const path = options.path ? parseRepoPath(options.path) : '';
  const encodedPath = path
    ? path
        .split('/')
        .map((seg) => encodeURIComponent(seg))
        .join('/')
    : '';
  const base = encodedPath
    ? `repos/${repository}/contents/${encodedPath}`
    : `repos/${repository}/contents`;
  const endpoint = options.ref ? `${base}?ref=${encodeURIComponent(options.ref)}` : base;
  const raw = JSON.parse(await run(['api', endpoint])) as unknown;

  if (Array.isArray(raw)) {
    const all = (raw as ApiContentEntry[]).flatMap((e) =>
      typeof e?.name === 'string' && typeof e?.path === 'string' && typeof e?.type === 'string'
        ? [
            {
              name: e.name,
              path: e.path,
              type: e.type,
              ...(typeof e.size === 'number' && e.type === 'file' ? { size: e.size } : {}),
            },
          ]
        : [],
    );
    const truncated = all.length > DIR_ENTRIES_MAX;
    return {
      kind: 'directory',
      repository,
      path: path || '/',
      entries: all.slice(0, DIR_ENTRIES_MAX),
      ...(truncated ? { truncated: true } : {}),
    };
  }

  const entry = raw as ApiContentEntry;
  if (entry?.type !== 'file' || typeof entry.content !== 'string')
    throw new UserError(t('github.notAFile', { path: path || '/' }));
  const buf =
    entry.encoding === 'base64'
      ? Buffer.from(entry.content.replace(/\s+/g, ''), 'base64')
      : Buffer.from(entry.content, 'utf8');
  if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0))
    throw new UserError(t('github.binaryFile', { path: path || '/' }));
  const decoded = buf.toString('utf8');
  const lines = decoded.split(/\r?\n/);
  const totalLines = lines.length;
  const hasRange = options.startLine !== undefined || options.endLine !== undefined;
  const rawStart =
    typeof options.startLine === 'number' && Number.isFinite(options.startLine)
      ? Math.trunc(options.startLine)
      : 1;
  const startLine = Math.max(1, rawStart);
  const rawEnd =
    typeof options.endLine === 'number' && Number.isFinite(options.endLine)
      ? Math.trunc(options.endLine)
      : totalLines;
  const requestedEnd = Math.min(totalLines, Math.max(startLine, rawEnd));

  let rawContent: string;
  let actualEndLine: number;
  let truncated: boolean;
  if (startLine > totalLines) {
    rawContent = '';
    actualEndLine = totalLines;
    truncated = false;
  } else {
    const sliced = hasRange ? lines.slice(startLine - 1, requestedEnd).join('\n') : decoded;
    const cutByChars = sliced.length > FILE_MAX;
    rawContent = cutByChars ? sliced.slice(0, FILE_MAX) : sliced;
    const returnedLines = rawContent ? rawContent.split(/\r?\n/).length : 0;
    actualEndLine =
      returnedLines > 0 ? Math.min(requestedEnd, startLine + returnedLines - 1) : startLine;
    truncated = cutByChars || (!hasRange && actualEndLine < totalLines);
  }
  const content = redact(rawContent);
  return {
    kind: 'file',
    repository,
    path: typeof entry.path === 'string' ? entry.path : path,
    ...(typeof entry.size === 'number' ? { size: entry.size } : {}),
    ...(typeof entry.html_url === 'string' ? { url: entry.html_url } : {}),
    content,
    totalLines,
    startLine,
    endLine: actualEndLine,
    ...(truncated ? { truncated: true } : {}),
  };
}

export interface SearchCodeOptions {
  query: string;
  repository?: string;
  owner?: string;
  language?: string;
  limit?: number;
}

export interface CodeMatch {
  repository?: string;
  path: string;
  url?: string;
  fragments?: string[];
}

interface RawCodeHit {
  path?: string;
  repository?: { nameWithOwner?: string } | string | null;
  url?: string;
  textMatches?: { fragment?: string }[];
}

/** Search code across GitHub or inside a specific repository/owner. */
export async function searchCode(
  run: RunGh,
  options: SearchCodeOptions,
  redact: (text: string) => string,
): Promise<CodeMatch[]> {
  const query = parseQuery(options.query);
  if (!query) throw new UserError(t('github.emptyCodeQuery'));
  const repository = options.repository ? parseRepository(options.repository) : undefined;
  const owner = !repository && options.owner ? parseOwner(options.owner) : undefined;
  const language = options.language ? parseLanguage(options.language) : undefined;
  const limit = clampLimit(options.limit, CODE_LIMIT_DEFAULT, CODE_LIMIT_MAX);

  const args = ['search', 'code', '--limit', String(limit), '--json', SEARCH_CODE_FIELDS];
  if (repository) args.push('--repo', repository);
  else if (owner) args.push('--owner', owner);
  if (language) args.push('--language', language);
  args.push('--', query);

  const raw = JSON.parse(await run(args)) as unknown;
  if (!Array.isArray(raw)) return [];
  return (raw as RawCodeHit[]).flatMap((hit) => {
    if (typeof hit?.path !== 'string' || !hit.path) return [];
    const repo = repoOf(hit.repository, repository);
    const fragments = Array.isArray(hit.textMatches)
      ? hit.textMatches
          .slice(0, 3)
          .flatMap((m) =>
            typeof m?.fragment === 'string' ? [cut(m.fragment, redact, FRAGMENT_MAX)] : [],
          )
          .filter(Boolean)
      : [];
    return [
      {
        ...(repo ? { repository: repo } : {}),
        path: hit.path,
        ...(typeof hit.url === 'string' ? { url: hit.url } : {}),
        ...(fragments.length > 0 ? { fragments } : {}),
      },
    ];
  });
}
