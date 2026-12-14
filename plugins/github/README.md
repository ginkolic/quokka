# GitHub plugin

GitHub for Quokka, through the user's own signed-in `gh` and nothing else (PRODUCT 3.1, 7). Bundled with the app; off until the user turns it on in Settings.

- `src/index.ts`: the manifest and what the plugin adds: the notifications source, fixing a failed CI run, marking a thread read, repositories for tasks, and the main assistant's GitHub tools with a few lines on using them.
- `src/notifications.ts`: the user's unread notifications that ask something of them (review and deploy approval requests, CI failures, security alerts, mentions, assignments) and the open issues assigned to them, read every minute. Workflow failures on the same repository and branch become one item. It never marks anything read; a thread read on GitHub, or an issue closed or unassigned there, leaves Needs you.
- `src/repos.ts`: read-only queries for repositories (the user's accessible private/public/org repos or global GitHub search), issues/pull requests, repository files/directories, and code search.
- `src/threads.ts`: any pull request or issue (by Needs you item or by `owner/name` + number): reading it (including PR files, checks, inline review comments and optional diff), commenting as the user (`gh api … -f body=`, never `-F`), creating PRs and issues, submitting PR reviews, merging PRs, and marking notifications read.
- `src/ci.ts`: listing recent CI runs, inspecting a run's jobs and failed log tail, rerunning failed CI runs, and fetching the latest failed run handed to the worker that fixes it.
- `src/tools.ts`: `list_github_repos`, `search_github_issues`, `read_github_file`, `search_github_code`, `list_github_runs`, `read_github_item`, `reply_on_github`, `create_github_pr`, `create_github_issue`, `review_github_pr`, `merge_github_pr` (all public postings / irreversible merges: always a confirm-floor card), `rerun_github_ci` and `fix_ci`.

Its tests live with the daemon's, in `apps/daemon/test/github.test.ts` and `fix-ci.test.ts`, since they run it inside a real daemon.
