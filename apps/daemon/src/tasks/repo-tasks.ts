// A task on a repository: the task clones it (or fetches it) into the state directory's repos/,
// through the plugin that provides repositories, and starts from its default branch unless the
// caller says otherwise. The main assistant and plugins' item actions start these.
import type { RepoProvider, RepoTask } from '@quokka/plugin-sdk';
import type { TaskAssignment } from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { ApprovalGate } from '../approvals/gate.ts';
import type { Ledger } from '../platform/ledger.ts';
import { ensureRepo, fetchRepoRef, hasRepoRef } from './repos.ts';
import { UserError } from '../shared/errors.ts';
import type { TaskInput, TaskRunner } from './runner.ts';
import type { TaskRecord } from './store.ts';
import type { TaskAttachmentInput } from './workspace.ts';

export const REPOSITORY = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;

export interface RepoTaskOptions {
  ledger: Ledger;
  gate: ApprovalGate;
  tasks: TaskRunner;
  reposDir: string;
  /** The plugin that provides repositories now, if one is on. */
  provider: () => RepoProvider | undefined;
}

export class RepoTasks {
  private readonly options: RepoTaskOptions;

  constructor(options: RepoTaskOptions) {
    this.options = options;
  }

  /** Why tasks on a repository cannot start now; undefined when they can. */
  unavailable(): string | undefined {
    return this.options.provider() ? undefined : t('repo.noProvider');
  }

  /** `repository` is `owner/name`. */
  start(
    input: RepoTask & {
      branch?: string;
      model?: string;
      thinking?: string;
      assignments?: TaskAssignment[];
      attachments?: TaskAttachmentInput[];
      contextTaskIds?: string[];
      skillIds?: string[];
      reportBack?: TaskInput['reportBack'];
    },
  ): TaskRecord {
    if (!REPOSITORY.test(input.repository) || input.repository.includes('..'))
      throw new UserError(t('repo.badName', { repo: input.repository }));
    const provider = this.options.provider();
    if (!provider) throw new UserError(t('repo.noProvider'));
    const { ledger, gate, tasks, reposDir } = this.options;
    const { repository, prepare } = input;
    return tasks.start({
      title: input.title,
      goal: input.goal,
      repoName: repository,
      ...(input.branch ? { branch: input.branch } : {}),
      ...(input.intent === undefined ? {} : { intent: input.intent }),
      ...(input.runtime ? { runtime: input.runtime } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.thinking ? { thinking: input.thinking } : {}),
      ...(input.assignments ? { assignments: input.assignments } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.references && input.references.length > 0 ? { references: input.references } : {}),
      ...(input.attachments && input.attachments.length > 0
        ? { attachments: input.attachments }
        : {}),
      ...(input.contextTaskIds && input.contextTaskIds.length > 0
        ? { contextTaskIds: input.contextTaskIds }
        : {}),
      ...(input.skillIds && input.skillIds.length > 0 ? { skillIds: input.skillIds } : {}),
      ...(input.reportBack ? { reportBack: input.reportBack } : {}),
      prepare: async (started) => {
        const path = await ensureRepo(repository, reposDir, provider.clone, gate, started.id);
        if (!prepare) return { repository: path, base: 'origin/HEAD', goal: input.goal };
        const ready = await prepare({
          path,
          step: (text) => void ledger.tasks.update(started.id, { currentStep: text }),
          hasRef: (ref) => hasRepoRef(path, ref),
          fetchRef: (ref) => fetchRepoRef(repository, path, ref, gate, started.id),
        });
        return { repository: path, ...ready };
      },
    });
  }

  /**
   * A task on several repositories. Local ones come with their checkout; those from the plugin
   * that provides repositories are cloned or fetched, all at once, once the task shows up, and
   * start from their default branch.
   */
  startMulti(
    input: Omit<TaskInput, 'repository' | 'repoName' | 'prepare' | 'mount' | 'repos'> & {
      repos: NonNullable<TaskInput['repos']>;
    },
  ): TaskRecord {
    const needsProvider = input.repos.some((r) => r.source === 'provider');
    const provider = needsProvider ? this.options.provider() : undefined;
    if (needsProvider && !provider) throw new UserError(t('repo.noProvider'));
    for (const repo of input.repos)
      if (repo.source === 'provider' && (!REPOSITORY.test(repo.name) || repo.name.includes('..')))
        throw new UserError(t('repo.badName', { repo: repo.name }));
    const { ledger, gate, reposDir } = this.options;
    const repos = input.repos.map((r) =>
      r.source === 'provider' ? { ...r, base: r.base ?? 'origin/HEAD' } : r,
    );
    return this.options.tasks.start({
      ...input,
      repos,
      ...(needsProvider
        ? {
            prepare: async (started) => {
              const rows = ledger.tasks.repos(started.id);
              const results = await Promise.allSettled(
                rows
                  .filter((r) => r.source === 'provider' && !r.repositoryPath)
                  .map(async (r) => {
                    const path = await ensureRepo(
                      r.name,
                      reposDir,
                      provider!.clone,
                      gate,
                      started.id,
                    );
                    ledger.tasks.updateRepo(started.id, r.idx, { repositoryPath: path });
                  }),
              );
              const failed = results.find(
                (r): r is PromiseRejectedResult => r.status === 'rejected',
              );
              if (failed) throw failed.reason;
              return { repository: '' };
            },
          }
        : {}),
    });
  }
}
