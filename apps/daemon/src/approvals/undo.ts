// Reversible undo handlers for auto-allowed audit entries (Issue #109).
// Confirm-floor actions (sends-as-user, money, public, irreversible, or explicit confirmFloor)
// can never be undone from the record.
// Workspace-internal writes are never offered for undo either: changes stay inside the task so
// the user can ask the task to revise them without clobbering earlier or later edits.
import { existsSync } from 'node:fs';
import type { RepoProvider } from '@quokka/plugin-sdk';
import type { EffectKind } from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { AuditRow, Ledger } from '../platform/ledger.ts';
import { UserError } from '../shared/errors.ts';
import { redact } from '../shared/redact.ts';
import { git, remoteBranchCommit } from '../tasks/workspace.ts';
import type { Operation } from './gate.ts';

export type AuditUndoSpec = GitUndoSpec | MemoryUndoSpec;

/** Take back a memory save: the version before it, or nothing, is current again. */
export interface MemoryUndoSpec {
  kind: 'memory.restore';
  nodeId: string;
  /** What was saved; undo refuses once the entry says something else. */
  digest: string;
  previousId?: string;
}

export type GitUndoSpec = {
  kind: 'git.delete_remote_branch';
  taskId: string;
  branch: string;
  /** The commit SHA pushed by this step; undo refuses if the remote branch moved. */
  commit: string;
  /** True only when `git ls-remote` confirmed the remote branch did not exist before pushing. */
  createdBranch: boolean;
};

const FLOOR_EFFECTS: readonly EffectKind[] = ['sends-as-user', 'money', 'public', 'irreversible'];
const ASSISTANT_EXTERNAL_EFFECTS: readonly EffectKind[] = [
  'external-write',
  'sends-as-user',
  'money',
  'public',
  'irreversible',
];

function isConfirmFloorRow(row: {
  confirmFloor?: boolean;
  effect: EffectKind;
  actor: string;
}): boolean {
  return (
    row.confirmFloor === true ||
    FLOOR_EFFECTS.includes(row.effect) ||
    (row.actor === 'assistant' && ASSISTANT_EXTERNAL_EFFECTS.includes(row.effect))
  );
}

function isWorkspaceWriteRow(row: AuditRow): boolean {
  if (row.effect !== 'local-write') return false;
  if (row.reason === 'workspace') return true;
  if (row.reason === undefined && row.decidedBy === 'mode' && row.actor.startsWith('worker:')) {
    return true;
  }
  return (row.undoSpec as { kind?: string } | undefined)?.kind === 'workspace.restore_file';
}

function safeBranchName(branch: string): boolean {
  return (
    branch.length > 0 &&
    branch.length <= 200 &&
    !branch.startsWith('-') &&
    !/[\s\0~^:?*[\\\x00-\x1f]/.test(branch) &&
    !branch.includes('..')
  );
}

function safeCommitSha(commit: string | undefined): commit is string {
  return typeof commit === 'string' && /^[0-9a-f]{40,64}$/i.test(commit);
}

/**
 * Derive a concrete reversible undo specification from an operation before it runs.
 * Returns undefined for confirm-floor actions, non-reversible actions, workspace writes, or
 * operations whose undo spec must be verified at execution time (such as `git.push` checking
 * `git ls-remote` before pushing).
 */
export function deriveUndoSpec(
  op: Operation,
  _ledger: Ledger,
  isFloor: boolean,
): AuditUndoSpec | undefined {
  if (isFloor || !op.reversible) return undefined;
  if (op.undo) return op.undo;
  return undefined;
}

export interface UndoAssessment {
  canUndo: boolean;
  reason?: string;
}

/** Determine whether an audit row can currently be undone, and the plain-word reason when not. */
export function assessAuditUndo(
  row: AuditRow,
  ledger: Ledger,
  alreadyUndone: boolean,
): UndoAssessment {
  if (isConfirmFloorRow(row)) {
    return { canUndo: false, reason: t('audit.undo.confirmFloor') };
  }
  if (alreadyUndone) {
    return { canUndo: false, reason: t('audit.undo.alreadyUndone') };
  }
  if (row.decision !== 'allowed' || row.decidedBy === 'user') {
    return { canUndo: false, reason: t('audit.undo.notAutoAllowed') };
  }
  if (row.outcome === 'failed') {
    return { canUndo: false, reason: t('audit.undo.failedStep') };
  }
  if (row.effect === 'read-only') {
    return { canUndo: false, reason: t('audit.undo.readOnly') };
  }
  if (isWorkspaceWriteRow(row)) {
    return { canUndo: false, reason: t('audit.undo.workspaceWrite') };
  }
  if (!row.reversible) {
    return { canUndo: false, reason: t('audit.undo.notSupported') };
  }
  const spec = row.undoSpec;
  if (!spec) {
    if (row.tool === 'git.push') {
      return { canUndo: false, reason: t('audit.undo.gitBranchNotCreated') };
    }
    return { canUndo: false, reason: t('audit.undo.notSupported') };
  }
  if (spec.kind === 'git.delete_remote_branch') {
    if (spec.createdBranch !== true) {
      return { canUndo: false, reason: t('audit.undo.gitBranchExisted') };
    }
    if (!safeBranchName(spec.branch) || !safeCommitSha(spec.commit)) {
      return { canUndo: false, reason: t('audit.undo.gitBranchNotCreated') };
    }
    const task = ledger.tasks.get(spec.taskId);
    if (!task?.workspace || !existsSync(task.workspace)) {
      return { canUndo: false, reason: t('audit.undo.workspaceGone') };
    }
    if (task.prUrl) {
      return { canUndo: false, reason: t('audit.undo.gitHasPr') };
    }
    return { canUndo: true };
  }
  if (spec.kind === 'memory.restore') {
    const blocked = ledger.memory.undoSaveBlocked(spec);
    if (!blocked) return { canUndo: true };
    return {
      canUndo: false,
      reason: t(blocked === 'changed' ? 'audit.undo.memoryChanged' : 'audit.undo.memoryNoHistory'),
    };
  }
  return { canUndo: false, reason: t('audit.undo.notSupported') };
}

export interface ExecuteAuditUndoOptions {
  /** Active repository provider (such as GitHub) used to check whether a PR already exists. */
  repoProvider?: RepoProvider;
}

/** Execute a concrete undo specification. Throws on failure so the audit entry settles as failed. */
export async function executeAuditUndo(
  spec: AuditUndoSpec,
  ledger: Ledger,
  options: ExecuteAuditUndoOptions = {},
): Promise<void> {
  if (spec.kind === 'memory.restore') {
    const blocked = ledger.memory.undoSaveBlocked(spec);
    if (blocked)
      throw new UserError(
        t(blocked === 'changed' ? 'audit.undo.memoryChanged' : 'audit.undo.memoryNoHistory'),
      );
    ledger.memory.undoSave(spec);
    ledger.events.append({ type: 'settings.changed' });
    return;
  }
  if (spec.kind !== 'git.delete_remote_branch') {
    throw new UserError(t('audit.undo.notSupported'));
  }
  if (spec.createdBranch !== true) {
    throw new UserError(t('audit.undo.gitBranchExisted'));
  }
  if (!safeBranchName(spec.branch) || !safeCommitSha(spec.commit)) {
    throw new UserError(t('audit.undo.gitBranchNotCreated'));
  }

  const task = ledger.tasks.get(spec.taskId);
  if (!task?.workspace || !existsSync(task.workspace)) {
    throw new UserError(t('audit.undo.workspaceGone'));
  }
  if (task.prUrl) {
    throw new UserError(t('audit.undo.gitHasPr'));
  }

  // Re-check the forge when a repository provider is active so PRs opened outside Quokka also block deletion.
  const repoProvider = options.repoProvider;
  if (repoProvider?.findPullRequestForBranch && task.repoName) {
    let existingPr: string | undefined;
    try {
      existingPr = await repoProvider.findPullRequestForBranch({
        repository: task.repoName,
        head: spec.branch,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new UserError(t('audit.undo.gitPrCheckFailed', { detail: redact(detail) }));
    }
    if (existingPr) {
      throw new UserError(t('audit.undo.gitHasPr'));
    }
  }

  // Re-check remote branch HEAD via `git ls-remote` so later pushes are never lost.
  const currentRemote = await remoteBranchCommit(task.workspace, spec.branch);
  if (currentRemote === null) {
    throw new UserError(t('audit.undo.gitBranchMissing'));
  }
  if (currentRemote.toLowerCase() !== spec.commit.toLowerCase()) {
    throw new UserError(t('audit.undo.gitRemoteMoved'));
  }

  await git(
    task.workspace,
    [
      'push',
      `--force-with-lease=refs/heads/${spec.branch}:${spec.commit}`,
      'origin',
      `:refs/heads/${spec.branch}`,
    ],
    5 * 60_000,
  );
  ledger.tasks.update(task.id, { pushState: 'unpushed' });
}
