// A task's workspace: its own git worktree of the user's repository, on a branch of its own, under
// the state directory. The worker acts freely inside it; the user's checkout is never touched.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import type { TaskReferenceInput } from '@quokka/plugin-sdk';
import type {
  ChatAttachment,
  ImageMimeType,
  TaskFile,
  TaskFileContent,
  TaskOutputImage,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  ATTACHMENT_MAX_BYTES,
  inspectImage,
  isAllowedImageMime,
  sanitizeFilename,
} from '../assistant/attachments.ts';
import { GIT_GUARD } from '../platform/process.ts';
import type { FileId, TarMember } from '../platform/tar.ts';
import { UserError } from '../shared/errors.ts';
import type { StagedSkillSource } from '../skills/store.ts';
import { REFERENCE_INLINE_MAX, type BriefReference } from './brief.ts';
import { withRepoLock } from './locks.ts';
import type { WorkerFileAttachment, WorkerImage } from './worker.ts';

/** Run git with workspace-execution guards; resolves with trimmed output, rejects with first complaint line. */
export function git(
  cwd: string,
  args: string[],
  timeout = 60_000,
  env: Record<string, string> = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...GIT_GUARD, ...args],
      {
        cwd,
        windowsHide: true,
        timeout,
        maxBuffer: 16 << 20,
        // Never wait on a credential prompt nobody can see.
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
      },
      (err, stdout, stderr) => {
        if (!err) return resolve(String(stdout).trim());
        const detail = String(stderr).trim().split('\n').find(Boolean) ?? err.message;
        reject(new Error(detail, { cause: err }));
      },
    );
  });
}

export interface Workspace {
  path: string;
  /** The git branch the workspace is on; omitted for standalone (non-repository) workspaces. */
  branch?: string;
  /** The commit it started from; omitted for standalone workspaces. */
  baseCommit?: string;
  /**
   * For a task on several repositories: `path` is the task's folder, and each repository is a
   * worktree in its own folder under it. Absent for every other task.
   */
  repos?: WorkspaceRepo[];
  /** Told to the worker when the code it starts from may not be the newest. */
  baseNote?: string;
}

/** One repository's worktree in a task's folder. */
export interface WorkspaceRepo {
  /** Folder name under the task's folder. */
  dir: string;
  /** `owner/name` or a local folder/repository's alias. */
  name: string;
  access: 'write' | 'readonly';
  /** The branch it works on (writable git repositories). */
  branch?: string;
  /** True when backed by a non-Git local folder linked directly into the task folder. */
  localFolder?: boolean;
  baseCommit: string;
}

/** The file in a task's folder that tells the worker how the folder is laid out. */
export const REPOS_AGENTS_FILE = 'AGENTS.md';

/** What the worker reads first in a task's folder: which folder is which project member, and the rules. */
export function reposAgentsText(repos: readonly Omit<WorkspaceRepo, 'baseCommit'>[]): string {
  const hasGit = repos.some((r) => !r.localFolder);
  const hasPlain = repos.some((r) => r.localFolder);
  const intro =
    hasGit && hasPlain
      ? 'This folder groups multiple project folders (isolated git worktrees and linked local folders).'
      : hasPlain
        ? 'This folder groups multiple linked local project folders.'
        : 'This folder is not a repository. Each folder below is a git worktree of one repository.';
  return [
    '# This task works on several project folders',
    '',
    intro,
    "Read each folder's own AGENTS.md (or similar) before you change it.",
    '',
    ...repos.map((r) => {
      if (r.localFolder) {
        return r.access === 'write'
          ? `- \`${r.dir}/\`: ${r.name}, local folder (in-place writable; not a git repository). You may change files directly.`
          : `- \`${r.dir}/\`: ${r.name}, local folder (read-only reference). Do not edit or create files in it.`;
      }
      return r.access === 'write'
        ? `- \`${r.dir}/\`: ${r.name}, on the branch \`${r.branch}\`. You may change it.`
        : `- \`${r.dir}/\`: ${r.name}, read-only copy. Do not edit it and do not commit in it.`;
    }),
    '',
    ...(hasGit
      ? ['- Commit in each git repository you change, on its branch, with a clear message.']
      : []),
    '- Do not create files in this folder itself, except under `.quokka/`.',
    ...(hasGit
      ? [
          '- Do not push and do not open pull requests: the user reviews the commits and approves the push.',
        ]
      : []),
    '',
  ].join('\n');
}

/** Write the task folder's AGENTS.md; quietly keeps going if it cannot. */
export function writeReposAgentsFile(
  folder: string,
  repos: readonly Omit<WorkspaceRepo, 'baseCommit'>[],
): void {
  try {
    writeFileSync(join(folder, REPOS_AGENTS_FILE), reposAgentsText(repos), 'utf8');
  } catch {
    // The brief says the same.
  }
}

/** A workspace backed by a git worktree on its own branch. */
export interface GitWorkspace extends Workspace {
  branch: string;
  baseCommit: string;
}

/** An isolated directory for tasks that do not work on a git repository (such as research). */
export function prepareStandaloneWorkspace(path: string): Workspace {
  mkdirSync(path, { recursive: true });
  return { path };
}

const IMAGE_EXT: Record<ImageMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const EXT_IMAGE_MIME: Record<string, ImageMimeType> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

const EXCLUDE_ENTRY = '.quokka/';
const CONTEXT_TASKS_FILE = 'context-tasks.json';
const CONTEXT_FILE_MAX_BYTES = 512 * 1024;

export async function ensureQuokkaGitExcluded(workspace: Workspace): Promise<void> {
  if (!workspace.branch && !workspace.baseCommit) return;
  try {
    const relExclude = await git(workspace.path, ['rev-parse', '--git-path', 'info/exclude']);
    const excludeFile = resolve(workspace.path, relExclude);
    mkdirSync(dirname(excludeFile), { recursive: true });
    const current = existsSync(excludeFile) ? readFileSync(excludeFile, 'utf8') : '';
    const lines = current.split(/\r?\n/);
    if (!lines.includes(EXCLUDE_ENTRY)) {
      const suffix = current.length === 0 || current.endsWith('\n') ? '' : '\n';
      writeFileSync(excludeFile, `${current}${suffix}${EXCLUDE_ENTRY}\n`, 'utf8');
    }
  } catch {
    // Best effort: if git exclude cannot be updated, the prompt still instructs not to commit them.
  }
}

export interface TaskAttachmentInput {
  /** Original uploaded attachment metadata (from AttachmentStore), when available for display. */
  meta?: ChatAttachment;
  kind?: 'image' | 'file';
  filename?: string;
  mimeType: string;
  bytes: Buffer;
}

const MIME_TO_EXT: Record<string, string> = {
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'text/tab-separated-values': 'tsv',
  'text/yaml': 'yaml',
  'text/xml': 'xml',
  'text/javascript': 'js',
  'text/typescript': 'ts',
  'text/x-python': 'py',
  'application/json': 'json',
  'application/x-ndjson': 'jsonl',
  'application/x-yaml': 'yaml',
  'application/xml': 'xml',
  'application/pdf': 'pdf',
};

const EXT_TO_DOWNLOAD_MIME: Record<string, string> = {
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'application/x-ndjson; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const DOWNLOAD_MAX_BYTES = 25 * 1024 * 1024;

function uniqueFilename(used: Set<string>, desired: string): string {
  const lower = (s: string) => s.toLowerCase();
  if (!used.has(lower(desired))) {
    used.add(lower(desired));
    return desired;
  }
  const ext = extname(desired);
  const stem = ext ? desired.slice(0, -ext.length) : desired;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${stem}-${i}${ext}`;
    if (!used.has(lower(candidate))) {
      used.add(lower(candidate));
      return candidate;
    }
  }
  const fallback = `${stem}-${Date.now()}${ext}`;
  used.add(lower(fallback));
  return fallback;
}

/**
 * Copy reference images and files into `<workspace>/.quokka/attachments/` so both built-in and
 * external workers can inspect them inside the workspace. For git worktrees, excludes `.quokka/`
 * via `info/exclude` so reference attachments are never accidentally staged or committed.
 */
export async function stageWorkspaceAttachments(
  workspace: Workspace,
  attachments: readonly TaskAttachmentInput[],
): Promise<{ images: WorkerImage[]; files: WorkerFileAttachment[] }> {
  if (attachments.length === 0) return { images: [], files: [] };
  const relDir = '.quokka/attachments';
  const absDir = join(workspace.path, '.quokka', 'attachments');
  mkdirSync(absDir, { recursive: true });
  const used = new Set<string>();
  let imgIdx = 0;
  let fileIdx = 0;
  try {
    for (const existing of readdirSync(absDir)) {
      used.add(existing.toLowerCase());
      const imgMatch = existing.match(/^image-(\d+)\.[a-z]+$/i);
      if (imgMatch) imgIdx = Math.max(imgIdx, Number.parseInt(imgMatch[1]!, 10));
      const fileMatch = existing.match(/^file-(\d+)\./i);
      if (fileMatch) fileIdx = Math.max(fileIdx, Number.parseInt(fileMatch[1]!, 10));
    }
  } catch {
    // Directory freshly created or unreadable; start from 0.
  }
  const images: WorkerImage[] = [];
  const files: WorkerFileAttachment[] = [];
  for (const att of attachments) {
    const isImage = att.kind !== 'file' && isAllowedImageMime(att.mimeType);
    if (isImage) {
      imgIdx++;
      const mime = att.mimeType.split(';', 1)[0]!.trim().toLowerCase() as ImageMimeType;
      const filename = uniqueFilename(used, `image-${imgIdx}.${IMAGE_EXT[mime]}`);
      writeFileSync(join(absDir, filename), att.bytes, { mode: 0o600 });
      images.push({
        mimeType: mime,
        bytes: att.bytes,
        relativePath: `${relDir}/${filename}`,
      });
    } else {
      fileIdx++;
      const safe = sanitizeFilename(att.filename);
      const ext = MIME_TO_EXT[att.mimeType.toLowerCase()] ?? 'txt';
      const filename = uniqueFilename(used, safe ?? `file-${fileIdx}.${ext}`);
      writeFileSync(join(absDir, filename), att.bytes, { mode: 0o600 });
      files.push({
        filename,
        mimeType: att.mimeType,
        bytes: att.bytes.length,
        relativePath: `${relDir}/${filename}`,
      });
    }
  }
  await ensureQuokkaGitExcluded(workspace);
  return { images, files };
}

/** Reload previously staged reference images from `<workspace>/.quokka/attachments/` on follow-up turns. */
export function listStagedWorkspaceImages(workspacePath: string): WorkerImage[] {
  const absDir = join(workspacePath, '.quokka', 'attachments');
  if (!existsSync(absDir)) return [];
  try {
    const entries = readdirSync(absDir, { withFileTypes: true })
      .filter((e) => e.isFile() && /^image-\d+\.[a-z]+$/i.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const out: WorkerImage[] = [];
    for (const entry of entries) {
      const ext = entry.name.split('.').pop()?.toLowerCase() ?? '';
      const mimeType = EXT_IMAGE_MIME[ext];
      if (!mimeType) continue;
      const bytes = readFileSync(join(absDir, entry.name));
      out.push({
        mimeType,
        bytes,
        relativePath: `.quokka/attachments/${entry.name}`,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Reload previously staged non-image reference files from `<workspace>/.quokka/attachments/` on follow-up turns. */
export function listStagedWorkspaceFiles(workspacePath: string): WorkerFileAttachment[] {
  const absDir = join(workspacePath, '.quokka', 'attachments');
  if (!existsSync(absDir)) return [];
  try {
    const entries = readdirSync(absDir, { withFileTypes: true })
      .filter((e) => e.isFile() && !/^image-\d+\.[a-z]+$/i.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    const out: WorkerFileAttachment[] = [];
    for (const entry of entries) {
      try {
        const st = statSync(join(absDir, entry.name));
        const ext = extname(entry.name).toLowerCase();
        const mimeType = EXT_TO_DOWNLOAD_MIME[ext]?.split(';', 1)[0] ?? 'application/octet-stream';
        out.push({
          filename: entry.name,
          mimeType,
          bytes: st.size,
          relativePath: `.quokka/attachments/${entry.name}`,
        });
      } catch {
        // Ignore transient disappearance.
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** Persist or reload `contextTaskIds` inside `<workspace>/.quokka/context-tasks.json` for multi-turn continuity. */
export async function saveWorkspaceContextTaskIds(
  workspace: Workspace,
  ids: readonly string[],
): Promise<void> {
  if (ids.length === 0) return;
  try {
    const dir = join(workspace.path, '.quokka');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, CONTEXT_TASKS_FILE), JSON.stringify(ids), { mode: 0o600 });
    await ensureQuokkaGitExcluded(workspace);
  } catch {
    // Best effort.
  }
}

export function readWorkspaceContextTaskIds(workspacePath: string): string[] {
  const file = join(workspacePath, '.quokka', CONTEXT_TASKS_FILE);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === 'string' && id.length > 0).slice(0, 3)
      : [];
  } catch {
    return [];
  }
}

const BRIEF_REFERENCES_FILE = 'brief-references.json';
const SKILL_IDS_FILE = 'skill-ids.json';
const PRIOR_TURNS_REL = '.quokka/context/prior-turns.md';
const REFERENCE_FILE_MAX_BYTES = 512 * 1024;

/**
 * Clamp `text` to at most `maxBytes` UTF-8 bytes without splitting multi-byte code points or
 * UTF-16 surrogate pairs. `from === 'start'` keeps the newest tail; `'end'` keeps the head.
 */
function clampUtf8Bytes(text: string, maxBytes: number, from: 'start' | 'end'): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(text, 'utf8');
  if (from === 'start') {
    let start = Math.max(0, buf.length - maxBytes);
    // Advance past any UTF-8 continuation bytes (10xxxxxx) so we land on a valid character boundary.
    while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
    return buf.subarray(start).toString('utf8');
  }
  let end = Math.min(buf.length, maxBytes);
  // If `end` lands in the middle of a multi-byte UTF-8 sequence, walk back to its leading byte.
  if (end < buf.length && (buf[end]! & 0xc0) === 0x80) {
    while (end > 0 && (buf[end - 1]! & 0xc0) === 0x80) end--;
    if (end > 0) end--;
  }
  return buf.subarray(0, end).toString('utf8');
}

function clampInlineText(text: string, maxChars: number, from: 'start' | 'end'): string {
  if (text.length <= maxChars) return text;
  if (from === 'start') {
    let slice = text.slice(-(maxChars - 1));
    // Avoid starting on an orphaned low surrogate.
    if (slice.length > 0 && slice.charCodeAt(0) >= 0xdc00 && slice.charCodeAt(0) <= 0xdfff) {
      slice = slice.slice(1);
    }
    return `…${slice.trimStart()}`;
  }
  let slice = text.slice(0, maxChars - 1);
  // Avoid ending on an orphaned high surrogate.
  if (
    slice.length > 0 &&
    slice.charCodeAt(slice.length - 1) >= 0xd800 &&
    slice.charCodeAt(slice.length - 1) <= 0xdbff
  ) {
    slice = slice.slice(0, -1);
  }
  return `${slice.trimEnd()}…`;
}

/**
 * Stage structured reference blocks under `<workspace>/.quokka/context/` (pass-by-reference for
 * large content) and persist metadata in `.quokka/brief-references.json` for follow-up / fresh turns.
 */
export async function stageBriefReferences(
  workspace: Workspace,
  references: readonly TaskReferenceInput[],
): Promise<BriefReference[]> {
  if (references.length === 0) return [];
  const relDir = '.quokka/context';
  const absDir = join(workspace.path, '.quokka', 'context');
  const used = new Set<string>();
  if (existsSync(absDir)) {
    try {
      for (const existing of readdirSync(absDir)) used.add(existing.toLowerCase());
    } catch {
      // Ignore.
    }
  }
  const staged: BriefReference[] = [];
  let idx = 0;
  for (const ref of references) {
    idx++;
    const label = ref.label.trim() || `reference-${idx}`;
    const fullText = ref.fullText?.trim();
    const rawInline = ref.inlineText?.trim();
    const truncateFrom = ref.truncateFrom ?? 'end';
    const shouldStageFile =
      Boolean(fullText) || (rawInline !== undefined && rawInline.length > REFERENCE_INLINE_MAX);
    let stagedPath: string | undefined;
    let inlineText = rawInline;

    if (shouldStageFile) {
      const content = fullText || rawInline || '';
      const bounded = clampUtf8Bytes(content, REFERENCE_FILE_MAX_BYTES, truncateFrom);
      mkdirSync(absDir, { recursive: true });
      const desired = sanitizeFilename(ref.fileName) ?? `reference-${idx}.md`;
      const filename = uniqueFilename(used, desired);
      writeFileSync(join(absDir, filename), bounded, { mode: 0o600 });
      stagedPath = `${relDir}/${filename}`;
      if (inlineText === undefined) {
        inlineText = clampInlineText(bounded, REFERENCE_INLINE_MAX, truncateFrom);
      } else {
        inlineText = clampInlineText(inlineText, REFERENCE_INLINE_MAX, truncateFrom);
      }
    }

    if (!inlineText && !stagedPath) continue;
    staged.push({
      label,
      ...(inlineText ? { inlineText } : {}),
      ...(stagedPath ? { stagedPath } : {}),
      untrusted: ref.untrusted,
    });
  }

  if (staged.length > 0) {
    try {
      const dir = join(workspace.path, '.quokka');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, BRIEF_REFERENCES_FILE), JSON.stringify(staged), { mode: 0o600 });
    } catch {
      // Best effort.
    }
    await ensureQuokkaGitExcluded(workspace);
  }
  return staged;
}

/** Reload staged brief references from `<workspace>/.quokka/brief-references.json` on re-runs. */
export function readStagedBriefReferences(workspacePath: string): BriefReference[] {
  const file = join(workspacePath, '.quokka', BRIEF_REFERENCES_FILE);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry): BriefReference[] => {
      if (!entry || typeof entry !== 'object') return [];
      const rec = entry as Record<string, unknown>;
      if (typeof rec['label'] !== 'string' || !rec['label'].trim()) return [];
      const inlineText = typeof rec['inlineText'] === 'string' ? rec['inlineText'] : undefined;
      const stagedPath = typeof rec['stagedPath'] === 'string' ? rec['stagedPath'] : undefined;
      if (!inlineText && !stagedPath) return [];
      return [
        {
          label: rec['label'],
          ...(inlineText ? { inlineText } : {}),
          ...(stagedPath ? { stagedPath } : {}),
          untrusted: rec['untrusted'] !== false,
        },
      ];
    });
  } catch {
    return [];
  }
}

/** Persist optional explicit `skillIds` filter inside `<workspace>/.quokka/skill-ids.json`. */
export async function saveWorkspaceSkillIds(
  workspace: Workspace,
  skillIds: readonly string[],
): Promise<void> {
  if (skillIds.length === 0) return;
  try {
    const dir = join(workspace.path, '.quokka');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, SKILL_IDS_FILE), JSON.stringify(skillIds), { mode: 0o600 });
    await ensureQuokkaGitExcluded(workspace);
  } catch {
    // Best effort.
  }
}

/** Reload explicit `skillIds` filter from `<workspace>/.quokka/skill-ids.json` on re-runs. */
export function readWorkspaceSkillIds(workspacePath: string): string[] | undefined {
  const file = join(workspacePath, '.quokka', SKILL_IDS_FILE);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed)) return undefined;
    const ids = parsed.filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
    return ids.length > 0 ? ids : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Write full prior-turn replies to `<workspace>/.quokka/context/prior-turns.md` so fresh-session
 * continuation prompts stay compact while keeping full history readable on demand.
 */
export async function stagePriorTurnsFile(
  workspace: Workspace,
  turns: readonly { num: number; prompt: string; reply: string }[],
): Promise<string | undefined> {
  if (turns.length === 0) return undefined;
  try {
    const absPath = join(workspace.path, '.quokka', 'context', 'prior-turns.md');
    mkdirSync(dirname(absPath), { recursive: true });
    const body = turns
      .map(
        (tr) =>
          `## Turn ${tr.num}\n\n### Instruction\n${tr.prompt.trim()}\n\n### Reply\n${tr.reply.trim()}`,
      )
      .join('\n\n---\n\n');
    writeFileSync(absPath, `${body}\n`, { mode: 0o600 });
    await ensureQuokkaGitExcluded(workspace);
    return PRIOR_TURNS_REL;
  } catch {
    return undefined;
  }
}

/** Above this an agent's output is too long to repeat in the next agent's prompt. */
const HANDOVER_INLINE_MAX = 48_000;

/**
 * Everything one agent wrote, for the agent after it: in full in the prompt, and also as a file when
 * it is very long.
 */
export async function stageHandoverOutput(
  workspace: Workspace,
  idx: number,
  turns: readonly { prompt: string; reply?: string }[],
): Promise<{ output?: string; outputPath?: string }> {
  const replies = turns.filter((turn) => Boolean(turn.reply?.trim()));
  if (replies.length === 0) return {};
  const output =
    replies.length === 1
      ? replies[0]!.reply!.trim()
      : replies
          .map((turn, n) =>
            n === 0
              ? turn.reply!.trim()
              : `[The user then said: ${turn.prompt.trim()}]\n\n${turn.reply!.trim()}`,
          )
          .join('\n\n---\n\n');
  if (output.length <= HANDOVER_INLINE_MAX) return { output };
  const outputPath = `.quokka/context/agent-${idx + 1}-output.md`;
  const file = join(workspace.path, outputPath);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${output}\n`, { mode: 0o600 });
  await ensureQuokkaGitExcluded(workspace);
  return { output, outputPath };
}

/**
 * Stage output files from a referenced standalone task into `<workspace>/.quokka/context/<priorTaskId>/`
 * so the downstream worker can read them directly inside its own workspace sandbox boundary.
 */
export async function stageReferencedTaskFiles(
  workspace: Workspace,
  priorTaskId: string,
  priorWorkspace: string,
): Promise<{ path: string; stagedPath: string }[]> {
  if (!existsSync(priorWorkspace)) return [];
  const safeId = priorTaskId.replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safeId) return [];
  const files = listWorkspaceFiles(priorWorkspace).slice(0, 10);
  if (files.length === 0) return [];

  const out: { path: string; stagedPath: string }[] = [];
  const srcBase = resolve(priorWorkspace);
  const dstBase = resolve(workspace.path, '.quokka', 'context', safeId);

  for (const file of files) {
    if (file.size > CONTEXT_FILE_MAX_BYTES) continue;
    const cleanRel = file.path.replaceAll('\\', '/');
    if (!cleanRel || cleanRel.startsWith('/') || cleanRel.split('/').includes('..')) continue;
    const srcFull = resolve(srcBase, cleanRel);
    const dstFull = resolve(dstBase, cleanRel);
    if (!srcFull.startsWith(srcBase + sep) || !dstFull.startsWith(dstBase + sep)) continue;
    try {
      mkdirSync(dirname(dstFull), { recursive: true });
      writeFileSync(dstFull, readFileSync(srcFull), { mode: 0o600 });
      out.push({
        path: cleanRel,
        stagedPath: `.quokka/context/${safeId}/${cleanRel}`,
      });
    } catch {
      // Skip unreadable file.
    }
  }
  if (out.length > 0) {
    await ensureQuokkaGitExcluded(workspace);
  }
  return out;
}

export interface StagedSkill {
  id: string;
  name: string;
  description: string;
  skillMdPath: string;
  hasScripts: boolean;
  scriptFiles: string[];
}

const MAX_STAGED_SKILL_FILE_BYTES = 256 * 1024;
const MAX_STAGED_SKILLS = 40;
const SKILLS_MANIFEST_FILE = '.manifest.json';

interface StagedSkillsManifest {
  fingerprint: string;
  staged: StagedSkill[];
}

function computeSkillsFingerprint(skills: readonly StagedSkillSource[]): string {
  const parts: string[] = [];
  for (const skill of skills.slice(0, MAX_STAGED_SKILLS)) {
    const safeId = skill.id.replace(/[^a-zA-Z0-9._-]/g, '');
    if (!safeId || !existsSync(skill.dir)) continue;
    let srcRoot: string;
    try {
      srcRoot = realpathSync(skill.dir);
    } catch {
      continue;
    }
    const fileSigs: string[] = [];
    for (const rel of ['SKILL.md', ...skill.files]) {
      const cleanRel = rel.replaceAll('\\', '/');
      if (!cleanRel || cleanRel.startsWith('/') || cleanRel.split('/').includes('..')) continue;
      const srcFull = resolve(skill.dir, cleanRel);
      try {
        const st = lstatSync(srcFull);
        if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_STAGED_SKILL_FILE_BYTES) continue;
        const real = realpathSync(srcFull);
        if (!real.startsWith(srcRoot + sep)) continue;
        fileSigs.push(`${cleanRel}:${st.size}:${Math.trunc(st.mtimeMs)}`);
      } catch {
        // Ignore missing/unreadable files.
      }
    }
    parts.push(
      `${safeId}|${skill.name}|${skill.description}|${skill.hasScripts ? '1' : '0'}|${fileSigs.join(',')}`,
    );
  }
  return parts.join('\n');
}

function readCachedSkillsManifest(
  skillsBase: string,
  expectedFingerprint: string,
): StagedSkill[] | undefined {
  const manifestPath = join(skillsBase, SKILLS_MANIFEST_FILE);
  if (!existsSync(manifestPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<StagedSkillsManifest>;
    if (parsed.fingerprint !== expectedFingerprint || !Array.isArray(parsed.staged)) {
      return undefined;
    }
    for (const item of parsed.staged) {
      const safeId = item.id.replace(/[^a-zA-Z0-9._-]/g, '');
      if (!safeId || !existsSync(join(skillsBase, safeId, 'SKILL.md'))) return undefined;
    }
    return parsed.staged;
  } catch {
    return undefined;
  }
}

/**
 * Stage enabled Quokka skills into `<workspace>/.quokka/skills/<id>/` (excluded from git) so
 * every worker runtime (pi, Codex, Claude, ACP) can read SKILL.md, references, and sandboxed
 * scripts inside its own workspace boundary without touching host CLI directories.
 * Skips redundant disk copies on resumed turns when enabled skill files are unchanged.
 */
export async function stageEnabledSkills(
  workspace: Workspace,
  skills: readonly StagedSkillSource[],
): Promise<StagedSkill[]> {
  const skillsBase = resolve(workspace.path, '.quokka', 'skills');
  if (skills.length === 0) {
    rmSync(skillsBase, { recursive: true, force: true });
    return [];
  }

  const fingerprint = computeSkillsFingerprint(skills);
  const cached = readCachedSkillsManifest(skillsBase, fingerprint);
  if (cached) return cached;

  rmSync(skillsBase, { recursive: true, force: true });

  const staged: StagedSkill[] = [];
  for (const skill of skills.slice(0, MAX_STAGED_SKILLS)) {
    const safeId = skill.id.replace(/[^a-zA-Z0-9._-]/g, '');
    if (!safeId || !existsSync(skill.dir)) continue;
    let srcRoot: string;
    try {
      srcRoot = realpathSync(skill.dir);
    } catch {
      continue;
    }
    const dstRoot = resolve(skillsBase, safeId);
    if (!dstRoot.startsWith(skillsBase + sep)) continue;

    const filesToCopy = ['SKILL.md', ...skill.files];
    let copiedSkillMd = false;
    for (const rel of filesToCopy) {
      const cleanRel = rel.replaceAll('\\', '/');
      if (!cleanRel || cleanRel.startsWith('/') || cleanRel.split('/').includes('..')) continue;
      const srcFull = resolve(skill.dir, cleanRel);
      const dstFull = resolve(dstRoot, cleanRel);
      if (!dstFull.startsWith(dstRoot + sep)) continue;
      try {
        const st = lstatSync(srcFull);
        if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_STAGED_SKILL_FILE_BYTES) continue;
        const real = realpathSync(srcFull);
        if (!real.startsWith(srcRoot + sep)) continue;
        mkdirSync(dirname(dstFull), { recursive: true });
        const mode = st.mode & 0o100 ? 0o700 : 0o600;
        writeFileSync(dstFull, readFileSync(real), { mode });
        if (cleanRel === 'SKILL.md') copiedSkillMd = true;
      } catch {
        // Skip unreadable files.
      }
    }
    if (copiedSkillMd) {
      staged.push({
        id: skill.id,
        name: skill.name,
        description: skill.description,
        skillMdPath: `.quokka/skills/${safeId}/SKILL.md`,
        hasScripts: skill.hasScripts,
        scriptFiles: skill.scriptFiles,
      });
    }
  }
  if (staged.length > 0) {
    try {
      mkdirSync(skillsBase, { recursive: true });
      writeFileSync(
        join(skillsBase, SKILLS_MANIFEST_FILE),
        JSON.stringify({ fingerprint, staged } satisfies StagedSkillsManifest),
        { mode: 0o600 },
      );
    } catch {
      // Best effort.
    }
    await ensureQuokkaGitExcluded(workspace);
  }
  return staged;
}

/** The branch a task's workspace works on. */
export const taskBranch = (taskId: string) => `quokka/${taskId.slice(0, 8)}`;

/** The top folder of the repository `path` is in; rejects with what git said, see `gitProblem`. */
export const gitTop = (path: string) =>
  // In English, so the reason can be told apart whatever language the computer uses.
  git(path, ['rev-parse', '--show-toplevel'], undefined, { LC_ALL: 'C' });

/**
 * Why git could not open the repository at `path`, from what `gitTop` rejected with; undefined
 * when the folder simply is not in a repository.
 */
export function gitProblem(err: unknown, path: string): string | undefined {
  const { message, cause } = err as Error;
  if (/not a git repository \(or any/i.test(message)) return undefined;
  if ((cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return t('git.missing');
  const owned = message.match(/dubious ownership in repository at '(.+)'/);
  if (owned) return t('git.otherOwner', { path: owned[1] ?? path });
  return message;
}

/**
 * The top folder of a task's repository. Git refuses for many reasons (the folder is gone, it
 * belongs to another user, git itself does not run), so only a folder that really is not in a
 * repository is called that.
 */
async function repositoryTop(repository: string): Promise<string> {
  try {
    return await gitTop(repository);
  } catch (err) {
    const detail = gitProblem(err, repository);
    const message = !existsSync(repository)
      ? t('task.repositoryMissing', { path: repository })
      : detail
        ? t('task.repositoryUnreadable', { path: repository, detail })
        : t('task.notRepository', { path: repository });
    throw new UserError(message, { cause: err });
  }
}

/** Canonical lock key for a git repository (identical from main checkout, bare repo, or any worktree). */
export async function gitRepoLockKey(path: string): Promise<string> {
  try {
    return await git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  } catch {
    return path;
  }
}

export async function prepareReadonlyWorkspace(
  repository: string,
  path: string,
  base?: string,
): Promise<Workspace> {
  const top = await repositoryTop(repository);
  const lockKey = await gitRepoLockKey(top);
  return withRepoLock(lockKey, async () => {
    let baseCommit: string;
    try {
      baseCommit = await git(top, ['rev-parse', '--verify', `${base ?? 'HEAD'}^{commit}`]);
    } catch (err) {
      if (base && base.startsWith('origin/') && base !== 'origin/HEAD') {
        throw new UserError(t('task.noRemoteBranch', { branch: base.slice('origin/'.length) }), {
          cause: err,
        });
      }
      throw new UserError(t('task.noBase', { base: base ?? 'HEAD' }), { cause: err });
    }
    await git(top, ['worktree', 'prune']).catch(() => '');
    mkdirSync(dirname(path), { recursive: true });
    await git(top, ['worktree', 'add', '--detach', path, baseCommit]);
    const ws: Workspace = { path, baseCommit };
    await ensureQuokkaGitExcluded(ws);
    return ws;
  });
}

/** True when a git worktree has uncommitted/untracked files or commits beyond `baseCommit`. */
export async function hasWorkspaceChanges(path: string, baseCommit?: string): Promise<boolean> {
  try {
    const dirty = await git(path, ['status', '--porcelain']);
    if (dirty.length > 0) return true;
    if (baseCommit) {
      const commits = await commitsSince(path, baseCommit);
      if (commits > 0) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Lazily attach a task branch to a detached worktree once changes or commits appear.
 * If the worktree is already on a named branch, returns it unchanged. Preserves working-tree edits
 * and commits made on detached HEAD.
 */
export async function ensureWorkspaceBranch(
  path: string,
  taskId: string,
  preferredBranch?: string,
): Promise<string> {
  const current = await git(path, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => '');
  if (current) return current;
  let branch = preferredBranch?.trim() || taskBranch(taskId);
  const exists = await git(path, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).then(
    () => true,
    () => false,
  );
  if (exists) branch = `${branch}-${taskId.slice(0, 6)}`;
  await git(path, ['checkout', '-b', branch]);
  return branch;
}

export async function prepareWorkspace(
  repository: string,
  path: string,
  taskId: string,
  base?: string,
  requestedBranch?: string,
): Promise<GitWorkspace> {
  const top = await repositoryTop(repository);
  const lockKey = await gitRepoLockKey(top);
  return withRepoLock(lockKey, async () => {
    let baseCommit: string;
    try {
      baseCommit = await git(top, ['rev-parse', '--verify', `${base ?? 'HEAD'}^{commit}`]);
    } catch (err) {
      if (base && base.startsWith('origin/') && base !== 'origin/HEAD') {
        throw new UserError(t('task.noRemoteBranch', { branch: base.slice('origin/'.length) }), {
          cause: err,
        });
      }
      throw new UserError(t('task.noBase', { base: base ?? 'HEAD' }), { cause: err });
    }
    let branch = requestedBranch?.trim() || taskBranch(taskId);
    if (requestedBranch?.trim()) {
      const exists = await git(top, [
        'rev-parse',
        '--verify',
        '--quiet',
        `refs/heads/${branch}`,
      ]).then(
        () => true,
        () => false,
      );
      if (exists) branch = `${branch}-${taskId.slice(0, 6)}`;
    }
    mkdirSync(dirname(path), { recursive: true });
    await git(top, ['worktree', 'add', '-b', branch, path, baseCommit]);
    const ws: GitWorkspace = { path, branch, baseCommit };
    await ensureQuokkaGitExcluded(ws);
    return ws;
  });
}

/**
 * A task's workspace again, for a task that runs again: its own branch when it is still there
 * (earlier work kept), otherwise a new branch from where it first started.
 */
export async function reopenWorkspace(
  repository: string,
  path: string,
  branch: string,
  baseCommit: string,
): Promise<GitWorkspace> {
  const top = await repositoryTop(repository);
  const lockKey = await gitRepoLockKey(top);
  return withRepoLock(lockKey, async () => {
    // A workspace folder removed by hand still has its worktree entry; drop such entries first.
    await git(top, ['worktree', 'prune']).catch(() => '');
    mkdirSync(dirname(path), { recursive: true });
    const kept = await git(top, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).then(
      () => true,
      () => false,
    );
    await git(
      top,
      kept
        ? ['worktree', 'add', path, branch]
        : ['worktree', 'add', '-b', branch, path, baseCommit],
    );
    const ws: GitWorkspace = { path, branch, baseCommit };
    await ensureQuokkaGitExcluded(ws);
    return ws;
  });
}

/**
 * Best-effort startup maintenance: prune stale git worktree administrative metadata inside every
 * cached repository under `reposDir` (`<reposDir>/<owner>/<repo>`) using `withRepoLock`.
 */
export async function pruneRepoWorktrees(reposDir: string): Promise<number> {
  if (!reposDir || !existsSync(reposDir)) return 0;
  let pruned = 0;
  const repoPaths: string[] = [];
  try {
    for (const ownerEntry of readdirSync(reposDir, { withFileTypes: true })) {
      if (!ownerEntry.isDirectory() || ownerEntry.name.startsWith('.')) continue;
      const ownerPath = join(reposDir, ownerEntry.name);
      if (existsSync(join(ownerPath, '.git')) || existsSync(join(ownerPath, 'HEAD'))) {
        repoPaths.push(ownerPath);
        continue;
      }
      for (const repoEntry of readdirSync(ownerPath, { withFileTypes: true })) {
        if (!repoEntry.isDirectory() || repoEntry.name.startsWith('.')) continue;
        const repoPath = join(ownerPath, repoEntry.name);
        if (existsSync(join(repoPath, '.git')) || existsSync(join(repoPath, 'HEAD'))) {
          repoPaths.push(repoPath);
        }
      }
    }
  } catch {
    return 0;
  }
  for (const repoPath of repoPaths) {
    try {
      const lockKey = await gitRepoLockKey(repoPath);
      await withRepoLock(lockKey, async () => {
        await git(repoPath, ['worktree', 'prune']);
      });
      pruned += 1;
    } catch {
      // Best-effort cleanup; skip unreadable or non-git directories.
    }
  }
  return pruned;
}

export const headCommit = (path: string) => git(path, ['rev-parse', 'HEAD']);

/** How many commits the task made on its branch. */
export async function commitsSince(path: string, baseCommit: string): Promise<number> {
  return Number(await git(path, ['rev-list', '--count', `${baseCommit}..HEAD`]));
}

/** The task's commits up to `head`, one line each, for the push card. */
export const commitLog = (path: string, baseCommit: string, head: string) =>
  git(path, ['log', '--format=%h %s', `${baseCommit}..${head}`]);

/**
 * What the push card says would change: only the commits up to `head`, since work not committed
 * is not pushed. Wide enough that git does not shorten the paths.
 */
export const pushStat = (path: string, baseCommit: string, head: string) =>
  git(path, [
    '-c',
    'core.quotePath=false',
    'diff',
    '--stat=400,340',
    '--stat-graph-width=40',
    `${baseCommit}..${head}`,
  ]).catch(() => '');

const PATCH_MAX = 120_000;
const UNTRACKED_MAX_FILES = 50;
const UNTRACKED_MAX_BYTES = 256 * 1024;

/** Build synthetic unified diff sections for untracked non-ignored files so newly created files appear before commit. */
async function untrackedDiff(
  root: string,
  budget: number,
): Promise<{ statLines: string[]; patch: string; truncated: boolean }> {
  const listed = await git(root, ['ls-files', '--others', '--exclude-standard', '-z']).catch(
    () => '',
  );
  if (!listed) return { statLines: [], patch: '', truncated: false };
  const base = resolve(root);
  const paths = listed
    .split('\0')
    .map((p) => p.trim())
    .filter(Boolean)
    .slice(0, UNTRACKED_MAX_FILES);
  const statLines: string[] = [];
  const chunks: string[] = [];
  let used = 0;
  let truncated = false;

  for (const rel of paths) {
    const clean = rel.replaceAll('\\', '/');
    const full = resolve(base, clean);
    if (!full.startsWith(base + sep)) continue;
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    if (st.size > UNTRACKED_MAX_BYTES) {
      statLines.push(` ${clean} | (untracked, ${st.size} bytes)`);
      truncated = true;
      continue;
    }
    let buf: Buffer;
    try {
      buf = readFileSync(full);
    } catch {
      continue;
    }
    const sample = buf.subarray(0, Math.min(buf.length, 4096));
    if (sample.includes(0)) {
      statLines.push(` ${clean} | Bin 0 -> ${st.size} bytes`);
      const binPatch = [
        `diff --git a/${clean} b/${clean}`,
        'new file mode 100644',
        `Binary files /dev/null and b/${clean} differ`,
      ].join('\n');
      if (used + binPatch.length + 1 <= budget) {
        chunks.push(binPatch);
        used += binPatch.length + 1;
      } else {
        truncated = true;
      }
      continue;
    }
    const text = buf.toString('utf8');
    const lines = text.length === 0 ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/);
    statLines.push(` ${clean} | ${lines.length} ${'+'.repeat(Math.min(lines.length, 20))}`);
    const header = [
      `diff --git a/${clean} b/${clean}`,
      'new file mode 100644',
      '--- /dev/null',
      `+++ b/${clean}`,
    ];
    if (lines.length > 0) {
      header.push(`@@ -0,0 +1,${lines.length} @@`);
      for (const l of lines) header.push(`+${l}`);
    }
    const filePatch = header.join('\n');
    if (used + filePatch.length + 1 <= budget) {
      chunks.push(filePatch);
      used += filePatch.length + 1;
    } else if (used < budget) {
      chunks.push(filePatch.slice(0, budget - used));
      used = budget;
      truncated = true;
      break;
    } else {
      truncated = true;
      break;
    }
  }
  return { statLines, patch: chunks.join('\n'), truncated };
}

/** List repository file paths changed since `baseCommit` (tracked + untracked, deduplicated). */
export async function listChangedWorkspaceFiles(
  path: string,
  baseCommit: string,
): Promise<string[]> {
  const [tracked, untracked] = await Promise.all([
    git(path, ['diff', '--name-only', '-z', baseCommit]).catch(() => ''),
    git(path, ['ls-files', '--others', '--exclude-standard', '-z']).catch(() => ''),
  ]);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of `${tracked}\0${untracked}`.split('\0')) {
    const clean = raw.replaceAll('\\', '/').trim();
    if (!clean || clean.startsWith('.quokka/') || clean === '.quokka' || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/** The task's diff since `baseCommit` (committed + uncommitted + untracked), cut if very large. */
export async function workspaceDiff(
  path: string,
  baseCommit: string,
  prefix = '',
): Promise<{ stat: string; patch: string; truncated?: boolean }> {
  const prefixes = prefix ? [`--src-prefix=a/${prefix}`, `--dst-prefix=b/${prefix}`] : [];
  const [stat, raw] = await Promise.all([
    git(path, ['diff', '--stat', baseCommit]).catch(() => ''),
    git(path, ['diff', ...prefixes, baseCommit]).catch(() => ''),
  ]);
  const remaining = Math.max(0, PATCH_MAX - raw.length);
  const extra = await untrackedDiff(path, remaining);
  const combinedStat = [stat, ...extra.statLines].filter(Boolean).join('\n');
  const combinedPatch = [raw, extra.patch].filter(Boolean).join('\n');
  if (combinedPatch.length > PATCH_MAX || extra.truncated) {
    return {
      stat: combinedStat,
      patch: combinedPatch.slice(0, PATCH_MAX),
      truncated: true,
    };
  }
  return { stat: combinedStat, patch: combinedPatch };
}

/**
 * The changes of a task on several repositories, one repository after another: the writable
 * ones that changed, each under its folder name, so paths read as they do in the task's folder.
 */
export async function reposDiff(
  folder: string,
  repos: readonly { dir: string; access: string; baseCommit?: string }[],
): Promise<{ stat: string; patch: string; truncated?: boolean }> {
  const stats: string[] = [];
  const patches: string[] = [];
  let truncated = false;
  for (const repo of repos) {
    if (repo.access !== 'write' || !repo.baseCommit) continue;
    const path = join(folder, repo.dir);
    if (!existsSync(path)) continue;
    const diff = await workspaceDiff(path, repo.baseCommit, `${repo.dir}/`);
    if (!diff.stat && !diff.patch) continue;
    stats.push(`${repo.dir}/\n${diff.stat}`);
    patches.push(diff.patch);
    truncated ||= diff.truncated === true;
  }
  const patch = patches.join('\n');
  if (patch.length > PATCH_MAX || truncated)
    return { stat: stats.join('\n\n'), patch: patch.slice(0, PATCH_MAX), truncated: true };
  return { stat: stats.join('\n\n'), patch };
}

/** Changed files of a task on several repositories, as paths in the task's folder. */
export async function listChangedReposFiles(
  folder: string,
  repos: readonly { dir: string; access: string; baseCommit?: string }[],
): Promise<string[]> {
  const out: string[] = [];
  for (const repo of repos) {
    if (repo.access !== 'write' || !repo.baseCommit) continue;
    const path = join(folder, repo.dir);
    if (!existsSync(path)) continue;
    for (const file of await listChangedWorkspaceFiles(path, repo.baseCommit))
      out.push(`${repo.dir}/${file}`);
  }
  return out;
}

export const remoteUrl = (path: string) =>
  git(path, ['remote', 'get-url', 'origin']).catch(() => undefined);

const REMOTE_REPO_SEGMENT = /^[a-zA-Z0-9._-]{1,100}$/;

/**
 * Extract `owner/name` from a hosted git remote URL (`https://`, `http://`, `ssh://`, `git://`, or
 * SCP-style `git@host:owner/name.git`). Returns undefined for local filesystem paths or `file://`.
 */
export function parseRemoteRepoName(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.startsWith('file://') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('.')
  )
    return undefined;
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return undefined;
  let pathPart: string | undefined;
  const scp = trimmed.match(/^(?:[^@\s/]+@)?([^:\s/]+):(.+)$/);
  if (scp && !trimmed.includes('://')) {
    pathPart = scp[2];
  } else {
    try {
      const parsed = new URL(trimmed);
      if (!parsed.hostname) return undefined;
      pathPart = parsed.pathname;
    } catch {
      return undefined;
    }
  }
  if (!pathPart) return undefined;
  const parts = pathPart.split('/').filter(Boolean);
  if (parts.length < 2) return undefined;
  const owner = parts[parts.length - 2]!;
  const rawName = parts[parts.length - 1]!;
  const name = rawName.toLowerCase().endsWith('.git') ? rawName.slice(0, -4) : rawName;
  if (
    owner === '.' ||
    owner === '..' ||
    name === '.' ||
    name === '..' ||
    !REMOTE_REPO_SEGMENT.test(owner) ||
    !REMOTE_REPO_SEGMENT.test(name)
  ) {
    return undefined;
  }
  return `${owner}/${name}`;
}

/** Resolve a local git checkout's `origin` remote URL to canonical `owner/name`, if hosted. */
export async function originRepoName(path: string): Promise<string | undefined> {
  return parseRemoteRepoName(await remoteUrl(path));
}

/**
 * Query `origin` for `refs/heads/<branch>` via `git ls-remote`.
 * Resolves to the remote commit SHA when the branch exists, or `null` when it does not exist on
 * `origin`. Rejects if `origin` cannot be queried.
 */
export async function remoteBranchCommit(path: string, branch: string): Promise<string | null> {
  const out = await git(path, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`]);
  if (!out) return null;
  for (const line of out.split(/\r?\n/)) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (sha && ref === `refs/heads/${branch}` && /^[0-9a-f]{40,64}$/i.test(sha)) {
      return sha;
    }
  }
  return null;
}

/**
 * The one refspec that pushes the task branch, following the repository's own `remote.origin.push`
 * configuration (such as Gerrit's `HEAD:refs/for/main`) so Quokka needs no knowledge of the git
 * host. Only a configured refspec whose source is `HEAD` or matches the task branch is used, with
 * any force marker dropped, so a wildcard configuration never pushes the checkout's other branches.
 * Without a matching one, the branch goes to the same name on `origin`.
 */
export async function pushRefspec(path: string, branch: string): Promise<string> {
  const ref = `refs/heads/${branch}`;
  const configured = await git(path, ['config', '--get-all', 'remote.origin.push']).catch(() => '');
  for (const line of configured.split(/\r?\n/)) {
    const spec = line.trim().replace(/^\+/, '');
    if (!spec || spec.startsWith('^')) continue;
    const colon = spec.indexOf(':');
    const src = colon < 0 ? spec : spec.slice(0, colon);
    const dst = colon < 0 ? spec : spec.slice(colon + 1);
    if (!dst) continue;
    if (src === 'HEAD') return `HEAD:${dst}`;
    const full = src.startsWith('refs/') ? src : `refs/heads/${src}`;
    const star = full.indexOf('*');
    if (star < 0) {
      if (full === ref) return `${ref}:${dst.startsWith('refs/') ? dst : `refs/heads/${dst}`}`;
      continue;
    }
    const [prefix, suffix] = [full.slice(0, star), full.slice(star + 1)];
    if (ref.length < prefix.length + suffix.length) continue;
    if (!ref.startsWith(prefix) || !ref.endsWith(suffix)) continue;
    const matched = ref.slice(prefix.length, ref.length - suffix.length);
    const dstStar = dst.indexOf('*');
    const target =
      dstStar < 0 ? dst : `${dst.slice(0, dstStar)}${matched}${dst.slice(dstStar + 1)}`;
    return `${ref}:${target.startsWith('refs/') ? target : `refs/heads/${target}`}`;
  }
  return `${ref}:${ref}`;
}

export const pushBranch = (path: string, refspec: string) =>
  git(path, ['push', '--porcelain', 'origin', refspec], 5 * 60_000);

const HOOK_FILES_MAX = 200;

/**
 * A fingerprint of what a push from this workspace depends on besides its commits: the effective
 * git configuration (push URL and refspecs, credential helpers, SSH command, hooks path and the
 * rest) and the hook scripts. A worktree shares its `.git` with the checkout it came from and
 * workers can write there, so this is recorded when the task's workspace is made and checked
 * again before pushing. Settings of the checkout's other branches are left out, so the user
 * working in their own checkout does not change it.
 */
export async function pushFingerprint(path: string, branch: string): Promise<string> {
  const hash = createHash('sha256');
  const config = await git(path, ['config', '--list', '--show-scope']).catch(() => '');
  const own = `branch.${branch.toLowerCase()}.`;
  for (const line of config.split(/\r?\n/)) {
    const key = line
      .replace(/^\S+\s+/, '')
      .split('=', 1)[0]!
      .toLowerCase();
    if (key.startsWith('branch.') && !key.startsWith(own)) continue;
    hash.update(`config\0${line}\0`);
  }
  const url = await git(path, ['remote', 'get-url', '--push', 'origin']).catch(() => '');
  hash.update(`url\0${url}\0`);
  const hooks = await git(path, [
    'rev-parse',
    '--path-format=absolute',
    '--git-path',
    'hooks',
  ]).catch(() => '');
  hash.update(`hooks\0${hooks}\0`);
  if (hooks && existsSync(hooks)) {
    const files: string[] = [];
    const seen = new Set<string>();
    let truncated = false;
    const walk = (dir: string, depth: number) => {
      if (depth > 3) {
        truncated = true;
        return;
      }
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (files.length >= HOOK_FILES_MAX) {
          truncated = true;
          return;
        }
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full, depth + 1);
        else {
          files.push(full);
          seen.add(full);
        }
      }
    };
    walk(hooks, 0);
    // Always include push-relevant git hooks even when `HOOK_FILES_MAX` is reached by dummy files.
    for (const critical of ['pre-push', 'reference-transaction', 'update', 'pre-receive']) {
      const candidate = join(hooks, critical);
      if (!seen.has(candidate) && existsSync(candidate)) {
        files.push(candidate);
        seen.add(candidate);
      }
    }
    hash.update(`hooks_truncated\0${truncated ? '1' : '0'}\0`);
    for (const file of files) {
      hash.update(`hook\0${relative(hooks, file)}\0`);
      try {
        const st = lstatSync(file);
        if (st.isSymbolicLink()) {
          // Hash BOTH the resolved target path and its target file bytes so mutating a symlink's
          // target voids the push card.
          const target = realpathSync(file);
          hash.update(`link\0${target}\0`);
          hash.update(readFileSync(target));
        } else {
          hash.update(readFileSync(file));
        }
        hash.update(`\0${st.mode}\0`);
      } catch {
        hash.update('unreadable\0');
      }
    }
  }
  return hash.digest('hex');
}

const SKIP_DIRS = new Set(['.git', '.quokka', 'node_modules', '.next', 'dist', 'build', '.cache']);
const MAX_FILES = 100;
const FILE_PREVIEW_MAX = 80_000;

/** List user-facing files saved inside a workspace (skipping git and dependency folders). */
export function listWorkspaceFiles(root: string): TaskFile[] {
  const out: TaskFile[] = [];
  const base = resolve(root);
  const walk = (dir: string, depth: number) => {
    if (depth > 5 || out.length >= MAX_FILES) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= MAX_FILES) break;
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full, depth + 1);
      } else if (entry.isFile()) {
        try {
          const st = statSync(full);
          out.push({ path: relative(base, full).replaceAll('\\', '/'), size: st.size });
        } catch {
          // Ignore transient files disappearing while listing.
        }
      }
    }
  };
  walk(base, 0);
  return out;
}

/** Folders no one would miss: git's and Quokka's own records, installed packages and caches. */
const NOT_OUTPUT_DIRS = new Set(['.git', '.quokka', 'node_modules', '.next', '.cache']);

export interface WorkspaceOutput {
  /** Path inside the workspace, with forward slashes. */
  path: string;
  file: string;
  size: number;
  mode: number;
  mtime: Date;
  listed: FileId;
}

/**
 * Every file a task left in its workspace. Unlike `listWorkspaceFiles`, which picks what to show,
 * nothing is cut off here: build output, deep folders and long lists all count. Links are left out.
 */
export function workspaceOutputs(root: string): WorkspaceOutput[] {
  const out: WorkspaceOutput[] = [];
  const base = resolve(root);
  const walk = (dir: string) => {
    const entries = readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!NOT_OUTPUT_DIRS.has(entry.name)) walk(full);
      } else if (entry.isFile() && entry.name !== '.DS_Store') {
        const st = lstatSync(full, { bigint: true });
        if (!st.isFile()) continue;
        out.push({
          path: relative(base, full).replaceAll('\\', '/'),
          file: full,
          size: Number(st.size),
          mode: Number(st.mode) & 0o777,
          mtime: st.mtime,
          listed: st,
        });
      }
    }
  };
  walk(base);
  return out;
}

/**
 * Whether removing this folder would lose something a task made. `except` names entries directly in
 * it that are looked after elsewhere. A folder that cannot be read counts as holding something.
 */
export function hasWorkspaceOutputs(
  root: string,
  except: ReadonlySet<string> = new Set(),
): boolean {
  const any = (dir: string, top: boolean): boolean =>
    readdirSync(dir, { withFileTypes: true }).some((entry) => {
      if (top && except.has(entry.name)) return false;
      if (entry.isDirectory())
        return !NOT_OUTPUT_DIRS.has(entry.name) && any(join(dir, entry.name), false);
      return entry.name !== '.DS_Store';
    });
  try {
    return any(resolve(root), true);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT' || existsSync(root);
  }
}

/** A task title as a folder name every system accepts. */
export function archiveName(title: string): string {
  const name = [...title.replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ')]
    .slice(0, 60)
    .join('')
    .replace(/^[. ]+|[. ]+$/g, '');
  return name || 'quokka';
}

/**
 * What to pack when the user takes a task's whole folder. Only for a task without a repository in a
 * folder Quokka made for it: a repository has git, and the user's own folder is already theirs.
 */
export function standaloneArchive(task: {
  id: string;
  title: string;
  workspace?: string | undefined;
  repositoryPath?: string | undefined;
  repos?: readonly unknown[] | undefined;
}): TarMember[] | undefined {
  const root = task.workspace;
  if (!root || task.repositoryPath || task.repos?.length) return undefined;
  if (basename(root) !== task.id || basename(dirname(root)) !== 'workspaces') return undefined;
  if (!existsSync(root)) return undefined;
  const folder = archiveName(task.title);
  const members = workspaceOutputs(root).map(({ path, ...rest }) => ({
    ...rest,
    name: `${folder}/${path}`,
  }));
  return members.length > 0 ? members : undefined;
}

/** Resolve a workspace-relative path safely, rejecting traversal, `.git`/`.quokka`, and symlink escapes. */
function resolveSafeWorkspaceFile(
  root: string,
  relPath: string,
): { realFull: string; relNorm: string; size: number } {
  const clean = relPath.replaceAll('\\', '/').trim();
  if (!clean || clean.startsWith('/') || clean.includes('\0') || clean.split('/').includes('..'))
    throw new UserError(t('task.filesBadPath'));
  const base = resolve(root);
  const full = resolve(base, clean);
  if (full !== base && !full.startsWith(base + sep)) throw new UserError(t('task.filesBadPath'));
  const relNorm = relative(base, full).replaceAll('\\', '/');
  const firstSeg = (relNorm.split('/')[0] ?? '').toLowerCase().replace(/(?:::\$data|[. ])+$/g, '');
  if (firstSeg === '.git' || firstSeg === '.quokka') throw new UserError(t('task.filesBadPath'));
  let lst;
  try {
    lst = lstatSync(full);
  } catch {
    throw new UserError(t('task.filesNotFound'));
  }
  if (lst.isSymbolicLink() || !lst.isFile()) throw new UserError(t('task.filesNotFound'));
  let realBase: string;
  let realFull: string;
  try {
    realBase = realpathSync(base);
    realFull = realpathSync(full);
  } catch {
    throw new UserError(t('task.filesNotFound'));
  }
  if (!realFull.startsWith(realBase + sep)) throw new UserError(t('task.filesBadPath'));
  return { realFull, relNorm, size: lst.size };
}

/** Read a text preview of one workspace file, rejecting traversal, symlinks, and binary files. */
export function readWorkspaceFile(root: string, relPath: string): TaskFileContent {
  const { realFull, relNorm, size } = resolveSafeWorkspaceFile(root, relPath);
  const buf = readFileSync(realFull);
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  if (sample.includes(0)) throw new UserError(t('task.filesBinary'));
  const text = buf.toString('utf8');
  if (text.length > FILE_PREVIEW_MAX) {
    return {
      path: relNorm,
      size,
      content: text.slice(0, FILE_PREVIEW_MAX),
      truncated: true,
    };
  }
  return {
    path: relNorm,
    size,
    content: text,
  };
}

export interface WorkspaceDownloadFile {
  path: string;
  filename: string;
  bytes: Buffer;
  mimeType: string;
}

/** Read raw bytes of a workspace file for safe attachment download (supports binary & text). */
export function readWorkspaceFileRaw(root: string, relPath: string): WorkspaceDownloadFile {
  const { realFull, relNorm, size } = resolveSafeWorkspaceFile(root, relPath);
  if (size > DOWNLOAD_MAX_BYTES) throw new UserError(t('task.filesTooLarge'));
  const bytes = readFileSync(realFull);
  const ext = extname(realFull).toLowerCase();
  const mimeType = EXT_TO_DOWNLOAD_MIME[ext] ?? 'application/octet-stream';
  return {
    path: relNorm,
    filename: basename(realFull),
    bytes,
    mimeType,
  };
}

export interface WorkspaceImageFile {
  path: string;
  filename: string;
  bytes: Buffer;
  mimeType: ImageMimeType;
  width?: number;
  height?: number;
}

const RASTER_EXT_SET = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const MAX_COLLECTED_TURN_IMAGES = 8;

/**
 * Read a verified raster image (PNG, JPEG, WebP, or GIF) from a task workspace for safe inline
 * rendering. Rejects path traversal, symlinks, `.git`/`.quokka`, SVG/HTML, and oversized files.
 */
export function readWorkspaceImage(root: string, relPath: string): WorkspaceImageFile {
  const { realFull, relNorm, size } = resolveSafeWorkspaceFile(root, relPath);
  if (size === 0) throw new UserError(t('assistant.badAttachment'));
  if (size > ATTACHMENT_MAX_BYTES) throw new UserError(t('assistant.attachmentTooBig'));
  const ext = extname(realFull).toLowerCase();
  if (!RASTER_EXT_SET.has(ext)) throw new UserError(t('assistant.badAttachment'));
  const bytes = readFileSync(realFull);
  const info = inspectImage(bytes);
  if (!info) throw new UserError(t('assistant.badAttachment'));
  return {
    path: relNorm,
    filename: basename(realFull),
    bytes,
    mimeType: info.mimeType,
    ...(info.width === undefined ? {} : { width: info.width }),
    ...(info.height === undefined ? {} : { height: info.height }),
  };
}

export interface WorkspaceImageStamp {
  mtimeMs: number;
  size: number;
}

/** Snapshot raster image files currently in a task workspace before a turn begins. */
export function snapshotWorkspaceImages(root: string): Map<string, WorkspaceImageStamp> {
  const out = new Map<string, WorkspaceImageStamp>();
  if (!root || !existsSync(root)) return out;
  const base = resolve(root);
  const walk = (dir: string, depth: number) => {
    if (depth > 5 || out.size >= MAX_FILES) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.size >= MAX_FILES) break;
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full, depth + 1);
      } else if (entry.isFile()) {
        const ext = extname(entry.name).toLowerCase();
        if (!RASTER_EXT_SET.has(ext)) continue;
        try {
          const st = statSync(full);
          const rel = relative(base, full).replaceAll('\\', '/');
          out.set(rel, { mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          // Ignore transient files disappearing while walking.
        }
      }
    }
  };
  walk(base, 0);
  return out;
}

/**
 * Collect newly created or modified verified raster images produced during a worker turn.
 * `excludePaths` omits workspace paths already rendered inline via Markdown in the turn's reply.
 */
export function collectNewWorkspaceImages(
  root: string,
  before: ReadonlyMap<string, WorkspaceImageStamp>,
  excludePaths: ReadonlySet<string> = new Set(),
  maxCount = MAX_COLLECTED_TURN_IMAGES,
): TaskOutputImage[] {
  if (!root || !existsSync(root)) return [];
  const after = snapshotWorkspaceImages(root);
  const candidates: { path: string; mtimeMs: number }[] = [];
  for (const [relPath, stamp] of after) {
    if (excludePaths.has(relPath)) continue;
    const prev = before.get(relPath);
    if (prev && prev.size === stamp.size && Math.abs(prev.mtimeMs - stamp.mtimeMs) < 1) continue;
    candidates.push({ path: relPath, mtimeMs: stamp.mtimeMs });
  }
  candidates.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
  const out: TaskOutputImage[] = [];
  for (const item of candidates) {
    if (out.length >= maxCount) break;
    try {
      const img = readWorkspaceImage(root, item.path);
      out.push({
        path: img.path,
        mimeType: img.mimeType,
        bytes: img.bytes.length,
        ...(img.width === undefined ? {} : { width: img.width }),
        ...(img.height === undefined ? {} : { height: img.height }),
      });
    } catch {
      // Skip corrupt, oversized, or non-raster files.
    }
  }
  return out;
}

/**
 * Rewrite Markdown image links pointing to absolute host paths or `file://` URLs inside
 * `workspacePath` into clean workspace-relative paths so they never leak host paths and render
 * cleanly across desktop, web, and mobile.
 */
export function rewriteWorkspaceMarkdownImagePaths(text: string, workspacePath: string): string {
  if (!text || !workspacePath || !text.includes('![')) return text;
  const resolvedBase = resolve(workspacePath);
  let realBase: string;
  try {
    realBase = realpathSync(resolvedBase);
  } catch {
    realBase = resolvedBase;
  }
  const baseCandidates = [...new Set([realBase, resolvedBase])].map((b) => {
    const norm = b.replaceAll('\\', '/').replace(/\/+$/, '');
    return { norm, lower: process.platform === 'win32' ? norm.toLowerCase() : norm };
  });

  return text.replace(
    /!\[((?:\\.|[^\]\\])*)\]\((<[^>]+>|[^)\s]+)([^)]*)\)/g,
    (match, alt: string, rawDest: string, tail: string) => {
      const wrapped = rawDest.startsWith('<') && rawDest.endsWith('>');
      const inner = wrapped ? rawDest.slice(1, -1).trim() : rawDest.trim();
      let candidate = inner;
      if (/^file:\/\//i.test(candidate)) {
        try {
          candidate = decodeURIComponent(new URL(candidate).pathname);
          if (process.platform === 'win32' && /^\/[a-zA-Z]:\//.test(candidate)) {
            candidate = candidate.slice(1);
          }
        } catch {
          return match;
        }
      }
      const norm = candidate.replaceAll('\\', '/');
      const isAbs = norm.startsWith('/') || /^[a-zA-Z]:\//.test(norm);
      if (!isAbs) return match;
      const cmp = process.platform === 'win32' ? norm.toLowerCase() : norm;
      const matchedBase = baseCandidates.find((b) => cmp.startsWith(`${b.lower}/`));
      if (!matchedBase) return match;
      const rel = norm.slice(matchedBase.norm.length + 1);
      if (!rel || rel.split('/').includes('..')) return match;
      const firstSeg = (rel.split('/')[0] ?? '').toLowerCase();
      if (firstSeg === '.git' || firstSeg === '.quokka') return match;
      const ext = extname(rel).toLowerCase();
      if (!RASTER_EXT_SET.has(ext)) return match;
      const formatted = rel.includes(' ') ? `<${rel}>` : rel;
      return `![${alt}](${formatted}${tail})`;
    },
  );
}

/**
 * Extract normalized workspace-relative raster image paths already embedded in Markdown prose
 * (outside fenced/inline code blocks), so auto-collected `outputImages` skip duplicates.
 */
export function extractWorkspaceMarkdownImagePaths(markdown: string): Set<string> {
  const out = new Set<string>();
  if (!markdown || !markdown.includes('![')) return out;
  const stripped = markdown
    .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm, '')
    .replace(/`+[^`\n]*`+/g, '');
  const re = /!\[(?:\\.|[^\]\\])*\]\((<[^>]+>|[^)\s]+)[^)]*\)/g;
  for (const m of stripped.matchAll(re)) {
    const raw = m[1] ?? '';
    let dest = raw.startsWith('<') && raw.endsWith('>') ? raw.slice(1, -1).trim() : raw.trim();
    if (!dest || dest.startsWith('//') || /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(dest)) continue;
    const taskImgMatch = /^(?:\/api)?\/tasks\/[\w-]{1,64}\/image\?(.+)$/.exec(dest);
    if (taskImgMatch?.[1]) {
      dest = new URLSearchParams(taskImgMatch[1]).get('path') ?? '';
    }
    const qIdx = dest.search(/[?#]/);
    if (qIdx >= 0) dest = dest.slice(0, qIdx);
    try {
      dest = decodeURIComponent(dest);
    } catch {
      // Keep raw if not percent-encoded.
    }
    dest = dest.replaceAll('\\', '/').trim();
    while (dest.startsWith('./')) dest = dest.slice(2);
    const segments = dest.split('/').filter((s) => s.length > 0 && s !== '.');
    if (segments.length === 0 || segments.includes('..')) continue;
    const first = (segments[0] ?? '').toLowerCase();
    if (first === '.git' || first === '.quokka') continue;
    const rel = segments.join('/');
    if (RASTER_EXT_SET.has(extname(rel).toLowerCase())) out.add(rel);
  }
  return out;
}

/** First-party API URL for serving a verified raster image from a task's workspace. */
export function taskOutputImageUrl(taskId: string, relPath: string): string {
  return `/api/tasks/${encodeURIComponent(taskId)}/image?path=${encodeURIComponent(relPath)}`;
}

/**
 * Rewrite workspace-relative raster Markdown image links (`![alt](plots/rev.png)`) into first-party
 * task image API URLs (`![alt](/api/tasks/<taskId>/image?path=plots%2Frev.png)`) outside code
 * blocks so they render in Conversation where there is no implicit `taskId` context.
 */
export function rewriteWorkspaceMarkdownImagesToTaskUrls(
  markdown: string,
  taskId: string,
  options: { verifyInWorkspace?: string } = {},
): string {
  if (!markdown || !taskId || !markdown.includes('![')) return markdown;
  const codePlaceholders: string[] = [];
  const stash = (match: string): string => {
    const idx = codePlaceholders.push(match) - 1;
    return `\x00QK_CODE_${idx}\x00`;
  };
  let protectedText = markdown.replace(
    /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm,
    stash,
  );
  protectedText = protectedText.replace(/`+[^`\n]*`+/g, stash);

  const rewritten = protectedText.replace(
    /!\[((?:\\.|[^\]\\])*)\]\((<[^>]+>|[^)\s]+)([^)]*)\)/g,
    (match, alt: string, rawDest: string, tail: string) => {
      const wrapped = rawDest.startsWith('<') && rawDest.endsWith('>');
      const inner = wrapped ? rawDest.slice(1, -1).trim() : rawDest.trim();
      if (!inner || inner.startsWith('//') || inner.startsWith('/')) return match;
      if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(inner)) return match;
      const qIdx = inner.search(/[?#]/);
      let pathPart = qIdx >= 0 ? inner.slice(0, qIdx) : inner;
      try {
        pathPart = decodeURIComponent(pathPart);
      } catch {
        // Keep raw if not percent-encoded.
      }
      pathPart = pathPart.replaceAll('\\', '/').trim();
      while (pathPart.startsWith('./')) pathPart = pathPart.slice(2);
      const segments = pathPart.split('/').filter((s) => s.length > 0 && s !== '.');
      if (segments.length === 0 || segments.includes('..')) return match;
      const first = (segments[0] ?? '').toLowerCase();
      if (first === '.git' || first === '.quokka') return match;
      const rel = segments.join('/');
      if (!RASTER_EXT_SET.has(extname(rel).toLowerCase())) return match;
      if (options.verifyInWorkspace) {
        try {
          readWorkspaceImage(options.verifyInWorkspace, rel);
        } catch {
          return match;
        }
      }
      return `![${alt}](${taskOutputImageUrl(taskId, rel)}${tail})`;
    },
  );

  return rewritten.replace(
    /\x00QK_CODE_(\d+)\x00/g,
    (_m, idx: string) => codePlaceholders[Number(idx)] ?? '',
  );
}

/**
 * Collect all verified raster images produced by a task turn for Conversation cards, assistant
 * context, and channels: includes both Markdown-embedded workspace images and auto-collected
 * unreferenced workspace images, deduplicated by path and capped at `maxCount`.
 */
export function collectTaskCardImages(
  workspacePath: string,
  markdown: string,
  extraImages: readonly TaskOutputImage[] = [],
  maxCount = 8,
): TaskOutputImage[] {
  const out: TaskOutputImage[] = [];
  const seen = new Set<string>();
  const add = (img: TaskOutputImage) => {
    if (out.length >= maxCount || seen.has(img.path)) return;
    seen.add(img.path);
    out.push(img);
  };
  if (workspacePath && markdown) {
    for (const rel of extractWorkspaceMarkdownImagePaths(markdown)) {
      if (out.length >= maxCount) break;
      if (seen.has(rel)) continue;
      try {
        const img = readWorkspaceImage(workspacePath, rel);
        add({
          path: img.path,
          mimeType: img.mimeType,
          bytes: img.bytes.length,
          ...(img.width === undefined ? {} : { width: img.width }),
          ...(img.height === undefined ? {} : { height: img.height }),
        });
      } catch {
        // Skip missing, non-raster, or unreadable files.
      }
    }
  }
  for (const img of extraImages) add(img);
  return out;
}
