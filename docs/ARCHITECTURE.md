# How it works (draft)

> [PRODUCT.md](PRODUCT.md) says what the product does. This document says how: protocols, command lines, endpoints, limits and fallbacks that someone changing the code needs and a user never sees. Where the two disagree, PRODUCT.md decides. The map of the daemon's modules is in [apps/daemon/README.md](../apps/daemon/README.md).

Each heading names the part of PRODUCT.md it belongs to.

## 1. Handing a task to a worker (PRODUCT 3.2)

### Through the gate

- `start_task` goes through the approval gate as a `local-write`. It declares `reversible: true` for repository workspaces, `git-worktree` mounts and standalone workspaces, and `reversible: false` for in-place `read-write` folders. One writable in-place folder is enough to make the whole task `reversible: false`.
- A handoff never creates a standing `always` grant, so Auto's check of the user's intent is never bypassed for good.
- Reference data that travels with a task is wrapped as read-only `<reference-data>` and kept out of `proposalIntent`, the text the approval model judges.

### What the worker is given

- The main assistant supplies only `goal` (validated, never silently cut). The daemon derives `summary` and `willAsk`.
- Attachments of the current turn and quoted `[about]` context are forwarded by themselves.
- For a discussion over several turns, the assistant passes `contextMessageIds`: pointers to the `[#id]` turns that matter. The daemon attaches those turns word for word, with their quotes and attachments. Large context is staged in `.quokka/context/conversation.md`.
- `context` holds only facts that are not in the conversation.
- The runner renders a structured `TaskBrief` in KV-cache-first order (static `<workspace-rules>` / `<quokka-memory>` / `<quokka-skills>` prefix first, isolated `<reference-data>` / `<context-index>` middle, volatile `<current-state trust="daemon">` / `<task-goal>` / `<your-part>` / `<task-continuation>` tail), escaping closing XML tags in untrusted references, referenced tasks, and continuation records.
- A fresh session gets bounded summaries of the prior turns, with the full history in `.quokka/context/prior-turns.md`. `instruct_task` forwards new attachments.
- **Quokka Context FS (`.quokka/context/`).** For multi-agent handoffs and single-agent fresh-session or runtime-switch continuations, the daemon records objective per-assignment/turn facts (`task_commit_fact`: git/directory delta, commits, normalized verification commands, observed sources, and copy patches) and rematerializes `.quokka/context/` from the ledger before each stage so earlier workers cannot tamper with it:
  - `INDEX.md` (L0 map, ≤ 2,400 chars), `contract.md` (`trust=user`), `state.yaml` (`trust=system`), `memory.md`, and per-assignment immutable directories `commits/0N-<runtime>/{commit.md,facts.yaml,reply.md,trace.jsonl}` (redacted tool steps ≤ 256 KB).
  - `state.yaml` combines a live workspace probe with deterministic temporal supersession for checks (`supersedes`, plus `stale_after_edits: true` when a later shared commit modifies files without re-running a passing check) and parallel patch overlap detection (`conflicts`).
  - Prompt handoff inline text uses a compact 12,000-char pool when QFS `commitDir` holds full L2 `reply.md` files (falling back to 48,000 chars without QFS; 70% immediate previous stage, 30% older stages, head+tail clamped with pointers to `reply.md`), and non-first stages collapse already-staged initial references (> 1,500 chars) to compact digests.
  - A single assignment may also declare `isolation: "copy"` (and optional workspace-checked `focusPaths` and `constraints`), running in an isolated snapshot copy with changes kept aside like parallel copies. Non-git workspace copies run asynchronously via `fs/promises` skipping reproducible heavy trees (`node_modules`, `.git`, `.venv`, `__pycache__`, `.cache`), and `ResearchTracker` polls `.quokka/research.json` inside the active copy directory.

### Composer references

`@` and `/` selections are stored as structured `refs` on the message and reach the main assistant as high-trust `[refs]` context. A project binds `start_task` to it; a skill forces `read_skill` and is forwarded in `skillIds`. They also count as the user's own words in the approval model's `userIntent`, together with structural first-party target pointers (item/task/report id and validated `owner/name` repository slug, never untrusted external titles or bodies). They never lower the confirm floor or the safeguards for in-place writes.

## 2. Workspaces and git (PRODUCT 3.2)

- **Detached first.** Without a planned `branch`, a repository task starts in a detached git worktree. `ensureWorkspaceBranch` attaches a task branch when files change or the user asks for edits later.
- **Concurrency & isolation locks (`tasks/locks.ts`).** Git worktree mutations (`prepareWorkspace`, `prepareReadonlyWorkspace`, `reopenWorkspace`, `copyWorkspace`, `removeCopy`, `removeWorktree`, `pruneRepoWorktrees`) serialize per canonical `--git-common-dir` via `withRepoLock`. On startup, `TaskRunner` runs best-effort asynchronous `pruneRepoWorktrees(reposDir)` to clear stale worktree admin metadata from crashed runs. Writable in-place local folders (single-folder mounts and multi-repo writable `localFolder` members) acquire atomic exclusive leases via `DirectoryLeasePool` (detecting ancestor/descendant overlap and supporting `AbortSignal` cancellation while waiting). Active worker execution slots are bounded by `TaskConcurrencyLimiter` (default 6).
- **Starting point.** Reading the remote changes only remote-tracking refs.
- **Folder browser.** `GET /settings/fs/browse` lists only the immediate, visible, non-sensitive subdirectories of one folder. It returns no files, never scans recursively, and is not available to the main assistant.
- **Refused paths.** Filesystem roots, `$HOME`, OS directories, credential stores and Quokka's state directory.
- **Projects with several folders.** The task folder holds each repository's worktree, a link to each ordinary folder, and an `AGENTS.md` written by Quokka that states the boundary of each. Cleanup removes the links and never what they point to. Standalone `local_mount` entries from older versions become projects with one folder.
- **Push.** `git push origin <branch>`, honoring a configured push refspec such as Gerrit's `refs/for/…`. A worktree shares its `.git` with the checkout it came from, so when the task starts Quokka records each repository's push URL (`git remote get-url --push origin`), push refspec configuration and hooks. If any of them changed by the time it would push, the card is void and nothing is pushed.

## 3. Turns and sessions (PRODUCT 3.2)

- **Streaming.** Text and reasoning arrive as ephemeral `task.draft` events, which are sent again after a reconnect. They are committed as interleaved `thought`, `text` and `tool` segments. Tool steps have the category `read`, `search`, `edit`, `command`, `web` or `mcp`.
- **Reading the record.** `GET /tasks/{id}/steps` returns every step; `limit` keeps the newest that many and `prose=false` leaves out `text` and `thought`. Clients add live steps to what they read. They keep them for running tasks and the five others updated last, drop them all on a full resync, and read the record again when a task's live steps go away.
- **Non-destructive interrupts & crash recovery.** When a user interrupts or stops a turn mid-flight, worker runtimes (`claude`, `codex`, `pi`, `acp`) return accumulated partial prose and `TaskRunner` preserves it on the interrupted/stopped turn (`extractPartialTurnText`) rather than wiping findings. Queued follow-up instructions in `task_queue` rehydrate persisted attachments from `AttachmentStore` when the in-memory cache misses. Active worker CLI child PIDs are recorded atomically per daemon instance in `.worker-pids.json` (`WorkerPidTracker`) so surviving orphans are safely reaped on restart, and crash-interrupted tasks with intact workspaces expose `canResume: true` for in-place `POST /tasks/{id}/resume`.
- **Resuming.** `pi` resumes its task-scoped session file, Codex uses `thread/resume`, Claude Code `--resume` (verifying that `system/init` echoes the requested `session_id` before sending follow-up turns), and ACP runtimes `session/resume` when they advertise it, otherwise `session/load`. A saved session that cannot be resumed—or silently drifts to a fresh session ID—fails the turn with `SessionResumeError`; a fresh session is never started silently.
- **Watchdog.** It reads the ledger and makes no model calls. Thresholds: 10 minutes without progress while running, 5 minutes while queued, 5 failed tool steps in the current turn, or 5 worker approval cards within 10 minutes outside the confirm floor while the worker runs in an autonomous mode. Tasks waiting on a card are skipped for stalls, and tasks in `pending-next` or `watching` for the card burst. The main assistant sees active alerts through `get_status` and `read_task`.
- **Denied with nothing to say.** A turn that ends without text after a permission was denied, expired or blocked is recorded as `failed` with that reason, whatever stop reason the CLI returned.
- **Interactive worker approval timeout & restart recovery.** Watched worker CLI permission cards carry a bounded host-side expiration timeout (default 10 minutes) so unanswered cards expire cleanly rather than hanging indefinitely. On daemon startup, tasks paused in `waiting` + `pending-next` whose pre-raised `directNext` approval card was voided automatically recover their `review:<taskId>` Needs-you item.

## 4. Deciding whether a task is finished (PRODUCT 3.2)

`TaskClosure` has the stages `pending-next`, `watching`, `settled` and `discarded`. After each turn the daemon decides, never a file the worker wrote about itself. It uses two signals:

1. **Unlanded changes (mechanical, this turn only).** It fires only when the work is in an isolated git worktree and this turn left uncommitted edits (`dirty`), or new commits ahead of a configured `origin` (`hasRemote && unpushedCommits > 0`). It does not fire for in-place folders, files of a standalone workspace, repositories without a remote, or turns without new git changes. It does not fire either for clean commits the user asked to keep local: the last thing the user said about pushing decides, and text quoted from GitHub does not count.
2. **Closure Judge (a model without tools).** It sees the user's prompt for this turn, a bounded excerpt of the reply, the workspace delta, objective daemon-recorded verification facts (`<verification trust="daemon">`: normalized check outcomes, `failedSteps`, and `stale_after_edits` when edits ran after passing checks), any host-verified structured delivery receipt submitted via `quokka_submit_result` (`<worker-receipt trust="worker-verified-paths">`), and the names of enabled capabilities. It answers in the language of the turn prompt with `settled` (the default), `needs_decision` or `needs_boundary_action`. On a timeout, an error or no model, the task is done unless the first signal fired.

Next actions are data (`DynamicNextAction`), one to three per task, dispatched through `POST /tasks/{id}/next`. Each goes to one of two places inside the same task: the task's worker, or an existing task tool such as `task.push` or `task.create_pr`. Both pass the approval gate. When the user's own request already asked for the follow-up step, Quokka may raise its confirm-floor card in advance, in place of the review item. A negated instruction never does this. `POST /tasks/{id}/next` also accepts `kind: "cross-review"` with a distinct ready `runtime`, appending an audited isolated-copy (`isolation: "copy"` when supported) read-only acceptance verification assignment (`TaskRunner.startCrossReview`) so a second harness can verify the diff and QFS checks without touching the main workspace; `start_task` accepts optional `reviewRuntime` to compose the same two-stage lineup upfront.

## 5. Routines (PRODUCT 3.3)

After a start, the scheduler waits 20 seconds before it looks for due routines, so plugins and connections can settle. A quiet check answers `[QUIET]`; its run is stored in `routine_run` as already read. A check is given both its scheduled time and the current time, plus its previous state summary (`<previous-state>`) and optional `stopCondition` / `expiresAt` stored natively on `routine` (migration 57). Checks may optionally end with a `[STATE: ...]` line to update their remembered state summary and a `[SETTLED: ...]` line when their `stopCondition` is met, which disables the check automatically. The main assistant's `schedule_followup` tool creates a bounded one-off read-only follow-up (`expiresAt <= 7d`, max 10 active follow-ups) through the approval gate.

## 6. Context and memory (PRODUCT 3.4)

- The ledger keeps the whole record in SQLite. `GET /assistant` serves the latest visible messages (up to 200) alongside `hasMore` and accepts cursor query parameters (`before=<messageId>&limit=<1..200>`) so Web and Mobile page earlier history on demand without a 200-message cliff. Every model request is budgeted against the model's context window: older large tool outputs are folded in the model's view only, trimmed turns are summarized once in the background into append-only leaf chunk summaries (`depth = 0`, never summary-of-summary), historical `[notice]` rows remain byte-immutable while live `<task-result>` snapshots append only to the final turn, and `buildAssistantContext` reserves the leaf-epoch budget (`<= 15%`) before trimming the live window so earlier turns stay prefix-stable for Prompt Caching.
- Memory nodes are scoped by path: `user/profile`; `repos/<owner>/<name>` (for a local repository, the name its Git `origin` remote gives via `originRepoName`, or `repos/local/<alias>`); `projects/<slug>` for conventions shared by a project's repositories; `topics/<slug>`. All stored text passes through `redact()`, worker prompts escape `</quokka-memory>`, and assistant `save_memory` / `forget_memory` operations set `noStandingGrant: true` (`once` / `deny` only, never bypassing the Auto judge via standing grants). Settings supports manual creation via `POST /api/memory`.
- Dreaming runs on first-party signals only (with bounded `<existing-memory>` prompts, startup recovery of interrupted `running` runs, exponential backoff after auto-run failures, tie-breaker cursors, and hallucinated `sourceRefs` filtering) and purges superseded/candidate history on `archive`.

## 7. Runtimes (PRODUCT 4)

### Main assistant

- It runs in-process on `pi-agent-core` with `toolExecution: 'parallel'` so read-only built-in and plugin/MCP tools run concurrently while mutating built-ins declare `executionMode: 'sequential'` and mutating plugin actions serialize via a per-run write lock. A hard circuit breaker (`MAX_ASSISTANT_TOOL_TURNS = 20`) ends runaway tool loops via `finishTurn`. When enabled external plugin/MCP tools exceed 20, non-core schemas defer behind a compact `<deferred-tools>` directory and activate dynamically on demand via `search_tools` (`prepareNextTurnWithContext`). Credentials are passed to pi explicitly and never picked up from the environment. Requests name neither pi nor the user's machine.
- Gateways speak the OpenAI Chat Completions protocol (`/v1/chat/completions`). `/v1/models` fills the picker on demand; any typed model or routing-group ID is accepted.
- `quokka assistant` sets up a key or gateway without a browser and reads the key without echoing it.
- The background fast model always runs with thinking off and never overwrites the main model's vision metadata. By default `loadFastRuntime()` returns `undefined` when no fast model is configured so background jobs never silently burn the main assistant's model quota; only interactive fallback paths (such as the Auto approval judge) explicitly opt into `fallbackToMain: true`.

### Workers

Every worker sits behind one `WorkerRuntime` interface and exposes truthful `isolation` (`workspace-sandbox` | `host`) and `writeGuard` (`enforced` | `detect`) metadata on `WorkerChoice` in Settings. Shared process diagnostics (`worker-diagnostics.ts`) retain the last 20 redacted stderr lines (up to 1,200 chars), enforce a 45 s startup timeout on `claude` and `pi`, fast-fail interactive workspace trust prompts, and classify common failure modes (`auth_required`, `trust_gate`, `rate_limited`, `model_unavailable`, `session_not_found`, `startup_timeout`).

| Worker | How it runs | Native approval modes | Worth knowing |
|---|---|---|---|
| `agy` (ACP) | `agy acp`, with `AGY_CLI_DISABLE_AUTO_UPDATE=true` so an update never replaces it mid-turn | `default`, `accept-edits`, `auto` (default), `full-access` | The first three run with `--sandbox`, and the mode is set with `session/set_mode`. `full-access` uses `--dangerously-skip-permissions`, and prompts that still come are answered by the client and recorded |
| `codex` | `codex app-server --stdio`, with the user's own `$CODEX_HOME` | `untrusted`, `on-request` (default), `auto-review`, `full-access` | Answers are `accept` or `decline`. Staged images are passed natively. Tightens to `read-only` sandbox when all mounted workspace targets are read-only (except `full-access`) |
| `claude` | `claude -p`, streaming JSON both ways | `default`, `acceptEdits` (default), `auto`, `bypassPermissions` | `--setting-sources user`, because print mode would otherwise run hooks from the repository's `.claude/settings.json` without asking. The "always allow" rules it suggests are never sent back. Tools that wait for a terminal or leave the workspace are off |
| `pi` | `pi --mode rpc -e <quokka-bridge-extension>`, without writing to `~/.pi/` | none | The user's `models.json`, sign-ins, skills and extensions work as they are. Bridged MCP tool schemas pass via an ephemeral `0o600` temp file (`QUOKKA_MCP_TOOLS_FILE`, unlinked on exit) to avoid OS `E2BIG` environment limits |

- Versions come from `--version`. The official update commands are `agy update`, `pi update --self --no-approve`, `codex update` and `claude update`.
- **ACP.** Permission requests are answered only with `allow_once` or `reject_once`. An agent's own request to change mode (`acp.switch_mode`) is always refused. When a runtime does not support the chosen mode, that is recorded instead of drifting silently. MCP calls proxied over ACP are classified as `acp.mcp` (`worker_external_tool`), not as shell commands. Images go inline when the agent advertises `promptCapabilities.image`, otherwise as paths under `.quokka/attachments/`.
- **After the fact.** What a worker did by itself is recorded as `auto_allowed_worker_autonomous` or `auto_allowed_workspace`. A command counts as an external write unless every part of it is a program known to only read.

### Attachments and images

- Files are checked by magic bytes or strict UTF-8. HTML, SVG and executables are refused. `.quokka/attachments/` is excluded from commits.
- `GET /tasks/{id}/image` serves raster images from a workspace after checking their bytes. Absolute workspace paths in a reply are rewritten to relative ones.

## 8. Plugins (PRODUCT 7)

- **Local MCP servers** run through `@earendil-works/pi-mcp` in their own process, with a minimal environment allowlist, process-group teardown, and bounded exponential-backoff auto-reconnect on unexpected exit. Their secret variables live in `secrets/plugin-<id>-env.json` and are deleted with the plugin.
- **Remote MCP servers** use Streamable HTTP (JSON and SSE), and OAuth 2.1 with PKCE and dynamic client registration, or a bearer token the user supplies.
- **MCP Gateway.** Workers reach enabled plugin tools, read-only skill queries, and per-turn task tools (`quokka_context_index`, `quokka_context_read`, `quokka_submit_result`, and `hand_over_to_agents` when applicable) at `/mcp`, which listens on loopback only. Each turn of a task gets its own bearer token, revoked when the turn ends. Upstream credentials never leave `secrets/`. Context reads enforce `realpathSync` containment under `.quokka/context/`, and `quokka_submit_result` verifies declared artifact paths inside the task workspace sandbox. Grants may carry `capability: 'read-only'`, which mechanically refuses any non-`read-only` plugin tool before the approval gate.
- **Skills** are stored in `stateDir/skills/`, and the user's own in `~/.agents/skills/` are only read. The main assistant sees names and descriptions and expands one with `read_skill`. Workers get them staged under `.quokka/skills/` (cached by content/mtime fingerprint in `.manifest.json` across resumed turns), outside git.

## 9. Devices and SSH (PRODUCT 6)

The desktop app reaches a remote daemon through the system's `ssh` client, with the user's `~/.ssh/config` and `ssh-agent`, and stores no SSH keys or passwords. It checks that the daemon runs, gets a credential of its own with `quokka devices issue-ssh`, and forwards traffic through a loopback proxy, so the window keeps one origin when the tunnel reconnects.

JSON answers and the web app's text files of 1 KB or more are sent with gzip when the client accepts it. Event streams never are, because compression would hold events back; images and archives are compressed already. Live SSE streams enforce bounded outbound buffering (`SSE_MAX_BUFFERED_BYTES = 512 KiB`): while a socket is backpressured, ephemeral `draft` and `task.draft` frames coalesce into a single post-`drain` snapshot and heartbeats are skipped; if durable ledger events exceed the buffer cap on a stalled client, the stream closes cleanly so `EventSource` reconnects and resumes via `Last-Event-ID`.

## 10. Durable event inbox and deferred approvals (PRODUCT 3.3, 5)

The SQLite ledger retains two durable execution primitives without altering `approval` or `audit` immutability triggers:

- **`event_inbox`** (`EventInboxStore` + single-active `InboxWorker`): durable queue for asynchronous daemon events (`approval_resolved`, `timer_due`, `task_ended`, `manual_trigger`). Supports idempotent `dedupe_key`, short-window burst merging via `coalesce_key` (15 s default, never upgrading `untrusted_external` trust level), startup crash recovery (`processing -> pending`), exponential retry backoff, and `dead` lettering after max attempts. `TaskRunner` enqueues deduplicated `task_ended` events on settlement; the `task_ended` handler (1) performs a read-only `findPullRequestForBranch` lookup to auto-attach an existing open PR when a pushed branch task lacks `prUrl`, and (2) when `task.report_back = 'synthesize'` (migration 58, conversation-originated settled tasks only, never routines or stopped/handover tasks), wakes `MainAssistant.synthesizeTaskResult(taskId)` serialized cleanly behind any active turn with strictly read-only task-inspection tools (`list_task_files`, `read_task_file`, `read_task_diff`, max 3 tool turns) and `<task-result trust="daemon">` isolation to post a concise summary linked to the task. Housekeeping prunes aged terminal `event_inbox` rows while never pruning `audit`.
- **`deferred_call`** (`DeferredCallManager`): persists unattended tool calls that hit the approval gate alongside the immutable `approval` row (default 24 h TTL) and immediately releases the check lane. Waiting approvals backed by a non-expired `deferred_call` are preserved across daemon restarts (not voided by `voidLeftovers`; their expiry timers are re-armed on startup). Answering the card atomically enqueues `approval_resolved` into `event_inbox`; the consumer re-verifies `stillCurrent` (voiding via `gate.voidApproved` if stale), executes the exact approved or edited operation, settles audit, and appends a follow-up note to the routine run.


