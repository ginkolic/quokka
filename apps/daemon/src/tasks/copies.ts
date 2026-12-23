// Agents that work at the same time on one task (PRODUCT 3.2). Each gets its own copy of the task's
// workspace, so none writes over another and no CLI has to be held to read-only. When one is done,
// what it changed is kept beside the task's workspace instead of being merged: as a patch for a
// repository, as a folder of its files otherwise. Whoever comes next, agent or user, decides.
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { git, type Workspace } from './workspace.ts';

export interface WorkspaceCopy extends Workspace {
  /** The files as they were when the copy was made, for a repository. */
  baseTree?: string;
}

/** What one agent changed in its copy. */
export interface KeptChanges {
  files: number;
  /** Where they are, relative to the task's workspace. */
  path: string;
  /** Workspace-relative file paths modified or created in the copy. */
  touchedFiles: string[];
  /** New places of the files it wrote, for a workspace that is not a repository. */
  moved: Map<string, string>;
}

const CONTEXT = '.quokka/context';
const notePath = (workspace: string, idx: number) =>
  join(workspace, CONTEXT, `agent-${idx + 1}-changes.txt`);

export const copiesFolder = (workspaces: string, taskId: string) =>
  join(workspaces, `${taskId}.copies`);

/** The state of a worktree's files, committed or not, as a git tree. Its own index stays as it is. */
async function snapshotTree(path: string): Promise<string> {
  const index = join(
    await git(path, ['rev-parse', '--absolute-git-dir']),
    `quokka-index-${randomUUID()}`,
  );
  const env = { GIT_INDEX_FILE: index };
  try {
    await git(path, ['read-tree', 'HEAD'], undefined, env);
    await git(path, ['add', '-A'], 5 * 60_000, env);
    return await git(path, ['write-tree'], undefined, env);
  } finally {
    rmSync(index, { force: true });
  }
}

/** Remove one agent's copy. */
export async function removeCopy(workspace: Workspace, path: string): Promise<void> {
  if (workspace.baseCommit && existsSync(path))
    await git(workspace.path, ['worktree', 'remove', '--force', path]).catch(() => '');
  rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  if (workspace.baseCommit) await git(workspace.path, ['worktree', 'prune']).catch(() => '');
}

/** Copy a task's workspace as it is now, uncommitted changes included. */
export async function copyWorkspace(workspace: Workspace, path: string): Promise<WorkspaceCopy> {
  await removeCopy(workspace, path);
  mkdirSync(dirname(path), { recursive: true });
  if (!workspace.baseCommit) {
    cpSync(workspace.path, path, { recursive: true, verbatimSymlinks: true });
    return { path };
  }
  const head = await git(workspace.path, ['rev-parse', 'HEAD']);
  const baseTree = await snapshotTree(workspace.path);
  const clean = baseTree === (await git(workspace.path, ['rev-parse', 'HEAD^{tree}']));
  const from = clean
    ? head
    : await git(workspace.path, [
        '-c',
        'user.name=Quokka',
        '-c',
        'user.email=quokka@localhost',
        'commit-tree',
        baseTree,
        '-p',
        head,
        '-m',
        'workspace copy',
      ]);
  await git(workspace.path, ['worktree', 'add', '--detach', path, from], 5 * 60_000);
  // What was not committed is not committed in the copy either.
  if (!clean) await git(path, ['reset', '--quiet', head]);
  const extras = join(workspace.path, '.quokka');
  if (existsSync(extras)) cpSync(extras, join(path, '.quokka'), { recursive: true });
  return { path, baseCommit: workspace.baseCommit, baseTree };
}

/** Regular files under a folder, relative to it. Links are left out: they can point anywhere. */
function filesIn(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
    .filter((rel) => rel.split(sep)[0] !== '.quokka');
}

function sameFile(a: string, b: string): boolean {
  if (!existsSync(b) || !statSync(b).isFile() || statSync(a).size !== statSync(b).size)
    return false;
  return readFileSync(a).equals(readFileSync(b));
}

/** Keep what an agent changed in its copy, or nothing when it only read and wrote a reply. */
export async function keepChanges(
  workspace: Workspace,
  copy: WorkspaceCopy,
  idx: number,
  runtime: string,
): Promise<KeptChanges | undefined> {
  let kept: KeptChanges;
  if (copy.baseTree) {
    const tree = await snapshotTree(copy.path);
    if (tree === copy.baseTree) return undefined;
    const names = await git(copy.path, ['diff', '--name-only', copy.baseTree, tree]);
    const path = `${CONTEXT}/agent-${idx + 1}.patch`;
    mkdirSync(join(workspace.path, CONTEXT), { recursive: true });
    // Written by git itself, so a large or binary patch is never cut.
    await git(copy.path, [
      'diff',
      '--binary',
      '--no-color',
      `--output=${join(workspace.path, path)}`,
      copy.baseTree,
      tree,
    ]);
    const fileList = names
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    kept = { files: fileList.length, path, touchedFiles: fileList, moved: new Map() };
  } else {
    const changed = filesIn(copy.path).filter(
      (rel) => !sameFile(join(copy.path, rel), join(workspace.path, rel)),
    );
    if (changed.length === 0) return undefined;
    let folder = runtime;
    for (let n = 2; existsSync(join(workspace.path, folder)); n++) folder = `${runtime}-${n}`;
    const moved = new Map<string, string>();
    const touchedFiles: string[] = [];
    for (const rel of changed) {
      const to = join(workspace.path, folder, rel);
      mkdirSync(dirname(to), { recursive: true });
      cpSync(join(copy.path, rel), to);
      const norm = rel.replaceAll(sep, '/');
      touchedFiles.push(norm);
      moved.set(norm, `${folder}/${norm}`);
    }
    kept = { files: changed.length, path: `${folder}/`, touchedFiles, moved };
  }
  mkdirSync(join(workspace.path, CONTEXT), { recursive: true });
  writeFileSync(
    notePath(workspace.path, idx),
    copy.baseTree
      ? `It changed ${kept.files} file(s) in its own copy. They are not in this workspace. The patch is at ${kept.path}; apply it with \`git apply\` only if your part calls for it.`
      : `It wrote or changed ${kept.files} file(s). They are in ${kept.path}.`,
    { mode: 0o600 },
  );
  return kept;
}

/** What to tell a later agent about the files an earlier one changed in its own copy. */
export function changesNote(workspace: string, idx: number): string | undefined {
  try {
    return readFileSync(notePath(workspace, idx), 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Matches text as it is or with any of its characters percent-encoded, as links have them. */
const plainOrEncoded = (text: string) =>
  [...text]
    .map((char) => {
      if (/[\w-]/.test(char)) return char;
      const encoded = [...Buffer.from(char)]
        .map((byte) => `%${byte.toString(16).padStart(2, '0')}`)
        .join('')
        .replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`);
      return `(?:${char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|${encoded})`;
    })
    .join('');

/** Matches a folder however an agent may write it: as a path, a `file://` link, with `/` or `\`. */
function folderPattern(folder: string): string {
  const real = existsSync(folder) ? realpathSync(folder) : folder;
  const spellings = [...new Set([folder, real])].map((path) =>
    path.split(/[\\/]/).map(plainOrEncoded).join('[\\\\/]'),
  );
  // A Windows path has one more slash in a link: file:///C:/...
  return `(?:file://)?${sep === '\\' ? '/?' : ''}(?:${spellings.join('|')})(?![\\w-])`;
}

/**
 * An agent's words with the files named where they are once its copy is gone: relative to the task's
 * workspace, and in the agent's own folder for those kept there.
 */
export function leaveCopy(
  text: string,
  copy: string,
  kept: Pick<KeptChanges, 'path' | 'moved'> | undefined,
): string {
  const moved = kept?.moved ?? new Map<string, string>();
  const linked = text.replace(/\]\((?:\.\/)?([^)\s]+)/g, (match, path: string) => {
    const to = moved.get(path);
    return to ? `](${to}` : match;
  });
  const named = new RegExp(
    `${folderPattern(copy)}((?:[\\\\/][^\\s\`"'<>()\\[\\]，。；：、（）「」]*)?)`,
    sep === '\\' ? 'gi' : 'g',
  );
  return linked.replace(named, (_match, rest: string) => {
    const rel = rest.replaceAll('\\', '/').replace(/^\/+/, '');
    let file = rel.replace(/[:#].*$/, '').replace(/[.,;!?]+$/, '');
    try {
      file = decodeURIComponent(file);
    } catch {
      // Not an encoded path.
    }
    // Also a folder of such files, or the start of a name with a space in it.
    const inOwnFolder = [...moved.keys()].some((path) => path.startsWith(file));
    return (inOwnFolder ? kept!.path : '') + rel || '.';
  });
}
