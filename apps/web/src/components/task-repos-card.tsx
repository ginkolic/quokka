// What a task on several repositories changed, one repository at a time (PRODUCT 3.2; DESIGN 4, 7,
// 9, 10, 12, 13). Only repositories with changes get a row, folded by default; the ones without
// changes share one quiet line at the end, so ten repositories with two changes read as two rows.
import {
  groupRepoChanges,
  repoChangesLine,
  type RepoChangeFile,
  type RepoChanges,
} from '@quokka/client-core';
import type { Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { CaretDown } from '@phosphor-icons/react';
import { useId, useState } from 'react';
import { cardClass } from './ui.tsx';

function RepoRow({ entry }: { entry: RepoChanges }) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const { repo } = entry;
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen(!open)}
        className="flex min-h-11 w-full cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2 text-left transition-colors hover:bg-surface-sunken tablet:px-5"
      >
        <CaretDown
          aria-hidden
          size={16}
          className={`shrink-0 text-text-muted transition-transform motion-reduce:transition-none ${
            open ? 'rotate-180' : ''
          }`}
        />
        <span className="min-w-0 flex-1 basis-40 font-mono [overflow-wrap:anywhere] text-text-primary">
          {repo.name}
        </span>
        <span className="text-secondary text-text-secondary">
          {t('task.repos.fileCount', { count: entry.files.length })}
        </span>
        <span className="inline-flex items-center gap-2 font-mono text-secondary tabular-nums">
          {entry.added > 0 && <span className="text-diff-added">+{entry.added}</span>}
          {entry.removed > 0 && <span className="text-diff-removed">−{entry.removed}</span>}
        </span>
        {repo.pushState === 'unpushed' && (
          <span className="rounded-mark bg-surface-sunken px-2 py-1 text-caption text-text-secondary">
            {t('task.repos.unpushed')}
          </span>
        )}
        {repo.pushState === 'pushed' && (
          <span className="text-caption text-text-muted">{t('task.repos.pushed')}</span>
        )}
      </button>
      {open && (
        <ul id={bodyId} className="flex flex-col gap-1 px-4 pb-3 ps-11 tablet:px-5 tablet:ps-12">
          {entry.files.map((file) => (
            <li
              key={file.path}
              className="flex items-baseline gap-2 font-mono text-secondary text-text-secondary"
            >
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{file.path}</span>
              {file.added > 0 && (
                <span className="text-diff-added tabular-nums">+{file.added}</span>
              )}
              {file.removed > 0 && (
                <span className="text-diff-removed tabular-nums">−{file.removed}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

export function TaskReposCard({
  task,
  files,
}: {
  task: Task;
  /** What changed, or undefined when it could not be read. */
  files: readonly RepoChangeFile[] | undefined;
}) {
  const repos = task.repositories ?? [];
  if (repos.length === 0) return null;
  const { changed, unchanged } = groupRepoChanges(repos, files ?? []);
  const title = task.project
    ? t('task.repos.whereProject', { project: task.project, count: repos.length })
    : t('task.repos.where', { count: repos.length });
  return (
    <section aria-label={title} className={`${cardClass} shrink-0 overflow-hidden`}>
      <div className="flex min-h-11 flex-wrap items-center gap-x-2 border-b border-line px-4 py-2 tablet:px-5">
        <h3 className="font-semibold text-text-primary">{title}</h3>
        <span className="text-secondary text-text-secondary">
          {repoChangesLine(task, files && changed.length)}
        </span>
      </div>
      {changed.length > 0 && (
        <ul className="flex flex-col divide-y divide-line">
          {changed.map((entry) => (
            <RepoRow key={entry.repo.name} entry={entry} />
          ))}
        </ul>
      )}
      {unchanged.length > 0 && (
        <p
          className={`px-4 py-3 text-secondary [overflow-wrap:anywhere] text-text-muted tablet:px-5 ${
            changed.length > 0 ? 'border-t border-line' : ''
          }`}
        >
          {files
            ? t('task.repos.unchanged', {
                count: unchanged.length,
                names: unchanged.map((r) => r.name).join('、'),
              })
            : unchanged.map((r) => r.name).join('、')}
        </p>
      )}
    </section>
  );
}
