// GitHub as an event source: the user's unread notifications that ask something of them, plus open
// issues assigned to the user (since GitHub does not emit a notification when you assign an issue
// to yourself), all read with the user's own signed-in `gh`. Read-only: it never marks anything
// read. GitHub keeps one thread per pull request or issue, while workflow runs (`CheckSuite` /
// `ci_activity`) create a separate notification thread per run — so workflow failures on the same
// repository and branch are merged into one item (PRODUCT 3.1) while remembering every underlying
// thread id for Done/mark-read. Each poll makes the GitHub items in Needs you match the unread
// threads and assigned open issues; a thread the user read or an issue closed/unassigned on GitHub
// leaves.
import type { Source, SourceItem } from '@quokka/plugin-sdk';
import type { SourceStatus } from '@quokka/protocol';
import { t, type StringKey } from '@quokka/strings';

export const GITHUB = 'github';

/** Runs `gh` with these arguments and resolves with what it printed; rejects when it fails. */
export type RunGh = (args: string[]) => Promise<string>;

export type GithubErrorKind = 'missing' | 'unauthenticated' | 'transient' | 'unknown';

interface ErrorLike {
  message?: unknown;
  code?: unknown;
  killed?: unknown;
  stderr?: unknown;
  cause?: unknown;
}

const TRANSIENT_ERROR_CODES = new Set<string>([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ERR_SOCKET_CLOSED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

const MISSING_GH_RE =
  /\bENOENT\b|\bcommand not found\b|is not recognized as an internal or external command|executable file not found/i;

const AUTH_ERROR_RE =
  /\bgh auth (?:login|refresh)\b|not logged in(?:to)?\b|\bHTTP\s*401\b|\b401 Unauthorized\b|\bbad credentials\b|\brequires authentication\b|\bauthentication (?:required|failed)\b|\b(?:token|credentials)[^\n]*(?:expired|invalid|revoked)\b|\bno oauth token\b|\bmissing required scope\b|\bneeds the ["']?notifications["']? scope\b/i;

const TRANSIENT_ERROR_RE =
  /\b(?:timed?\s*out|timeout|context deadline exceeded|ETIMEDOUT|ESOCKETTIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE)\b|\berror connecting to\b|\bcheck your internet connection\b|\b(?:connection reset|connection refused|connection closed|broken pipe|no such host|temporary failure in name resolution|network is unreachable|no route to host|could not resolve host|proxyconnect|dial tcp|tls handshake)\b|(?:^|:\s*|\bunexpected\s+)eof\b|\bHTTP\s*(?:5\d\d|429)\b|\b(?:internal server error|bad gateway|service unavailable|gateway timeout|server error|too many requests|rate limit exceeded|secondary rate limit|abuse detection)\b/i;

const UNAVAILABLE_STRING_KEY: Record<
  GithubErrorKind,
  Extract<StringKey, `github.unavailable${string}`>
> = {
  missing: 'github.unavailableMissing',
  unauthenticated: 'github.unavailableAuth',
  transient: 'github.unavailableTransient',
  unknown: 'github.unavailable',
};

function collectErrorChain(err: unknown): ErrorLike[] {
  const chain: ErrorLike[] = [];
  let current: unknown = err;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth++) {
    const item = current as ErrorLike;
    if (chain.includes(item)) break;
    chain.push(item);
    current = item.cause;
  }
  return chain;
}

/** Classify a `gh` / notification-poll failure so logs and health status guide the user accurately. */
export function classifyGhError(err: unknown): GithubErrorKind {
  const chain = collectErrorChain(err);
  const texts: string[] = [];
  if (typeof err === 'string') texts.push(err);
  for (const item of chain) {
    if (typeof item.message === 'string' && item.message) texts.push(item.message);
    if (typeof item.stderr === 'string' && item.stderr) texts.push(item.stderr);
  }
  const combined = texts.join('\n');

  if (chain.some((item) => item.code === 'ENOENT') || MISSING_GH_RE.test(combined)) {
    return 'missing';
  }
  // `gh help exit-codes`: exit code 4 specifically means authentication is required.
  if (chain.some((item) => item.code === 4) || AUTH_ERROR_RE.test(combined)) {
    return 'unauthenticated';
  }
  if (
    chain.some(
      (item) =>
        (item.killed === true && item.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') ||
        (typeof item.code === 'string' && TRANSIENT_ERROR_CODES.has(item.code)),
    ) ||
    TRANSIENT_ERROR_RE.test(combined)
  ) {
    return 'transient';
  }
  return 'unknown';
}

/** Format a user-facing notification poll error message tailored to the underlying failure cause. */
export function formatNotificationError(err: unknown, redact: (text: string) => string): string {
  const kind = classifyGhError(err);
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : err && typeof err === 'object' && typeof (err as ErrorLike).message === 'string'
          ? String((err as ErrorLike).message)
          : String(err);
  const detail = redact(raw.trim() || String(err));
  return t(UNAVAILABLE_STRING_KEY[kind], { detail });
}

/** Uniform rank for all GitHub Needs you items so they sort strictly newest-first by timestamp. */
const GITHUB_RANK = 20;

/** The notification reasons that ask something of the user and the line that says so. */
const REASONS: Record<string, { why: Extract<StringKey, `github.why.${string}`> }> = {
  review_requested: { why: 'github.why.reviewRequested' },
  approval_requested: { why: 'github.why.approvalRequested' },
  ci_activity: { why: 'github.why.ciActivity' },
  security_alert: { why: 'github.why.securityAlert' },
  mention: { why: 'github.why.mention' },
  team_mention: { why: 'github.why.teamMention' },
  assign: { why: 'github.why.assign' },
};

/** At most this many threads, newest first. Beyond that the list stops being something to read. */
const PAGE = 50;
/** At most this many open assigned issues, most recently updated first. */
const ASSIGNED_PAGE = 30;

const WORKFLOW_RUN_STATUSES = [
  'failed',
  'cancelled',
  'canceled',
  'timed out',
  'succeeded',
  'action required',
] as const;

export interface ParsedWorkflowNotification {
  workflow: string;
  status: string;
  branch: string;
}

/** Parse standard GitHub Actions notification titles like `Check workflow run failed for main branch`. */
export function parseWorkflowNotification(title: string): ParsedWorkflowNotification | undefined {
  const normalized = title.trim().replace(/\s+/g, ' ');
  const lower = normalized.toLowerCase();
  if (!lower.endsWith(' branch')) return undefined;
  const body = normalized.slice(0, -' branch'.length);
  const bodyLower = lower.slice(0, -' branch'.length);

  let bestIdx = -1;
  let bestStatus = '';
  let bestMarkerLen = 0;
  for (const status of WORKFLOW_RUN_STATUSES) {
    const marker = ` workflow run ${status} for `;
    const idx = bodyLower.indexOf(marker);
    if (idx > 0 && (bestIdx < 0 || idx < bestIdx)) {
      bestIdx = idx;
      bestStatus = status;
      bestMarkerLen = marker.length;
    }
  }
  if (bestIdx < 0) return undefined;
  const workflow = body.slice(0, bestIdx).trim();
  const branch = body.slice(bestIdx + bestMarkerLen).trim();
  if (!workflow || !branch) return undefined;
  return { workflow, status: bestStatus, branch };
}

/** GitHub Actions URL filtered to one branch. */
export function actionsBranchUrl(repositoryUrl: string, branch: string): string {
  let end = repositoryUrl.length;
  while (end > 0 && repositoryUrl.charCodeAt(end - 1) === 47 /* '/' */) end--;
  const base = repositoryUrl.slice(0, end);
  return `${base}/actions?query=${encodeURIComponent(`branch:${branch}`)}`;
}

interface Notification {
  id: string;
  reason: string;
  updated_at: string;
  subject: { title: string; url: string | null; type: string };
  repository: { full_name: string; html_url: string };
}

export interface AssignedIssue {
  number: number;
  title: string;
  updated_at: string;
  html_url: string;
  pull_request?: unknown;
  repository?: { full_name?: string };
  repository_url?: string;
}

function isNotification(value: unknown): value is Notification {
  const n = value as Notification;
  return (
    typeof n?.id === 'string' &&
    typeof n.reason === 'string' &&
    typeof n.updated_at === 'string' &&
    typeof n.subject?.title === 'string' &&
    typeof n.repository?.full_name === 'string' &&
    typeof n.repository.html_url === 'string'
  );
}

function assignedIssueRepo(issue: AssignedIssue): string | undefined {
  if (typeof issue.repository?.full_name === 'string' && issue.repository.full_name)
    return issue.repository.full_name;
  const fromApi = issue.repository_url?.match(
    /^https:\/\/[^/]+\/(?:api\/v3\/)?repos\/([^/]+\/[^/?#]+)$/,
  )?.[1];
  if (fromApi) return fromApi;
  return issue.html_url.match(/^https:\/\/[^/]+\/([^/]+\/[^/]+)\/issues\/\d+(?:[?#].*)?$/)?.[1];
}

function isAssignedIssue(value: unknown): value is AssignedIssue {
  const i = value as AssignedIssue;
  return (
    typeof i?.number === 'number' &&
    Number.isInteger(i.number) &&
    i.number >= 1 &&
    typeof i.title === 'string' &&
    i.title.trim().length > 0 &&
    typeof i.updated_at === 'string' &&
    typeof i.html_url === 'string' &&
    !i.pull_request &&
    assignedIssueRepo(i) !== undefined
  );
}

const shortRepoName = (fullName: string): string => fullName.split('/')[1] || fullName;

/** Turn an open GitHub issue assigned to the user into a Needs you entry (no notification thread). */
export function assignedIssueToEntry(issue: AssignedIssue): SourceItem | undefined {
  if (issue.pull_request) return undefined;
  const repo = assignedIssueRepo(issue);
  const at = Date.parse(issue.updated_at);
  if (!repo || Number.isNaN(at)) return undefined;
  return {
    id: `${GITHUB}:issue:${repo}#${issue.number}`,
    rank: GITHUB_RANK,
    title: issue.title,
    why: t('github.why.assign', { repo: shortRepoName(repo) }),
    createdAt: new Date(at).toISOString(),
    url: issue.html_url,
    repository: repo,
  };
}

/** The page for an API URL such as https://api.github.com/repos/o/r/pulls/1; else the repository. */
export function webUrl(apiUrl: string | null, repository: string): string {
  const match = apiUrl?.match(
    /^(https:\/\/[^/]+)\/(?:api\/v3\/)?repos\/([^/]+\/[^/]+)\/(pulls|issues|commits)\/([^/?#]+)$/,
  );
  if (!match) return repository;
  const [, origin, repo, kind, id] = match;
  const host = origin === 'https://api.github.com' ? 'https://github.com' : origin;
  const path = { pulls: 'pull', issues: 'issues', commits: 'commit' }[kind as 'pulls'];
  return `${host}/${repo}/${path}/${id}`;
}

export function toEntry(n: Notification): SourceItem | undefined {
  const reason = REASONS[n.reason];
  const at = Date.parse(n.updated_at);
  if (!reason || Number.isNaN(at)) return undefined;
  if (n.reason === 'ci_activity') {
    const parsed = parseWorkflowNotification(n.subject.title);
    if (parsed) {
      if (parsed.status === 'succeeded') return undefined;
      return {
        id: `${GITHUB}:${n.id}`,
        rank: GITHUB_RANK,
        title: t('github.ci.branchTitle', { branch: parsed.branch }),
        why: parsed.workflow,
        createdAt: new Date(at).toISOString(),
        url: actionsBranchUrl(n.repository.html_url, parsed.branch),
        repository: n.repository.full_name,
        action: 'fix-ci',
      };
    }
  }
  return {
    id: `${GITHUB}:${n.id}`,
    rank: GITHUB_RANK,
    title: n.subject.title,
    why: t(reason.why, { repo: shortRepoName(n.repository.full_name) }),
    createdAt: new Date(at).toISOString(),
    url: webUrl(n.subject.url, n.repository.html_url),
    repository: n.repository.full_name,
    // A failed run is something a worker can fix.
    ...(n.reason === 'ci_activity' ? { action: 'fix-ci' as const } : {}),
  };
}

interface MergedNotifications {
  entries: SourceItem[];
  threadIdsByItem: Map<string, string[]>;
  branchByItem: Map<string, string>;
}

/**
 * Turn raw GitHub notifications (and optional assigned open issues) into Needs you entries,
 * merging repeated workflow-run failures on the same repository and branch into one item while
 * retaining all underlying thread ids, and skipping assigned issues already covered by a
 * notification thread.
 */
export function mergeNotifications(
  notifications: Notification[],
  assignedIssues: AssignedIssue[] = [],
): MergedNotifications {
  const entries: SourceItem[] = [];
  const threadIdsByItem = new Map<string, string[]>();
  const branchByItem = new Map<string, string>();
  const repos = new Set<string>();
  const ciGroups = new Map<
    string,
    { n: Notification; at: number; parsed: ParsedWorkflowNotification }[]
  >();

  for (const n of notifications) {
    const reason = REASONS[n.reason];
    const at = Date.parse(n.updated_at);
    if (!reason || Number.isNaN(at)) continue;
    repos.add(n.repository.full_name);

    if (n.reason === 'ci_activity') {
      const parsed = parseWorkflowNotification(n.subject.title);
      if (parsed) {
        if (parsed.status === 'succeeded') continue;
        const key = `${n.repository.full_name}\0${parsed.branch}`;
        const list = ciGroups.get(key) ?? [];
        list.push({ n, at, parsed });
        ciGroups.set(key, list);
        continue;
      }
    }

    const entry = toEntry(n);
    if (entry) {
      entries.push(entry);
      threadIdsByItem.set(entry.id, [n.id]);
    }
  }

  const multiRepo = repos.size > 1;
  for (const group of ciGroups.values()) {
    group.sort((a, b) => b.at - a.at || b.n.id.localeCompare(a.n.id));
    const latest = group[0]!;
    const itemId = `${GITHUB}:${latest.n.id}`;
    const workflows: string[] = [];
    for (const item of group) {
      if (!workflows.includes(item.parsed.workflow)) workflows.push(item.parsed.workflow);
    }
    const joined = workflows.join('、');
    const shortRepo = shortRepoName(latest.n.repository.full_name);
    const repeated = group.length > workflows.length;
    const why = multiRepo
      ? repeated
        ? t('github.ci.workflowsRepoCount', {
            repo: shortRepo,
            workflows: joined,
            count: group.length,
          })
        : t('github.ci.workflowsRepo', { repo: shortRepo, workflows: joined })
      : repeated
        ? t('github.ci.workflowsCount', { workflows: joined, count: group.length })
        : joined;

    entries.push({
      id: itemId,
      rank: GITHUB_RANK,
      title: t('github.ci.branchTitle', { branch: latest.parsed.branch }),
      why,
      createdAt: new Date(latest.at).toISOString(),
      url: actionsBranchUrl(latest.n.repository.html_url, latest.parsed.branch),
      repository: latest.n.repository.full_name,
      action: 'fix-ci',
    });
    threadIdsByItem.set(
      itemId,
      group.map((item) => item.n.id),
    );
    branchByItem.set(itemId, latest.parsed.branch);
  }

  if (assignedIssues.length > 0) {
    const seenUrls = new Set(entries.flatMap((entry) => (entry.url ? [entry.url] : [])));
    for (const issue of assignedIssues) {
      const entry = assignedIssueToEntry(issue);
      if (!entry) continue;
      if (entry.url && seenUrls.has(entry.url)) continue;
      if (entry.url) seenUrls.add(entry.url);
      entries.push(entry);
    }
  }

  return { entries, threadIdsByItem, branchByItem };
}

export interface GithubSourceOptions {
  run: RunGh;
  /** Takes credentials out of an error before it is shown. */
  redact: (text: string) => string;
  /** GitHub asks clients not to poll notifications more often than once a minute. */
  intervalMs?: number;
  /** Where to say that notifications cannot be read. Said once until it changes or recovers. */
  warn?: (message: string) => void;
}

export class GithubSource implements Source {
  private readonly reconcile: (items: SourceItem[]) => void;
  private readonly run: RunGh;
  private readonly redact: (text: string) => string;
  private readonly intervalMs: number;
  private readonly warn: (message: string) => void;
  private timer: NodeJS.Timeout | undefined;
  private polling: Promise<void> | undefined;
  private lastWarning: string | undefined;
  private status: Omit<SourceStatus, 'name'> = { status: 'idle' };
  private stopped = false;
  private threadIdsByItem = new Map<string, string[]>();
  private branchByItem = new Map<string, string>();
  private lastAssigned: AssignedIssue[] = [];

  /** `reconcile`: makes the plugin's Needs you items exactly these. */
  constructor(reconcile: (items: SourceItem[]) => void, options: GithubSourceOptions) {
    this.reconcile = reconcile;
    this.run = options.run;
    this.redact = options.redact;
    this.intervalMs = options.intervalMs ?? 60_000;
    this.warn = options.warn ?? ((message) => console.error(message));
  }

  health(): Omit<SourceStatus, 'name'> {
    return this.status;
  }

  /** All GitHub notification thread ids represented by a merged or single Needs you item. */
  threadsFor(itemId: string): string[] | undefined {
    return this.threadIdsByItem.get(itemId);
  }

  /** The branch represented by a merged CI Needs you item, if known. */
  branchFor(itemId: string): string | undefined {
    return this.branchByItem.get(itemId);
  }

  /** Read the notifications once and bring Needs you up to date. Never throws. */
  poll(): Promise<void> {
    return (this.polling ??= this.read().finally(() => (this.polling = undefined)));
  }

  /** Poll now, then on every interval until stopped. */
  start(): void {
    const tick = async () => {
      await this.poll();
      if (!this.stopped) this.timer = setTimeout(tick, this.intervalMs);
    };
    void tick();
  }

  /** Stops polling and waits for a poll in flight, so nothing writes the ledger afterwards. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.polling;
  }

  private async read(): Promise<void> {
    let threads: unknown;
    try {
      threads = JSON.parse(await this.run(['api', `notifications?per_page=${PAGE}`]));
      if (!Array.isArray(threads)) throw new Error(t('github.notAList'));
    } catch (err) {
      const message = formatNotificationError(err, this.redact);
      this.status = {
        status: 'error',
        detail: message,
        checkedAt: new Date().toISOString(),
      };
      if (message !== this.lastWarning) this.warn(message);
      this.lastWarning = message;
      return;
    }
    this.lastWarning = undefined;
    this.status = { status: 'ok', checkedAt: new Date().toISOString() };
    if (this.stopped) return;
    try {
      const rawAssigned = JSON.parse(
        await this.run([
          'api',
          `issues?filter=assigned&state=open&sort=updated&per_page=${ASSIGNED_PAGE}`,
        ]),
      ) as unknown;
      if (Array.isArray(rawAssigned)) {
        this.lastAssigned = rawAssigned.filter(isAssignedIssue);
      }
    } catch {
      // Keep the last known assigned issues on transient error so notifications still update.
    }
    if (this.stopped) return;
    const merged = mergeNotifications(threads.filter(isNotification), this.lastAssigned);
    const enrichedEntries = await this.enrichCiEntries(merged.entries, merged.branchByItem);
    if (this.stopped) return;
    this.threadIdsByItem = merged.threadIdsByItem;
    this.branchByItem = merged.branchByItem;
    this.reconcile(enrichedEntries);
  }

  /**
   * Best-effort check of recent Actions runs on each failed CI branch (#215):
   * - If a newer completed run on that branch already passed, auto-drop the stale failure.
   * - Otherwise annotate the item with the failed short commit SHA and whether newer commits exist.
   */
  private async enrichCiEntries(
    entries: SourceItem[],
    branchByItem: Map<string, string>,
  ): Promise<SourceItem[]> {
    const out: SourceItem[] = [];
    for (const entry of entries) {
      if (entry.action !== 'fix-ci' || !entry.repository) {
        out.push(entry);
        continue;
      }
      const branch = branchByItem.get(entry.id);
      if (!branch) {
        out.push(entry);
        continue;
      }
      try {
        const raw = await this.run([
          'api',
          `repos/${entry.repository}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=5`,
        ]);
        const parsed = JSON.parse(raw) as {
          workflow_runs?: {
            head_sha?: string;
            status?: string;
            conclusion?: string | null;
            name?: string;
          }[];
        };
        const runs = Array.isArray(parsed?.workflow_runs) ? parsed.workflow_runs : [];
        if (runs.length === 0) {
          out.push(entry);
          continue;
        }
        const latestCompleted = runs.find((r) => r.status === 'completed');
        if (latestCompleted?.conclusion === 'success') {
          // A newer run on this branch has already passed — drop the stale failure.
          continue;
        }
        const latestFailed = runs.find(
          (r) => r.status === 'completed' && r.conclusion && r.conclusion !== 'success',
        );
        const failedSha = latestFailed?.head_sha?.slice(0, 7);
        const headSha = runs[0]?.head_sha?.slice(0, 7);
        if (failedSha) {
          const isStale = Boolean(headSha && headSha !== failedSha);
          out.push({
            ...entry,
            why: t(isStale ? 'github.ci.staleCommit' : 'github.ci.withCommit', {
              why: entry.why,
              commit: failedSha,
            }),
          });
          continue;
        }
      } catch {
        // Best-effort only: if the API call fails or is unmocked, keep the original item as-is.
      }
      out.push(entry);
    }
    return out;
  }
}
