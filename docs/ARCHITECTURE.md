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
- The runner renders a structured `TaskBrief` for each runtime, which describes git worktrees and linked plain folders as they are.
- A fresh session gets bounded summaries of the prior turns, with the full history in `.quokka/context/prior-turns.md`. `instruct_task` forwards new attachments.
- **Quokka Context FS (`.quokka/context/`).** For multi-agent handoffs, the daemon records objective per-assignment facts (`task_commit_fact`: git/directory delta, commits, normalized verification commands, observed sources, and copy patches) and rematerializes `.quokka/context/` from the ledger before each stage so earlier workers cannot tamper with it:
  - `INDEX.md` (L0 map, ≤ 2,400 chars), `contract.md` (`trust=user`), `state.yaml` (`trust=system`), `memory.md`, and per-assignment immutable directories `commits/0N-<runtime>/{commit.md,facts.yaml,reply.md,trace.jsonl}` (redacted tool steps ≤ 256 KB).
  - `state.yaml` combines a live workspace probe with deterministic temporal supersession for checks (`supersedes`, plus `stale_after_edits: true` when a later shared commit modifies files without re-running a passing check) and parallel patch overlap detection (`conflicts`).
  - Prompt handoff inline text shares a 48,000-char pool across earlier agents (70% immediate previous stage, 30% older stages, head+tail clamped with pointers to L2 `reply.md`), and non-first stages collapse already-staged initial references (> 1,500 chars) to compact digests.
  - A single assignment may also declare `isolation: "copy"` (and optional workspace-checked `focusPaths` and `constraints`), running in an isolated snapshot copy with changes kept aside like parallel copies.

### Composer references

`@` and `/` selections are stored as structured `refs` on the message and reach the main assistant as high-trust `[refs]` context. A project binds `start_task` to it; a skill forces `read_skill` and is forwarded in `skillIds`. They also count as the user's own words in the approval model's `userIntent`. They never lower the confirm floor or the safeguards for in-place writes.

## 2. Workspaces and git (PRODUCT 3.2)

- **Detached first.** Without a planned `branch`, a repository task starts in a detached git worktree. `ensureWorkspaceBranch` attaches a task branch when files change or the user asks for edits later.
- **Starting point.** Reading the remote changes only remote-tracking refs.
- **Folder browser.** `GET /settings/fs/browse` lists only the immediate, visible, non-sensitive subdirectories of one folder. It returns no files, never scans recursively, and is not available to the main assistant.
- **Refused paths.** Filesystem roots, `$HOME`, OS directories, credential stores and Quokka's state directory.
- **Projects with several folders.** The task folder holds each repository's worktree, a link to each ordinary folder, and an `AGENTS.md` written by Quokka that states the boundary of each. Cleanup removes the links and never what they point to. Standalone `local_mount` entries from older versions become projects with one folder.
- **Push.** `git push origin <branch>`, honoring a configured push refspec such as Gerrit's `refs/for/…`. A worktree shares its `.git` with the checkout it came from, so when the task starts Quokka records each repository's push URL (`git remote get-url --push origin`), push refspec configuration and hooks. If any of them changed by the time it would push, the card is void and nothing is pushed.

## 3. Turns and sessions (PRODUCT 3.2)

- **Streaming.** Text and reasoning arrive as ephemeral `task.draft` events, which are sent again after a reconnect. They are committed as interleaved `thought`, `text` and `tool` segments. Tool steps have the category `read`, `search`, `edit`, `command`, `web` or `mcp`.
- **Reading the record.** `GET /tasks/{id}/steps` returns every step; `limit` keeps the newest that many and `prose=false` leaves out `text` and `thought`. Clients add live steps to what they read. They keep them for running tasks and the five others updated last, drop them all on a full resync, and read the record again when a task's live steps go away.
- **Resuming.** `pi` resumes its task-scoped session file, Codex uses `thread/resume`, Claude Code `--resume`, and ACP runtimes `session/resume` when they advertise it, otherwise `session/load`. A saved session that cannot be resumed fails the turn; a fresh session is never started silently.
- **Watchdog.** It reads the ledger and makes no model calls. Thresholds: 10 minutes without progress while running, 5 minutes while queued, 5 failed tool steps in the current turn, or 5 worker approval cards within 10 minutes outside the confirm floor while the worker runs in an autonomous mode. Tasks waiting on a card are skipped for stalls, and tasks in `pending-next` or `watching` for the card burst. The main assistant sees active alerts through `get_status` and `read_task`.
- **Denied with nothing to say.** A turn that ends without text after a permission was denied, expired or blocked is recorded as `failed` with that reason, whatever stop reason the CLI returned.

## 4. Deciding whether a task is finished (PRODUCT 3.2)

`TaskClosure` has the stages `pending-next`, `watching`, `settled` and `discarded`. After each turn the daemon decides, never a file the worker wrote about itself. It uses two signals:

1. **Unlanded changes (mechanical, this turn only).** It fires only when the work is in an isolated git worktree and this turn left uncommitted edits (`dirty`), or new commits ahead of a configured `origin` (`hasRemote && unpushedCommits > 0`). It does not fire for in-place folders, files of a standalone workspace, repositories without a remote, or turns without new git changes. It does not fire either for clean commits the user asked to keep local: the last thing the user said about pushing decides, and text quoted from GitHub does not count.
2. **Closure Judge (a model without tools).** It sees the user's prompt for this turn, a bounded excerpt of the reply, the workspace delta and the names of enabled capabilities. It answers `settled` (the default), `needs_decision` or `needs_boundary_action`. On a timeout, an error or no model, the task is done unless the first signal fired.

Next actions are data (`DynamicNextAction`), one to three per task, dispatched through `POST /tasks/{id}/next`. Each goes to one of two places inside the same task: the task's worker, or an existing task tool such as `task.push` or `task.create_pr`. Both pass the approval gate. When the user's own request already asked for the follow-up step, Quokka may raise its confirm-floor card in advance, in place of the review item. A negated instruction never does this.

## 5. Routines (PRODUCT 3.3)

After a start, the scheduler waits 20 seconds before it looks for due routines, so plugins and connections can settle. A quiet check answers `[QUIET]`; its run is stored in `routine_run` as already read. A check is given both its scheduled time and the current time, plus its previous state summary (`<previous-state>`) and optional `stopCondition` / `expiresAt` bridged through `open_loop`. Checks may optionally end with a `[STATE: ...]` line to update their remembered state summary and a `[SETTLED: ...]` line when their `stopCondition` is met, which settles the loop and disables the check automatically. The main assistant's `schedule_followup` tool creates a bounded one-off read-only follow-up (`expiresAt <= 7d`, `autonomy_ceiling = D1`, max 10 active follow-ups) through the approval gate.

## 6. Context and memory (PRODUCT 3.4)

- The ledger keeps the whole record in SQLite. Every model request is budgeted against the model's context window: older large tool outputs are folded in the model's view only, trimmed turns are summarized once in the background into append-only leaf chunk summaries (`depth = 0`, never summary-of-summary), and `buildAssistantContext` reserves the leaf-epoch budget (`<= 15%`) before trimming the live window so `messages[0]` stays prefix-stable for Prompt Caching.
- Memory nodes are scoped by path: `user/profile`; `repos/<owner>/<name>` (for a local repository, the name its Git `origin` remote gives via `originRepoName`, or `repos/local/<alias>`); `projects/<slug>` for conventions shared by a project's repositories; `topics/<slug>`. All stored text passes through `redact()`, worker prompts escape `</quokka-memory>`, and assistant `save_memory` / `forget_memory` operations set `noStandingGrant: true` (`once` / `deny` only, never bypassing the Auto judge via standing grants). `save_memory` runs without a card (`userRequested`, audited as `decidedBy: request`) when `asksToRemember()` matches the trigger message, that message carries no attachment, quote, report or warm context, and no tool outside `FIRST_PARTY_TOOLS` ran in the reply; block and ask rules come first, and the undo spec `memory.restore` refuses once the entry changed. Settings supports manual creation via `POST /api/memory`.
- The frozen L0 index carries `user/profile` in full (at most 2,000 characters) and the abstracts of other active nodes within 1,500 tokens.
- A candidate node keeps its observations apart in `memory_node.facts` (migration 57, `facts.ts`): text, evidence, first and last sighting, and `sourceRefs` for each. Evidence rises only with a source the fact does not have yet. A fact with evidence of at least 2 across the promotion span is appended to the active node; the rest stay candidates, and a merge past the size limit is skipped. Candidates from before the migration start over with one sighting per line.
- `user_saved` (explicit saves and edits in Settings, kept when Dreaming supersedes them) exempts a node from the 30-day archive; `last_used_at` is set by `read_memory` and counts as use.
- Dreaming runs on first-party signals only (with bounded `<existing-memory>` prompts, startup recovery of interrupted `running` runs, exponential backoff after auto-run failures, tie-breaker cursors, and hallucinated `sourceRefs` filtering), purges superseded/candidate history on `archive`, and may also record tentative prospective intentions as `candidate` `open_loop` rows (`provenance = 'inferred'`, hard-locked to `D0–D1`).
- Track A idle precomputation (`WarmPrecomputer`) runs independently of the Dreaming toggle (`proactivity.warmPrecompute.enabled`), waits for the conversation to stay idle past `IDLE_FOLD_MS` (6 minutes), records token usage under `warm-precompute` (migration 56), and gathers strictly read-only evidence into TTL-bounded `warm_context` rows (12 hours). Matching unconsumed capsules (at most 2, stopword-filtered keyword/token overlap with specificity thresholds, zero extra model calls) are appended once to the tail of the latest user turn as `[warm-context]` (escaped with `escapeClosingTag`) and reset to unconsumed when refreshed via `upsert`, following the same pattern as `[reports]` so `systemPrompt` and earlier turns remain byte-identical for Prompt Caching.

## 7. Runtimes (PRODUCT 4)

### Main assistant

- It runs in-process on `pi-agent-core`. Credentials are passed to pi explicitly and never picked up from the environment. Requests name neither pi nor the user's machine.
- Gateways speak the OpenAI Chat Completions protocol (`/v1/chat/completions`). `/v1/models` fills the picker on demand; any typed model or routing-group ID is accepted.
- `quokka assistant` sets up a key or gateway without a browser and reads the key without echoing it.
- The background fast model always runs with thinking off and never overwrites the main model's vision metadata.

### Workers

Every worker sits behind one `WorkerRuntime` interface.

| Worker | How it runs | Native approval modes | Worth knowing |
|---|---|---|---|
| `agy` (ACP) | `agy acp`, with `AGY_CLI_DISABLE_AUTO_UPDATE=true` so an update never replaces it mid-turn | `default`, `accept-edits`, `auto` (default), `full-access` | The first three run with `--sandbox`, and the mode is set with `session/set_mode`. `full-access` uses `--dangerously-skip-permissions`, and prompts that still come are answered by the client and recorded |
| `codex` | `codex app-server --stdio`, with the user's own `$CODEX_HOME` | `untrusted`, `on-request` (default), `auto-review`, `full-access` | Answers are `accept` or `decline`. Staged images are passed natively |
| `claude` | `claude -p`, streaming JSON both ways | `default`, `acceptEdits` (default), `auto`, `bypassPermissions` | `--setting-sources user`, because print mode would otherwise run hooks from the repository's `.claude/settings.json` without asking. The "always allow" rules it suggests are never sent back. Tools that wait for a terminal or leave the workspace are off |
| `pi` | `pi --mode rpc -e <quokka-bridge-extension>`, without writing to `~/.pi/` | none | The user's `models.json`, sign-ins, skills and extensions work as they are |

- Versions come from `--version`. The official update commands are `agy update`, `pi update --self --no-approve`, `codex update` and `claude update`.
- **ACP.** Permission requests are answered only with `allow_once` or `reject_once`. An agent's own request to change mode (`acp.switch_mode`) is always refused. When a runtime does not support the chosen mode, that is recorded instead of drifting silently. MCP calls proxied over ACP are classified as `acp.mcp` (`worker_external_tool`), not as shell commands. Images go inline when the agent advertises `promptCapabilities.image`, otherwise as paths under `.quokka/attachments/`.
- **After the fact.** What a worker did by itself is recorded as `auto_allowed_worker_autonomous` or `auto_allowed_workspace`. A command counts as an external write unless every part of it is a program known to only read.

### Attachments and images

- Files are checked by magic bytes or strict UTF-8. HTML, SVG and executables are refused. `.quokka/attachments/` is excluded from commits.
- `GET /tasks/{id}/image` serves raster images from a workspace after checking their bytes. Absolute workspace paths in a reply are rewritten to relative ones.

## 8. Plugins (PRODUCT 7)

- **Local MCP servers** run through `@earendil-works/pi-mcp` in their own process, with a minimal environment allowlist and process-group teardown. Their secret variables live in `secrets/plugin-<id>-env.json` and are deleted with the plugin.
- **Remote MCP servers** use Streamable HTTP (JSON and SSE), and OAuth 2.1 with PKCE and dynamic client registration, or a bearer token the user supplies.
- **MCP Gateway.** Workers reach enabled plugin tools and read-only skill queries at `/mcp`, which listens on loopback only. Each turn of a task gets its own bearer token, revoked when the turn ends. Upstream credentials never leave `secrets/`. Grants may carry `capability: 'read-only'` (used by unattended Track B preparation), which mechanically refuses any non-`read-only` plugin tool before the approval gate.
- **Skills** are stored in `stateDir/skills/`, and the user's own in `~/.agents/skills/` are only read. The main assistant sees names and descriptions and expands one with `read_skill`. Workers get them staged under `.quokka/skills/`, outside git.

## 9. Devices and SSH (PRODUCT 6)

The desktop app reaches a remote daemon through the system's `ssh` client, with the user's `~/.ssh/config` and `ssh-agent`, and stores no SSH keys or passwords. It checks that the daemon runs, gets a credential of its own with `quokka devices issue-ssh`, and forwards traffic through a loopback proxy, so the window keeps one origin when the tunnel reconnects.

JSON answers and the web app's text files of 1 KB or more are sent with gzip when the client accepts it. Event streams never are, because compression would hold events back; images and archives are compressed already.

## 10. Proactivity kernel (PRODUCT 3.3, 3.4, 5)

Migrations 53–55 add nine domain-agnostic tables to the SQLite ledger without altering `approval` or `audit` immutability triggers:

- **`event_inbox`** (`EventInboxStore` + single-active `InboxWorker`): durable queue for `observer_delta`, `timer_due`, `approval_resolved`, `task_ended`, `idle_entered`, and `manual_trigger`. Supports idempotent `dedupe_key`, short-window burst merging via `coalesce_key` (15 s default), startup crash recovery (`processing -> pending`), exponential retry backoff, and `dead` lettering after max attempts.
- **`observation_snapshot`** (`ToolDiffObserver`): deterministic JSON normalization (stripping volatile keys such as timestamps/request IDs and sorting keys) plus SHA-256 fingerprinting over any enabled plugin/product tool declaring `effect === 'read-only'`. Unchanged fingerprints consume zero tokens; changes atomically update the snapshot and enqueue `observer_delta`, whose excerpts hold only the fields that differ (`state-diff.ts`), measured from the state before the burst when events coalesce. Check routines, `schedule_followup`, and confirmed Dreaming loops automatically infer bounded read-only `tool_diff` cues (e.g. GitHub PR/Issue or Actions runs) when referenced, and `TaskWatchReconciler` bridges non-terminal open PR progress deltas into `recordObservation()`.
- **`open_loop`** (`OpenLoopStore` + `OpenLoopEngine`): unified prospective-memory and watch state machine (`candidate`, `active`, `waiting_deferred`, `dormant`, `settled`, `archived`) bridging check routines (`legacy_routine_id`), task watches (`task_id`), `schedule_followup` one-offs, and first-party Dreaming candidates (`provenance = 'inferred'`, hard-locked to `D0–D1`).
- **`deferred_call`** (`DeferredCallManager`): persists unattended tool calls that hit the approval gate alongside the immutable `approval` row (default 24 h TTL) and immediately releases the check lane. Waiting approvals backed by a non-expired `deferred_call` are preserved across daemon restarts (not voided by `voidLeftovers`; their expiry timers are re-armed on startup). Answering the card atomically enqueues `approval_resolved` into `event_inbox`; the consumer re-verifies `stillCurrent` (voiding via `gate.voidApproved` if stale), executes the exact approved or edited operation, settles audit, and appends a follow-up note to the routine run / open loop.
- **`warm_context`** (`WarmPrecomputer`): idle read-only precomputation running after `IDLE_FOLD_MS` (6 minutes) with hard caps (max 8 runs / 24 h, max 4 strictly `read-only` tool calls per run, 30 s wall timeout, 12 h capsule TTL), preferring `fastRuntime` and aborting immediately on a new user message.
- **CaMeL structural isolation (`camel.ts`, `mcp/gateway.ts`):** `QuarantinedReader` extracts a strictly bounded typed fact schema (`QuarantinedDeltaFacts`) from untrusted external deltas with zero tools, preferring `fastRuntime` (local Ollama / LM Studio at zero cloud cost) and falling back deterministically when offline. Untrusted facts carry explicit taint metadata and can never elevate `autonomy_ceiling`, bypass Confirm Floor, or write to `memory_node`. `buildHermeticWorkerEnv` strips credential/proxy variables from background prep sandboxes, and `QuokkaMcpGateway` enforces `capability: 'read-only'` tokens mechanically before the gate.
- **Constrained POMDP decision core (`decision.ts`):** evaluates sanitized facts against first-party loop state, the active versioned `TypedProactiveSpec`, empirical Beta-smoothed `P(Act)` from `proactive_ledger`, active-conversation focus cost, Option Value of Waiting (`wait` schedules a bounded `timer_due` re-evaluation when signals are still settling; a `wait` does not count as having surfaced the change, and a timer for a state that has since changed is dropped), Value of Inquiry (`inquire` asks one clarifying question when stakes and ambiguity are both high), daily interrupt/prep budgets, and the six-state action space (`silent`, `wait`, `precompute`, `inquire`, `prepare`, `interrupt`). Each decision stores a compact sanitized `context_json` replay snapshot on `proactive_ledger`.
- **Track B preparer (`preparer.ts`):** for explicit loops with `autonomy_ceiling >= D2`, runs strictly read-only evidence synthesis (never touching in-place folders, never executing writes) to produce either a `prepare_ready` diagnosis paired with a `warm_context` capsule or a deferred Confirm-Floor approval card pinned to the current snapshot fingerprint.
- **`proactive_outbox` (`OutboxDispatcher`, `outbox.ts`):** decouples decision from delivery. Holds non-critical `inquire`/`prepare_ready` items in `deferred_focus` while the user is actively chatting (focus window driven by the active `TypedProactiveSpec`), surfaces ready items as Needs you entries (`source = 'proactivity'`, id `proactive:<id>`; an `interrupt` sets `notify`, which clients turn into a system notification), and folds `digest` items deterministically into `composeBrief()`. Engaging with a proactive Needs you item (asking the assistant about `proactive:<id>` or running its action) settles `proactive_ledger` to `acted` (preserved if later cleared), expiring overdue unacted items settles `expired`, and dismissing an unacted item updates `proactive_ledger` with decaying entity suppression and triggers the One-Way Trust Safety Valve (automatically downshifting `autonomy_ceiling` by one tier after two consecutive dismissals).
- **Typed Proactive Spec & Counterfactual Evolution (`spec.ts`, `replay.ts`, `evolution.ts`, `proactive_spec`, `proactive_evolution_run`):** stores immutable, strictly schema-bounded `TypedProactiveSpec` versions. The built-in `interruptUtilityThreshold` is 0.15: with no history a high-severity change is worth 0.19, and one dismissal brings it to 0.11 (migration 57 corrects the earlier built-in 0.2, under which nothing below critical could interrupt). Periodically while idle (weekly by default, or on demand via API), `SpecEvolutionEngine` reconstructs real 14-day outcomes from `proactive_ledger.context_json`, combines them with 5 built-in safety red-line probes, generates candidate refinements (frontier model with zero tools + deterministic coordinate search fallback), and gates every candidate on counterfactual replay (`safetyViolations === 0`, `criticalMissed <= baseline`, `falsePositiveInterrupts <= baseline`, `netUtility > baseline + 0.25`). Strictly tightening/quietening refinements auto-adopt; any boundary-expanding refinement (`isBoundaryExpanding`) stays `candidate` behind a Confirm-Floor deferred approval card (`proactivity.spec.activate`) with diff and replay scorecard. Any active spec can be rolled back in one step.
- **`proactive_ledger`**: records precompute hits, deferred resolutions, surfaced items, decision replay snapshots, and decaying suppression windows.
- **Control endpoints:** `GET /api/proactivity/loops`, `POST /api/proactivity/loops/{id}/confirm`, `PATCH /api/proactivity/loops/{id}`, `DELETE /api/proactivity/loops/{id}`, `GET /api/proactivity/warm-context`, `DELETE /api/proactivity/warm-context/{id}`, `GET /api/proactivity/outbox`, `POST /api/proactivity/outbox/{id}/dismiss`, `GET /api/proactivity/stats`, `GET /api/proactivity/spec`, `POST /api/proactivity/spec/rollback`, `GET /api/proactivity/evolution`, and `POST /api/proactivity/evolution/run`. Housekeeping prunes expired `warm_context` rows and aged terminal `event_inbox`, `proactive_outbox`, and `proactive_ledger` entries while never pruning `audit` or active/archived `proactive_spec` history.

