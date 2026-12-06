// A GitHub thread behind a Needs you item: what it says, a comment on it, and marking it read. All
// with the user's own `gh`. Comments on a pull request's conversation and on an issue both go
// through the issue comments API.
import { UserError } from '@quokka/plugin-sdk';
import type { ApprovalReplyTo, NeedsYouItem } from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { RunGh } from './notifications.ts';

const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const NUMBER_MAX = 999_999_999;

export interface ThreadTarget {
  repository: string;
  number: number;
  /** Such as `owner/name#12`. */
  label: string;
}

/** Validates an `owner/name` repository string so it can never inject flags or traverse paths. */
export function parseRepository(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  const name = value.split('/')[1] ?? '';
  if (!REPOSITORY.test(value) || value.includes('..') || name.startsWith('-'))
    throw new UserError(t('github.badRepo', { repo: value }));
  return value;
}

/** Validates a positive PR or issue number. */
export function parseThreadNumber(raw: unknown): number {
  const value = typeof raw === 'number' ? raw : Number.NaN;
  if (!Number.isInteger(value) || value < 1 || value > NUMBER_MAX)
    throw new UserError(t('github.badNumber'));
  return value;
}

/** Builds a thread target from explicit `owner/name` and PR/issue number. */
export function threadTargetFor(repository: unknown, number: unknown): ThreadTarget {
  const repo = parseRepository(repository);
  const num = parseThreadNumber(number);
  return { repository: repo, number: num, label: `${repo}#${num}` };
}

/** The pull request or issue an item is about, from its page on github.com; else undefined. */
export function threadTarget(item: Pick<NeedsYouItem, 'url'>): ThreadTarget | undefined {
  const match = item.url?.match(
    /^https:\/\/github\.com\/([\w.-]{1,100}\/[\w.-]{1,100})\/(?:pull|issues)\/(\d{1,9})$/,
  );
  if (!match) return undefined;
  const repository = match[1]!;
  const number = Number(match[2]);
  return { repository, number, label: `${repository}#${number}` };
}

/** The notification thread id of a GitHub item, such as `github:123` → `123`. */
export function threadId(itemId: string): string | undefined {
  const match = itemId.match(/^github:(\d{1,20})$/);
  return match?.[1];
}

const TEXT_MAX = 2000;
const REPLY_TO_MAX = 2000;
const REVIEW_COMMENT_MAX = 1000;
const DIFF_MAX = 12_000;
const TITLE_MAX = 256;
const BODY_MAX = 10_000;
const COMMENTS = 8;
const REVIEW_COMMENTS = 10;
const PR_FILES_MAX = 30;
const PR_CHECKS_MAX = 30;
const CONTROL = /[\x00-\x1f\x7f]/;
const HEAD_REF = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,38}):)?[^\s\x00-\x1f\x7f]{1,200}$/;

const cut = (text: unknown, redact: (text: string) => string, max = TEXT_MAX) => {
  const value = typeof text === 'string' ? redact(text) : '';
  return value.length > max ? `${value.slice(0, max)}…` : value;
};

/** Validates a PR or issue title (single-line, non-empty). */
export function parseTitle(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || value.length > TITLE_MAX || CONTROL.test(value))
    throw new UserError(t('github.badTitle', { max: TITLE_MAX }));
  return value;
}

/** Validates a PR head branch (supports `branch` or `owner:branch` for forks). */
export function parseHeadRef(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  const branch = value.includes(':') ? value.slice(value.indexOf(':') + 1) : value;
  if (!HEAD_REF.test(value) || !branch || branch.startsWith('-') || branch.includes('..'))
    throw new UserError(t('github.badBranch', { branch: value }));
  return value;
}

interface Issue {
  title?: string;
  body?: string | null;
  state?: string;
  html_url?: string;
  user?: { login?: string };
  labels?: { name?: string }[];
  pull_request?: unknown;
}

interface Comment {
  body?: string;
  html_url?: string;
  user?: { login?: string };
  created_at?: string;
}

interface ReviewComment {
  body?: string;
  path?: string;
  line?: number | null;
  original_line?: number | null;
  user?: { login?: string };
  created_at?: string;
}

interface PrView {
  isDraft?: boolean;
  headRefName?: string;
  baseRefName?: string;
  mergeable?: string;
  reviewDecision?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  files?: { path?: string; additions?: number; deletions?: number }[];
  statusCheckRollup?: {
    name?: string;
    context?: string;
    status?: string;
    state?: string;
    conclusion?: string | null;
  }[];
}

const PR_VIEW_FIELDS =
  'isDraft,headRefName,baseRefName,mergeable,reviewDecision,additions,deletions,changedFiles,files,statusCheckRollup';

export interface ReadThreadOptions {
  /** Also fetch the pull request diff (truncated to keep context manageable). */
  includeDiff?: boolean;
}

/** The thread's title, opening text, latest comments, and for PRs: files, checks, review comments and optional diff. */
export async function readThread(
  run: RunGh,
  target: ThreadTarget,
  redact: (text: string) => string,
  options: ReadThreadOptions = {},
) {
  const base = `repos/${target.repository}/issues/${target.number}`;
  const issue = JSON.parse(await run(['api', base])) as Issue;
  const comments = JSON.parse(await run(['api', `${base}/comments?per_page=100`])) as Comment[];
  const isPr = Boolean(issue.pull_request);
  const labels = Array.isArray(issue.labels)
    ? issue.labels.flatMap((l) => (typeof l?.name === 'string' && l.name ? [l.name] : []))
    : [];
  const url =
    typeof issue.html_url === 'string'
      ? issue.html_url
      : `https://github.com/${target.repository}/${isPr ? 'pull' : 'issues'}/${target.number}`;

  let prDetails: Record<string, unknown> = {};
  if (isPr) {
    try {
      const view = JSON.parse(
        await run([
          'pr',
          'view',
          String(target.number),
          '--repo',
          target.repository,
          '--json',
          PR_VIEW_FIELDS,
        ]),
      ) as PrView;
      const files = Array.isArray(view.files)
        ? view.files.slice(0, PR_FILES_MAX).flatMap((f) =>
            typeof f?.path === 'string'
              ? [
                  {
                    path: f.path,
                    ...(typeof f.additions === 'number' ? { additions: f.additions } : {}),
                    ...(typeof f.deletions === 'number' ? { deletions: f.deletions } : {}),
                  },
                ]
              : [],
          )
        : [];
      const checks = Array.isArray(view.statusCheckRollup)
        ? view.statusCheckRollup.slice(0, PR_CHECKS_MAX).flatMap((c) => {
            const name = c?.name ?? c?.context;
            if (typeof name !== 'string' || !name) return [];
            return [
              {
                name: redact(name),
                ...(typeof c.status === 'string' && c.status
                  ? { status: c.status }
                  : typeof c.state === 'string' && c.state
                    ? { status: c.state }
                    : {}),
                ...(typeof c.conclusion === 'string' && c.conclusion
                  ? { conclusion: c.conclusion }
                  : {}),
              },
            ];
          })
        : [];
      prDetails = {
        ...(view.isDraft ? { draft: true } : {}),
        ...(typeof view.headRefName === 'string' && view.headRefName
          ? { branch: view.headRefName }
          : {}),
        ...(typeof view.baseRefName === 'string' && view.baseRefName
          ? { baseBranch: view.baseRefName }
          : {}),
        ...(typeof view.mergeable === 'string' && view.mergeable
          ? { mergeable: view.mergeable }
          : {}),
        ...(typeof view.reviewDecision === 'string' && view.reviewDecision
          ? { reviewDecision: view.reviewDecision }
          : {}),
        ...(typeof view.additions === 'number' ? { additions: view.additions } : {}),
        ...(typeof view.deletions === 'number' ? { deletions: view.deletions } : {}),
        ...(typeof view.changedFiles === 'number' ? { changedFiles: view.changedFiles } : {}),
        ...(files.length > 0 ? { files } : {}),
        ...(checks.length > 0 ? { checks } : {}),
      };
    } catch {
      // Keep the basic PR details if `gh pr view` is unavailable.
    }
    try {
      const rawReviews = JSON.parse(
        await run([
          'api',
          `repos/${target.repository}/pulls/${target.number}/comments?per_page=100`,
        ]),
      ) as unknown;
      if (Array.isArray(rawReviews) && rawReviews.length > 0) {
        prDetails = {
          ...prDetails,
          reviewComments: (rawReviews as ReviewComment[]).slice(-REVIEW_COMMENTS).map((c) => ({
            author: c.user?.login,
            ...(typeof c.path === 'string' ? { path: c.path } : {}),
            ...(typeof (c.line ?? c.original_line) === 'number'
              ? { line: c.line ?? c.original_line }
              : {}),
            at: c.created_at,
            body: cut(c.body, redact, REVIEW_COMMENT_MAX),
          })),
        };
      }
    } catch {
      // Inline review comments are optional enrichment.
    }
    if (options.includeDiff) {
      try {
        const rawDiff = await run([
          'pr',
          'diff',
          String(target.number),
          '--repo',
          target.repository,
        ]);
        const truncated = rawDiff.length > DIFF_MAX;
        const diff = redact(truncated ? rawDiff.slice(0, DIFF_MAX) : rawDiff);
        prDetails = {
          ...prDetails,
          diff,
          ...(truncated ? { diffTruncated: true } : {}),
        };
      } catch {
        // Diff may be unavailable for very large or closed PRs.
      }
    }
  }

  return {
    thread: target.label,
    kind: isPr ? 'pull request' : 'issue',
    title: cut(issue.title, redact),
    state: issue.state,
    author: issue.user?.login,
    url,
    ...(labels.length > 0 ? { labels } : {}),
    ...prDetails,
    body: cut(issue.body, redact),
    latestComments: (Array.isArray(comments) ? comments : []).slice(-COMMENTS).map((c) => ({
      author: c.user?.login,
      at: c.created_at,
      body: cut(c.body, redact),
    })),
  };
}

function clampReplyToText(raw: unknown, redact: (text: string) => string): string {
  const value = typeof raw === 'string' ? redact(raw).trim() : '';
  if (!value) return '';
  return value.length > REPLY_TO_MAX ? `${value.slice(0, REPLY_TO_MAX - 1).trimEnd()}…` : value;
}

function publicHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return /^https?:\/\//.test(trimmed) ? trimmed : undefined;
}

async function readSelfLogin(run: RunGh): Promise<string | undefined> {
  try {
    const login = (await run(['api', 'user', '--jq', '.login'])).trim();
    return login ? login.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fetch the latest comment by someone other than the signed-in user (or the opening issue/PR post
 * when there are no comments from others) on `target` to show as plain-text `replyTo` context on
 * the reply approval card. Returns undefined if the opening post is also by the signed-in user, or
 * if GitHub cannot be queried or the thread has no text. Never throws.
 */
export async function readReplyTarget(
  run: RunGh,
  target: ThreadTarget,
  redact: (text: string) => string,
): Promise<ApprovalReplyTo | undefined> {
  const base = `repos/${target.repository}/issues/${target.number}`;
  const [selfLogin, rawComments] = await Promise.all([
    readSelfLogin(run),
    run(['api', `${base}/comments?per_page=100`])
      .then((raw) => JSON.parse(raw) as unknown)
      .catch(() => undefined),
  ]);
  const isSelf = (login: string) =>
    Boolean(selfLogin && login && login.toLowerCase() === selfLogin);

  if (Array.isArray(rawComments)) {
    for (let i = rawComments.length - 1; i >= 0; i--) {
      const c = rawComments[i] as Comment | undefined;
      const text = clampReplyToText(c?.body, redact);
      if (!text) continue;
      const author = typeof c?.user?.login === 'string' ? c.user.login.trim() : '';
      if (isSelf(author)) continue;
      const url = publicHttpUrl(c?.html_url);
      return {
        ...(author ? { author } : {}),
        text,
        ...(url ? { url } : {}),
      };
    }
  }

  try {
    const issue = JSON.parse(await run(['api', base])) as Issue;
    const author = typeof issue.user?.login === 'string' ? issue.user.login.trim() : '';
    if (isSelf(author)) return undefined;
    const text = clampReplyToText(issue.body, redact) || clampReplyToText(issue.title, redact);
    if (!text) return undefined;
    const isPr = Boolean(issue.pull_request);
    const url =
      publicHttpUrl(issue.html_url) ??
      `https://github.com/${target.repository}/${isPr ? 'pull' : 'issues'}/${target.number}`;
    return {
      ...(author ? { author } : {}),
      text,
      url,
    };
  } catch {
    return undefined;
  }
}

function firstUrl(stdout: string, fallback: string): string {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) if (/^https?:\/\//.test(lines[i]!)) return lines[i]!;
  return fallback;
}

export interface CreatePullRequestInput {
  repository: string;
  title: string;
  head: string;
  base?: string;
  body?: string;
  draft?: boolean;
}

/** Create a pull request as the user. Resolves with the PR's page. */
export async function createPullRequest(
  run: RunGh,
  input: CreatePullRequestInput,
): Promise<string> {
  const repository = parseRepository(input.repository);
  const title = parseTitle(input.title);
  const head = parseHeadRef(input.head);
  const body = typeof input.body === 'string' ? input.body.trim() : '';
  if (body.length > BODY_MAX) throw new UserError(t('github.longBody', { max: BODY_MAX }));
  const args = [
    'pr',
    'create',
    '--repo',
    repository,
    `--head=${head}`,
    `--title=${title}`,
    `--body=${body}`,
  ];
  if (input.base) args.push(`--base=${input.base}`);
  if (input.draft) args.push('--draft');
  const out = await run(args);
  return firstUrl(out, `https://github.com/${repository}/pulls`);
}

/** Return the URL of an existing pull request whose head branch is `head`, if any. */
export async function findPullRequestForBranch(
  run: RunGh,
  input: { repository: string; head: string },
): Promise<string | undefined> {
  const repository = parseRepository(input.repository);
  const head = parseHeadRef(input.head);
  const raw = await run([
    'pr',
    'list',
    '--repo',
    repository,
    '--head',
    head,
    '--state',
    'all',
    '--limit',
    '1',
    '--json',
    'url',
  ]);
  const list = JSON.parse(raw) as unknown;
  if (!Array.isArray(list) || list.length === 0) return undefined;
  const first = list[0] as { url?: unknown } | undefined;
  return typeof first?.url === 'string' && first.url
    ? first.url
    : `https://github.com/${repository}/pulls`;
}

export async function inspectPullRequest(
  run: RunGh,
  input: { repository: string; url: string },
): Promise<
  | {
      state: 'open' | 'merged' | 'closed';
      checks?: 'pending' | 'passed' | 'failed';
      detail?: string;
    }
  | undefined
> {
  const repository = parseRepository(input.repository);
  const match = input.url.match(/\/pull\/(\d+)(?:[/?#]|$)/);
  if (!match) return undefined;
  const number = match[1]!;
  const raw = await run([
    'pr',
    'view',
    number,
    '--repo',
    repository,
    '--json',
    'state,statusCheckRollup',
  ]);
  const parsed = JSON.parse(raw) as {
    state?: unknown;
    statusCheckRollup?: unknown;
  };
  const rawState = typeof parsed.state === 'string' ? parsed.state.toUpperCase() : '';
  if (rawState === 'MERGED') return { state: 'merged' };
  if (rawState === 'CLOSED') return { state: 'closed' };
  if (rawState !== 'OPEN') return undefined;

  const rollup = Array.isArray(parsed.statusCheckRollup) ? parsed.statusCheckRollup : [];
  if (rollup.length === 0) return { state: 'open' };
  const failedNames: string[] = [];
  let pending = false;
  for (const item of rollup) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const conclusion = typeof rec['conclusion'] === 'string' ? rec['conclusion'].toUpperCase() : '';
    const status = typeof rec['status'] === 'string' ? rec['status'].toUpperCase() : '';
    const state = typeof rec['state'] === 'string' ? rec['state'].toUpperCase() : '';
    const name =
      (typeof rec['name'] === 'string' && rec['name'].trim()) ||
      (typeof rec['context'] === 'string' && rec['context'].trim()) ||
      'CI';
    if (
      conclusion === 'FAILURE' ||
      conclusion === 'TIMED_OUT' ||
      conclusion === 'ACTION_REQUIRED' ||
      conclusion === 'STARTUP_FAILURE' ||
      state === 'FAILURE' ||
      state === 'ERROR'
    ) {
      failedNames.push(name);
    } else if (
      status === 'IN_PROGRESS' ||
      status === 'QUEUED' ||
      status === 'PENDING' ||
      status === 'WAITING' ||
      state === 'PENDING' ||
      (!conclusion && !state)
    ) {
      pending = true;
    }
  }
  if (failedNames.length > 0) {
    return {
      state: 'open',
      checks: 'failed',
      detail: failedNames.slice(0, 3).join('、'),
    };
  }
  if (pending) return { state: 'open', checks: 'pending' };
  return { state: 'open', checks: 'passed' };
}

export interface CreateIssueInput {
  repository: string;
  title: string;
  body?: string;
}

/** Create an issue as the user. Resolves with the issue's page. */
export async function createIssue(run: RunGh, input: CreateIssueInput): Promise<string> {
  const repository = parseRepository(input.repository);
  const title = parseTitle(input.title);
  const body = typeof input.body === 'string' ? input.body.trim() : '';
  if (body.length > BODY_MAX) throw new UserError(t('github.longBody', { max: BODY_MAX }));
  const out = await run([
    'issue',
    'create',
    '--repo',
    repository,
    `--title=${title}`,
    `--body=${body}`,
  ]);
  return firstUrl(out, `https://github.com/${repository}/issues`);
}

/** Post `body` as the user. Resolves with the comment's page. */
export async function postComment(run: RunGh, target: ThreadTarget, body: string): Promise<string> {
  // -f sends the body as a plain string; -F would read a file for a body starting with @.
  const out = await run([
    'api',
    '--method',
    'POST',
    `repos/${target.repository}/issues/${target.number}/comments`,
    '-f',
    `body=${body}`,
  ]);
  const url = (JSON.parse(out) as { html_url?: unknown }).html_url;
  return typeof url === 'string'
    ? url
    : `https://github.com/${target.repository}/issues/${target.number}`;
}

export type PrReviewEvent = 'approve' | 'request-changes' | 'comment';
export type PrMergeMethod = 'squash' | 'merge' | 'rebase';

/** Submit a pull request review as the user. */
export async function reviewPullRequest(
  run: RunGh,
  target: ThreadTarget,
  event: PrReviewEvent,
  body?: string,
): Promise<void> {
  const trimmed = typeof body === 'string' ? body.trim() : '';
  if (trimmed.length > BODY_MAX) throw new UserError(t('github.longBody', { max: BODY_MAX }));
  if ((event === 'request-changes' || event === 'comment') && !trimmed)
    throw new UserError(t('github.reviewNeedsBody'));
  const flag =
    event === 'approve'
      ? '--approve'
      : event === 'request-changes'
        ? '--request-changes'
        : '--comment';
  const args = ['pr', 'review', String(target.number), '--repo', target.repository, flag];
  if (trimmed) args.push(`--body=${trimmed}`);
  await run(args);
}

/** Merge a pull request as the user. */
export async function mergePullRequest(
  run: RunGh,
  target: ThreadTarget,
  method: PrMergeMethod = 'squash',
  deleteBranch = false,
): Promise<void> {
  const flag = method === 'merge' ? '--merge' : method === 'rebase' ? '--rebase' : '--squash';
  const args = ['pr', 'merge', String(target.number), '--repo', target.repository, flag];
  if (deleteBranch) args.push('--delete-branch');
  await run(args);
}

/** Mark a notification thread read, as the user. */
export async function markRead(run: RunGh, thread: string): Promise<void> {
  await run(['api', '--method', 'PATCH', `notifications/threads/${thread}`]);
}
