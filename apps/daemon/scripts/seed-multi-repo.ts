// Extra preview data for tasks on several repositories (`seed-preview.ts --serve --multi-repo`):
// a project, local repositories and folders in Settings, a waiting start card for the project, and
// a task that changed some of its repositories in real git checkouts under the state directory, so
// the task page shows real per-repository changes. Off by default, so the screenshot baselines
// stay as they are.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ApprovalGate } from '../src/approvals/gate.ts';
import { ASSISTANT_RUNTIME, ASSISTANT_TASK_ID } from '../src/assistant/tools.ts';
import type { Ledger } from '../src/platform/ledger.ts';
import { MountStore } from '../src/platform/mounts.ts';
import { ProjectStore } from '../src/platform/projects.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=Quokka', '-c', 'user.email=preview@example.invalid', ...args],
    {
      cwd,
      encoding: 'utf8',
    },
  ).trim();

/** A repository with one commit, then the task's changes committed on its branch. */
function changedRepo(path: string, branch: string, files: Record<string, string>) {
  mkdirSync(path, { recursive: true });
  git(path, 'init', '-q', '-b', 'main');
  writeFileSync(join(path, 'README.md'), '# preview\n');
  git(path, 'add', '.');
  git(path, 'commit', '-qm', 'first');
  const base = git(path, 'rev-parse', 'HEAD');
  git(path, 'checkout', '-qb', branch);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(path, file, '..'), { recursive: true });
    writeFileSync(join(path, file), content);
  }
  git(path, 'add', '.');
  git(path, 'commit', '-qm', 'feat: 切到新结算接口');
  return base;
}

export async function seedMultiRepoPreview(
  ledger: Ledger,
  gate: ApprovalGate,
  root: string,
  now: number,
): Promise<void> {
  const local = join(root, 'preview-repos');
  const mounts = new MountStore(ledger);
  for (const [alias, mode] of [
    ['pay-api', 'git-worktree'],
    ['infra', 'git-worktree'],
    ['notes', 'read-only'],
  ] as const) {
    mkdirSync(join(local, alias), { recursive: true });
    mounts.add(alias, join(local, alias), mode, now - 86_400_000);
  }

  const repos = [
    { source: 'provider', ref: 'acme/pay-web', readonly: false },
    { source: 'local', ref: 'pay-api', readonly: false },
    { source: 'provider', ref: 'acme/pay-sdk', readonly: false },
    { source: 'provider', ref: 'acme/pay-ios', readonly: false },
    { source: 'provider', ref: 'acme/design-tokens', readonly: true },
    { source: 'provider', ref: 'acme/docs', readonly: true },
  ] as const;
  new ProjectStore(ledger).save(
    { name: '支付', repositories: [...repos] },
    undefined,
    now - 86_400_000,
  );
  new ProjectStore(ledger).save(
    {
      name: '官网',
      repositories: [
        { source: 'provider', ref: 'acme/site', readonly: false },
        { source: 'provider', ref: 'acme/docs', readonly: true },
      ],
    },
    undefined,
    now - 86_400_000,
  );

  // A task on the project that changed three of its six repositories.
  const branch = 'quokka/checkout-v2';
  const workspace = join(root, 'preview-tasks', 'checkout-v2');
  const task = ledger.tasks.create(
    {
      title: '把支付页切到新结算接口',
      goal: '把支付页和 SDK 切到 /v2/checkout，保留旧接口的回退。',
      runtime: 'codex',
      repository: '',
      branch,
      project: '支付',
      repos: repos.map((r) => ({
        name: r.ref,
        source: r.source,
        access: r.readonly ? ('readonly' as const) : ('write' as const),
      })),
    },
    now - 40 * 60_000,
  );
  const changes: Record<string, Record<string, string>> = {
    'acme/pay-web': {
      'src/checkout/api.ts':
        "export const CHECKOUT = '/v2/checkout';\nexport const LEGACY = '/v1/pay';\n",
      'src/checkout/page.tsx': 'export function Page() {\n  return null;\n}\n',
      'src/checkout/page.test.tsx': "import { test } from 'node:test';\ntest('v2', () => {});\n",
    },
    'pay-api': {
      'routes/checkout.go': 'package routes\n\n// V2 checkout\nfunc Checkout() {}\n',
    },
    'acme/pay-sdk': {
      'src/client.ts': "export const base = '/v2';\n",
      'CHANGELOG.md': '## 2.0.0\n\n- /v2/checkout\n',
    },
  };
  const records = ledger.tasks.repos(task.id) ?? [];
  for (const repo of records) {
    const path = join(workspace, repo.dir);
    if (changes[repo.name]) {
      const baseCommit = changedRepo(path, branch, changes[repo.name]!);
      ledger.tasks.updateRepo(task.id, repo.idx, {
        branch,
        baseCommit,
        pushState: 'unpushed',
        unpushedCommits: 1,
      });
    } else {
      mkdirSync(path, { recursive: true });
      if (repo.access === 'write') ledger.tasks.updateRepo(task.id, repo.idx, { branch });
    }
  }
  ledger.tasks.update(
    task.id,
    {
      status: 'done',
      workspace,
      summary:
        '支付页、结算接口和 SDK 已切到 /v2/checkout，旧接口保留回退；3 个仓库有提交，还没推送。',
      pushState: 'unpushed',
    },
    now - 12 * 60_000,
  );

  // A start card for the project, waiting in the conversation.
  const proposalRepos = repos.map((r) => ({
    name: r.ref,
    source: r.source,
    access: r.readonly ? ('readonly' as const) : ('write' as const),
  }));
  let resolveId!: (id: string) => void;
  const asked = new Promise<string>((resolve) => (resolveId = resolve));
  void gate
    .request(
      {
        taskId: ASSISTANT_TASK_ID,
        runtime: ASSISTANT_RUNTIME,
        actor: 'assistant',
        tool: 'assistant.start_task',
        effect: 'local-write',
        what: '开任务：支付页加 Apple Pay',
        where: '支付 · 6 个仓库',
        preview: '在支付页加 Apple Pay，SDK 和接口一起改。',
        reversible: true,
        scope: 'assistant.start_task:repos:preview',
        edit: { maxLength: 4000 },
        alwaysAsk: true,
        proposal: {
          title: '支付页加 Apple Pay',
          runtime: 'codex',
          branch: 'quokka/apple-pay',
          project: '支付',
          repositories: proposalRepos,
          where: '支付 · 6 个仓库',
          summary: '在支付页、结算接口和 SDK 里加上 Apple Pay，iOS 端接入按钮。',
          goal: '在支付页、结算接口和 SDK 里加上 Apple Pay，iOS 端接入按钮。',
          mandate: 'workspace-write',
          willAsk: ['推送分支'],
        },
      },
      { watched: true, onAsk: (id) => resolveId(id) },
    )
    .catch(() => {});
  const approvalId = await asked;
  const text = '好，我开个任务，带上支付项目的全部仓库。你看一下再点开始。';
  ledger.chat.append(
    {
      role: 'user',
      body: { role: 'user', content: '支付页加个 Apple Pay，SDK 和接口一起改' },
      text: '支付页加个 Apple Pay，SDK 和接口一起改',
    },
    now - 60_000,
  );
  ledger.chat.append(
    {
      role: 'assistant',
      body: { role: 'assistant', content: text },
      text,
      proposalIds: [approvalId],
    },
    now - 50_000,
  );
}
