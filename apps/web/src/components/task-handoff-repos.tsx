// The 在哪 field of a start card for a task on several repositories (PRODUCT 3.2; DESIGN 3, 4, 7,
// 10, 12). The project name comes first, then its repositories. For this task only, each one can be
// switched between 改 and 只读 or removed; removed ones stay struck through and can come back. The
// last repository left to change can be neither removed nor made read-only. Adding a repository
// outside the card is not offered here: that goes through 改一下.
import {
  HANDOFF_REPO_FOLD,
  isLastWritable,
  summarizeRepoEdits,
  toggleRepoAccess,
  toggleRepoRemoved,
  type HandoffRepoEdit,
} from '@quokka/client-core';
import type { TaskProposal } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { useState } from 'react';
import { Button } from './ui.tsx';

export function HandoffRepos({
  proposal,
  edits,
  onChange,
  disabled,
}: {
  proposal: TaskProposal;
  edits: HandoffRepoEdit[];
  onChange: (edits: HandoffRepoEdit[]) => void;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const proposed = proposal.repositories ?? [];
  const shown = open ? edits : edits.slice(0, HANDOFF_REPO_FOLD);
  const hidden = edits.length - HANDOFF_REPO_FOLD;
  const counts = summarizeRepoEdits(edits);
  const summary = [
    t('handoff.repos.write', { count: counts.write }),
    ...(counts.readonly ? [t('handoff.repos.readonly', { count: counts.readonly })] : []),
    ...(counts.removed ? [t('handoff.repos.removed', { count: counts.removed })] : []),
  ].join(' · ');

  return (
    <div className="flex flex-col gap-2">
      {proposal.project && <span className="font-semibold">{proposal.project}</span>}
      <ul className="flex flex-col divide-y divide-line rounded-mark border border-line">
        {shown.map((edit, index) => {
          const last = isLastWritable(edits, index);
          const suffixed = proposed[index]?.branch;
          const access =
            edit.access === 'write'
              ? t('handoff.repos.access.write')
              : t('handoff.repos.access.readonly');
          return (
            <li
              key={`${edit.source}:${edit.name}`}
              className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1"
            >
              <span
                className={`min-w-0 flex-1 basis-40 font-mono [overflow-wrap:anywhere] ${
                  edit.removed ? 'text-text-muted line-through' : 'text-text-primary'
                }`}
              >
                {edit.name}
                {edit.source === 'local' && (
                  <span className="ms-2 inline-block font-sans text-caption text-text-muted">
                    {t('handoff.repos.local')}
                  </span>
                )}
                {!edit.removed &&
                  edit.access === 'write' &&
                  suffixed &&
                  suffixed !== proposal.branch && (
                    <span className="block font-sans text-caption text-text-muted">
                      {t('handoff.repos.branchSuffix', { branch: suffixed })}
                    </span>
                  )}
              </span>
              {!edit.removed && (
                <Button
                  type="button"
                  variant="chip"
                  disabled={disabled || last}
                  aria-label={t('handoff.repos.accessAria', { repo: edit.name, access })}
                  title={last ? t('handoff.repos.lastWritable') : undefined}
                  onClick={() => onChange(toggleRepoAccess(edits, index))}
                >
                  {access}
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                disabled={disabled || (!edit.removed && last)}
                aria-label={
                  edit.removed
                    ? t('handoff.repos.restoreAria', { repo: edit.name })
                    : t('handoff.repos.removeAria', { repo: edit.name })
                }
                title={!edit.removed && last ? t('handoff.repos.lastWritable') : undefined}
                onClick={() => onChange(toggleRepoRemoved(edits, index))}
              >
                {edit.removed ? t('handoff.repos.restore') : t('handoff.repos.remove')}
              </Button>
            </li>
          );
        })}
      </ul>
      {hidden > 0 && (
        <div>
          <Button type="button" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? t('handoff.repos.less') : t('handoff.repos.more', { count: hidden })}
          </Button>
        </div>
      )}
      <p className="text-text-secondary">
        {summary}
        {proposal.branch && (
          <>
            {' · '}
            {t('handoff.newBranch')} <span className="font-mono">{proposal.branch}</span>
          </>
        )}
      </p>
      {counts.removed + edits.filter((e, i) => e.access !== proposed[i]?.access).length > 0 && (
        <p className="text-caption text-text-muted">{t('handoff.repos.onlyThisTask')}</p>
      )}
    </div>
  );
}
