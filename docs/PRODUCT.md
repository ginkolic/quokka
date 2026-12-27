# Product definition (draft)

> See [VISION.md](VISION.md) for the vision, [DESIGN.md](DESIGN.md) for how things look, and [ARCHITECTURE.md](ARCHITECTURE.md) for how they work inside. This document defines behavior by capability, as the shared product reference for web, desktop, mobile and chat channels. It is not a feature inventory or an implementation plan. Behavior that is decided but does not exist yet is marked **(not built yet)**; everything else describes the product as it is.

## 1. Users

- **The author (first user):** a developer who works with GitHub and coding agents every day and wants to keep work moving away from the desk.
- **Technical individuals (open-source users):** already have one or more subscriptions (Claude, ChatGPT and others) or API keys, are happy to install and configure it themselves, and care that their data stays local.

The first version is not for teams or enterprises.

## 2. Concepts

| Concept | What it is |
|---|---|
| **Main assistant** | The one thing the user talks to. Always on; understands requests, breaks them down, routes work to the right worker, reports progress and keeps **Needs you** in order. **It never operates the computer directly**: it uses only the product's own tools and delegates open-ended execution to workers. |
| **Task** | One concrete job the main assistant hands to a worker, with a goal, progress, a result and a record. Beside its status it has a closure state: waiting for a next step (`pending-next`), waiting on something outside (`watching`), `settled`, or `discarded`. A task works on no repository (standalone workspace), on a local folder, or on a set of repositories with no primary one and no fixed limit. |
| **Repository** | A git repository a task can work on. It comes either from a plugin that provides repositories (GitHub `owner/name`, cloned into Quokka's own state directory) or from a **local repository** the user registered in Settings (any git checkout on the machine, including ones hosted on a company's own git server). Once a task has it, both kinds behave the same. |
| **Project** | A named group of one or more local folders (Git repositories, ordinary folders, or both) that the user allowed in Settings → Projects. |
| **Assignment** | One piece of a task given to one agent: "claude drafts the plan", "codex implements it". A task has one or more, in order. See "Several agents on one task" in 3.2. |
| **Worker** | The agent that carries out one task. Started per task, runs in the task's workspace (isolated for a repository, in place for an ordinary folder), ends when done, and can run in parallel with others. Every side effect happens in a worker or in a product tool. |
| **Runtime** | The agent actually running behind a worker or the main assistant: pi (API keys, OpenRouter, local models), Claude Code, Codex and so on. Replaceable. |
| **Needs you** | Everything waiting on the user: approvals, questions, tasks whose turn finished with unsettled deliverables or pending next steps (`review`), and items from event sources. Surfaced directly on the Living Quokka anchor (the product's single count badge) and in Conversation, with a dedicated Needs you view when needed. |
| **Event source** | An outside source that creates Needs you items and starts tasks. It comes from a plugin; in the first version, GitHub. |
| **Routine** | A task that starts by itself on a schedule or a condition: a daily brief, a periodic check, a reminder. |
| **Approval** | A worker or product tool asking the user's permission before an action with an effect. |
| **Plugin** | Everything that reaches an outside service or someone else's program: an event source, a chat channel, a worker runtime, tools from an MCP server. The user turns on only the ones they use. See section 7. |
| **Catalog** | The list of plugins the user can choose from: a static file, never a service of ours. |

## 3. First-version scenarios

### 3.1 Needs you, with GitHub as the first source

- GitHub is a plugin. First setup offers it when `gh` is signed in; everything below works only while it is on.
- Pull the user's GitHub notifications (review requests, CI failures, mentions, issue assignments and so on) together with open issues assigned to the user (so self-assigned issues still appear even when GitHub does not emit a notification for the user's own action, deduplicated against unread notifications).
- The main assistant sorts the items, merges notifications about the same thing, says in one line why each needs the user, and suggests an action.
- The user acts on an item directly: hand it to a worker ("fix this CI"), ask the main assistant to draft a reply, mark it done, or dismiss it.
- Outgoing replies (comments, reviews) count as public posting: the user confirms the exact content.
- **Done** marks the GitHub notification read, as the user, so the item leaves everywhere. An assigned open issue without a notification thread does not offer Done, because closing an issue stays an explicit action; it leaves by itself once it is closed or unassigned on GitHub.
- **Dismiss** only hides an item in Quokka, until GitHub reports something newer on the same thread or issue. A recent dismissal can be undone at once, on any device.
- Repeated GitHub Actions failures on the same repository and branch merge into one item, and Done marks every merged thread read. Passing runs are left out.
- A group of event-source items can be marked done or dismissed together. The user's own press raises no card, but block rules still apply and it is recorded. Batch Done covers notification threads only. When the main assistant does either, it asks on a card first.
- Approval cards are answered, never dismissed or cleared in a batch.

**Done when:** a new user who has signed in to `gh` and turned on the GitHub plugin sees sorted GitHub items in Needs you, and can send a fix task straight from a CI failure.

### 3.2 Task delegation and supervision

#### Starting a task

- The user describes the work in plain language. Simple questions and single queries or proposals through a plugin stay in the conversation. Open-ended work (computation, files and data, research in several steps, skills with scripts, coding) goes to a worker.
- Tasks are created through the main assistant in Conversation, from Needs you items, or by routines. There is no separate form for a new task and no mode to switch.
- **With or without a card.** Starting a task goes through the approval gate (section 5). It starts at once, with its live card under the assistant's reply, when:
  - in **Auto**, someone is watching and the approval model confirms that the user's own words asked for this work on this target; or
  - in **Full access**, someone is watching and no "ask me next time" rule matches.
- Otherwise a start card waits for the user: in **Ask**, when the request is ambiguous, casual or has drifted from the target, when an earlier proposal is being revised ("改一下"), and whenever nobody is watching, such as in a scheduled check.
- **What the worker is told.** The main assistant passes on what to achieve, never how. The attachments, the quoted messages and the earlier turns that matter go along word for word, as reference data and not as the user's request. Up to three earlier tasks can be attached as context.
- **The start card** says what the task will work on and how it is kept apart: a branch, a detached copy, or 原地修改（不建分支） for a folder changed in place. It names the context that goes along (带入), which can be read on demand. The user can edit the goal before pressing Start, and the edited text is what they confirmed. "改一下" keeps everything attached.

#### Projects and references

- In Settings → Projects the user manages the local folders tasks may use. **New project** opens the system's folder picker, or a directory browser on the web, a phone or a remote connection, and creates a project named after the folder in one step.
- A folder in a Git repository is protected by default: tasks work in an isolated checkout, on a branch or read-only. An ordinary folder is always changed in place, because an external CLI cannot reliably be kept from writing there.
- A Git repository that git cannot open (it belongs to another user, git is not installed, its `.git` points nowhere) is refused with the reason. It is never taken for an ordinary folder, so its files are not changed in place without the user knowing.
- The user can rename a project, add and remove folders, and make a repository read-only. Adding, editing and removing projects are the user's own actions and are recorded. Sensitive places (the home folder itself, system directories, credential stores, Quokka's own state) are refused.
- The main assistant sees names, modes and availability, never real paths. Settings shows the user the paths.
- A task on a project with one folder works on that folder alone. A project with several gets one task folder with every member in it and a note that states the boundary of each. Pushing covers the repositories only, and cleanup never deletes the user's own files. One writable ordinary folder is enough for the whole task to count as one that cannot be undone.
- **References in the composer.** Plain language is enough, but the user can attach one project or repository with `@` and up to three skills with `/`, or pick them from the `+` menu. They show as removable chips and, once sent, as a quiet line above the message. A chosen project or skill is binding for the main assistant. It counts as the user's own words, and never lowers the confirm floor or the care taken with folders changed in place.

#### The workspace

- **Starting from current code.** A new task on one of the user's own repositories first reads the remote branch the checkout follows; the user's branches and files are never touched. A checkout that is merely behind starts from the remote's newest commit. One with commits of its own starts from those. The task's steps say when the starting point moved, differs or could not be checked, and in the last two cases the worker is told to say so in its answer.
- **No branch until one is needed.** A review, an audit or a diagnosis runs in a detached copy and leaves no branch behind. If files change, in this turn or a later one, the task gets a branch by itself. No task is locked to read-only because of how it started.
- **Pushing.** Each repository is pushed with its own git configuration, so Quokka needs no knowledge of the git host and never shows remote addresses. One card covers every repository that has new commits; the others are not pushed, so no empty branches appear. Each is pushed on its own, the card reports each result, and retrying the failed ones raises a new card. If a repository's push address, push configuration or hooks changed since the task started, the card is void and nothing is pushed.
- **Cleanup** is off by default. Turned on, it removes the workspace and branch of an ended task that is settled or discarded after the number of days the user chose. Whatever exists nowhere else stays: uncommitted changes, commits that are not on the remote, and files the task made outside its repositories. The task then says so and offers manual cleanup. Apart from this setting, empty workspaces and clean copies without a branch are removed after 7 days. A follow-up on a cleaned-up task starts a fresh session with the context of the earlier turns, on the latest code.
- The event history keeps a month; the audit trail is kept for good.

#### While it runs

- From any device the user can follow live progress, answer questions, handle approvals, send instructions or stop the task. While a turn runs, its live narration stays visible; once a turn settles normally, the main stream keeps its final conclusion while thoughts, intermediate narration and tool steps remain in causal order under Execution Steps.
- **A task is one thread bound to its workspace.** Follow-ups continue the worker's own session, so it keeps what it knows. If a saved session cannot be resumed, the turn fails and says so, and offers **用新会话继续**, which goes on in the same workspace with a summary of the earlier turns. A turn that runs in a new session is marked as one.
- **New instructions queue by default** while a turn runs or waits on an approval, and can be withdrawn. The user can also **interrupt**: that stops the current turn, takes back its waiting cards and starts the next turn in the same workspace.
- **Watchdog.** When a task makes no progress for too long, keeps failing the same way, or raises an unusual number of approval cards while its worker runs on its own, one alert appears in Needs you and a quiet notice in the conversation. The task is never stopped by this. The alert goes away once the condition is over.
- An ended task can go on with a new instruction, or run again as it was. One that failed before it had a repository or workspace cannot, and says so. Stopping a follow-up on a finished task stops only that turn; the task stays done and keeps its result.

#### When a turn ends

**Done is the default**, so Needs you stays a short list of real decisions. After each turn Quokka itself decides how the task stands, the same way for every kind of work:

| State | When | What the user sees |
|---|---|---|
| **Done** | The turn left a reply or work that succeeded, and nothing below applies. An optional offer at the end of a reply ("要不要顺便修复") does not keep a task open | No Needs you item. Files, changes and branch stay on the task |
| **Needs a next step** (`pending-next`) | This turn left changes in an isolated checkout that are not committed, or committed but not on the remote; the worker stopped halfway for a choice or missing input; or the user asked for a step that needs their confirmation, such as a push | One Needs you item, with one to three next steps |
| **Waiting outside** (`watching`) | The work depends on something outside, such as CI on an open PR | Nothing in Needs you. It comes back if it needs the user, and settles by itself when the condition is met |
| **Failed** | The turn ended without a reply after its last action failed or a permission was refused, or it did nothing | The reason and a retry, never a false "done" |

- Commits the user asked to keep local ("不要推送") leave the task done. They are kept from cleanup, and no next step suggests the push.
- Unattended checks, and tasks the user closes, are done without a Needs you item.
- **Next steps** come from the task itself, not from a fixed list. Each says what will happen and whether it asks for confirmation. Pressing one continues inside the same task, through the approval gate, and never posts a message in the conversation for the user. None runs without a press. When the user's own request already asked for the follow-up ("fix it and open a PR"), its confirmation card may be waiting right away.
- Two closing actions are always there: **标记完成** and **放弃并清理**.

#### The result

- A task hands back a one-sentence conclusion, the full reply, and what it changed or made. Each turn keeps its own reply and steps.
- **On the task page** are the changes, the files the task made in its own workspace, and the sources it read, opened in place. A link to such a file in the reply opens the same view. A task without a repository also lets the user take the files out: **全部下载** as one archive on any device, **打开文件夹** in the desktop app on the same computer. The main assistant points there and never handles real paths. A task in the user's own folder, or one with changes to review, gets no extra file list.
- **In the conversation** each task has one result card, where the task began: its true status (完成 only when nothing is left to decide), the conclusion, one or two key facts, next steps or a way to go on, and a link to the page. Up to two earlier rounds keep one line each, so a follow-up never hides the answer it followed. When the conversation has moved on, the newest result is also shown where it arrived, every time the task ends. A result right under its card, or a task the user stopped, adds nothing.
- A channel that cannot replace what it sent, such as Feishu, gets only a task's first ending.
- The main assistant sees the summary and the names of the files on the user's next turn. It can read a task's files and changes, continue the task, or propose the push on a card. It points to the result card instead of promising to report back, because nothing makes it speak again when a task ends.

#### Research and coding

- The main assistant has web search and reading by default, and workers run with the user's own configured tools, skills and extensions, so "research this and write a report" is an ordinary task.
- The **coding pack** builds on this scenario: isolated workspaces for one or more repositories, reviewing changes, pushing and opening PRs. Pushing works for any repository. Cloning remote repositories and opening PRs come from a plugin that provides repositories, GitHub first: a PR is offered only for a repository whose `origin` is on that plugin's host while the plugin is on, local repositories included. Other repositories end at the pushed branch. Without such a plugin, tasks still work on local repositories.

**Done when:** the user describes a coding task on the phone, a Claude Code worker completes it in an isolated workspace, and the user receives and approves the push on the phone.

#### Several agents on one task

> Built: up to five agents on one task, named when it starts, added later or brought in by an agent at work, working in turn or at the same time.

The user can split one task between agents in plain language: "let claude draft the plan, then hand it to codex to implement". It stays one task, with one goal, one page, one card and one result. What is added is the **assignment**: what to do, which agent does it, and which earlier assignments it needs.

**Who decides**

- The user names the agents, or leaves the choice to the main assistant. The main assistant only proposes assignments; the daemon checks them and decides what runs and when. No agent leads the others.
- The user's go-ahead covers the assignments they asked for or saw: which agents, what each one does, and where. If the main assistant wants to add an agent or an assignment beyond that, it asks first.
- Whether a task starts without a card follows section 5, as for any task. In **Auto**, the approval model checks the whole lineup against the user's own words, not only the goal and the target. When it fits, the task starts without a press on Start.
- Starting covers the work only. Pushing, publishing and everything else that asks today still asks, and each external CLI keeps its own permission requests.

**Running**

- An assignment starts by itself once the ones it needs are done and the workspace is free. It gets their output as reference data together with Quokka's verified workspace state, check results and full records under `.quokka/context/`. What another agent wrote is never treated as the user's request.
- Only one agent writes in a workspace at a time. Agents that work at the same time therefore each get a copy of it; a single review or exploratory assignment can also be run in its own isolated copy so its edits stay aside instead of changing the main workspace. See below.
- Assignments are only ever added, and the earlier ones stay in the record as they were. Asking the agent that is on the task now for changes is another turn of its own assignment, so it keeps its session and everything it already knows; asking any other agent adds an assignment. There are no loops or conditions to set up, and agents do not chat with each other.
- An instruction the user sends while an agent works goes to that agent, as today, and runs before the assignments still waiting. Those then build on its result.
- The task is judged finished only after its last assignment.

**Working at the same time**

- The user says it: "let claude and codex each draft a plan, then have claude implement the better one". It suits plans, reviews, research and comparing versions, not splitting one change into pieces.
- Each agent works in its own copy of the workspace as it was, uncommitted changes included. We chose copies over holding agents to read-only because not every CLI can be held to it, and a copy works the same for all of them.
- Nothing is merged. What counts is each agent's reply. If one changed files, they are kept beside the work (a patch for a repository, a folder named after the agent otherwise), its page says where, and the next agent is told. The copies are removed when all of them are done.
- The next agent starts when all of them are done, and gets all of their output. With no agent after them, the task's result is their replies together.
- If one fails, the others still finish. The task then fails at that point, and retrying or changing the agent runs only what is not done. Stopping stops all of them.
- What the user says meanwhile waits, and goes to the agent after them. If the user asked to look first, or nobody comes after, it goes to the last of them, which then has all the results.
- Not available for a task that changes the user's own folder in place or spans several repositories. Quokka says so before anything starts.
- An agent added later cannot join one that is already at work; it comes after it. Several added together can work at the same time.

**Adding an agent later**

- The user says it in the conversation: "let codex review that too", "when it is done, hand it to codex". It works for any task, also one that started with a single agent: what was done so far becomes its first assignment.
- While an agent works, the added one waits its turn. On a finished task it starts right away, in the same workspace. If the user wants to look first, the task waits in **Needs you** before the added agent starts.
- Adding is judged like starting: the approval model checks the added agents against the user's own words, and a standing answer covers only those agents on that task.
- A task that stopped or failed halfway takes no new agent. Its current assignment is finished first, by the same agent or another. A task whose workspace was cleaned takes none either.

**When an agent brings in another**

- A working agent can ask for others to go on after it, for example to have its change reviewed. It is told to do so only when the user asked for another agent or left that to it.
- It proposes, like the main assistant does, and the daemon decides. The request goes through the approval gate as an action of Quokka's, in every mode, and not through the CLI's own approvals. In **Auto** it goes ahead only when the user's own words call for it; otherwise a card shows the new lineup and what each agent would do. If the user refuses, the agent finishes by itself.
- The added agents start once the one at work is done, before the ones that were already planned. An agent does not wait for another's answer in the middle of its work. To act on the result it puts itself in the lineup again: `claude › codex › claude`. We chose this over running one agent inside another because stopping, retrying, approvals and the task page then work as they do for any lineup, and no agent runs where the user cannot see it.
- The task does not move on while such a card is open, so a late "yes" still counts. The card goes away if the user cuts in, stops the task, or the agent fails.
- What the agent wrote counts as the user's request only once the user approved it on a card. The limit of five covers these agents too.

**Stopping to look first**

- The next agent takes over without asking, unless the user said they want to see the result first ("show me the plan first"). Then the task waits in **Needs you** once that assignment is done.
- From there the user can hand over as is, hand over with a note, send the work back to the same agent, or stop the task. A note goes to the next agent as the user's own instruction, without another round with the first agent.
- A task waiting here still counts as active, because work is left. Stopping it keeps the workspace and everything produced so far.

**When one fails**

- The task fails at that assignment. Finished assignments and changes already made are kept.
- The user can retry it, or give it to another agent, inside the same task and workspace. The new agent picks up from the changes already there.
- An assignment whose outcome is unknown is never run again by itself.

**What changes for every task**

> **(not built yet)** "改一下" is still on the card.

- Changing a proposed task is done by typing in the composer. The new proposal replaces the waiting card, so there is never a second card that can still be started, and the separate "改一下" button goes away. If the user's message also says to start, it is judged like any other request; otherwise the new card asks.

**Done when:** the user says "let claude draft the plan and codex implement it" for a chosen repository, both run in turn in one task without another press, and adding "show me the plan first" makes the task wait before codex starts.

### 3.3 Routines and reminders

- The user creates routines in plain language: "every weekday at 9 a.m., give me a brief", "check X every hour", "remind me about Y tomorrow at 3 p.m."
- A **daily brief** ships by default, on weekdays at 9 a.m.; first setup asks the user to confirm or change the time. It covers Needs you items since the last brief, task progress (running, finished, failed), reminders due today, and routines that failed. Its result is a report like any other, and goes to Feishu while the Feishu plugin is on.
- **Results stay out of the conversation.** What a check or the brief found is a **report** kept with the routine, never a message: the conversation is what the user and the assistant say to each other, and an hourly check would bury it.
  - The Quokka panel has one row per routine, however often it ran: the latest conclusion, or the reason when it failed. A report nobody has read is announced with a word (有新报告), without a count, because a report can wait.
  - Opening a report reads it in place and lets the user step through earlier runs. **就着它聊** puts it into the composer as a reference; it appears in the conversation only once the user sends something about it.
  - The assistant is told the titles and conclusions of reports that came since the user's last message, as data, and can read a full one on demand.
  - Routine messages from before this rule stay in the conversation's history.
- A **reminder** has nothing to read: at its time it appears in Needs you and sends a system notification.
- **Unattended approvals wait instead of failing silently.** When a check or follow-up running with nobody watching needs approval, it raises a **deferred** confirmation card (kept for 24 hours by default, surviving restarts) and finishes its check right away without blocking other routines. Once the user approves it—and only if the underlying state is still current—Quokka executes the exact approved action and updates the report; if denied, stale, or unanswered past its window, nothing runs and the report says so. Confirm-floor actions always ask, as everywhere else.
- **Three kinds:** a **reminder** says its text at a time; a **check** has the main assistant carry out an instruction on a schedule, beside the conversation and without holding it up; the **brief**.
- **Stateful checks and follow-ups.** Each check keeps a compact summary of what it last observed so it can notice real changes across runs, and may carry an optional plain-language **stop condition** and **expiration time** so it settles automatically once done. When work depends on an outside change, the main assistant can also propose a bounded one-off read-only **follow-up** check (up to 7 days, capped in concurrency) through the approval gate; it appears alongside routines and settles automatically when its condition is met or it expires.
- **Quiet when OK** is an option of a check, set in conversation or on the Routines page. A run that finds nothing notable is recorded silently and never hides an earlier report that is still unread. Real findings are new reports, and failures are never silenced.
- **Schedules:** once at a time; every day at a time, optionally on weekdays or chosen days only; or every so many minutes, at least 15. Times are on the user's own clock.
- Routines only run while Quokka is open. In the desktop app, Settings → Routines offers **登录系统时自动启动** while that is off and something is set to run.
- A one-off whose time has passed is over, not paused: it is listed under 已结束 with how it ended, and runs again only when given a new time.
- **When Quokka was off at the time,** what could do the most harm late catches up the least:

| Kind | Catches up |
|---|---|
| Check | Within 10 minutes. Otherwise the run is marked as missed; a one-off also leaves a notice in Needs you, so the user can run it by hand |
| Brief | Once, within 6 hours on the same day. Otherwise missed |
| One-off reminder | Always, once, with its original time when it is more than 10 minutes late |
| Repeating reminder | Within 1 hour. Otherwise missed |

- The brief is put together by the product from the ledger, not written by a model: it costs nothing, works before a model is set up, and no outside text can steer it. Titles from GitHub and queued low-priority proactive digests show as escaped plain text in it.
- **Quiet, focus-aware delivery and feedback.** Proactive findings from watched loops pass through a bounded decision layer before surfacing: bursts still settling wait briefly instead of interrupting early, high-ambiguity items ask a single clarifying question before heavy preparation, and non-urgent findings wait while the user is actively chatting or fold into the daily brief. A finding that cannot wait also sends a system notification, from the first one on, before there is any feedback to learn from. A change put off by waiting is looked at again unless something newer replaced it. Dismissing a proactive item suppresses that entity for a decaying window and automatically lowers that loop's autonomy ceiling after repeated dismissals.
- **Self-calibrating policy with offline regression guard.** All proactive timing, focus, and interruption parameters live in a versioned, bounded policy specification. Periodically while idle, Quokka replays recent first-party outcomes counterfactually against candidate refinements and only accepts strictly non-degrading improvements (zero safety violations, zero extra missed critical alerts, and strictly higher net utility). Any refinement that expands interruption or preparation boundaries requires explicit approval on a confirmation card showing the diff and replay metrics, and any active version can be rolled back in one step.
- Creating, changing, running or deleting a routine through the main assistant goes through the approval gate. In Settings → Routines (also reached by search or 全部例行 in the Quokka panel) the user changes the brief's time, pauses, resumes, runs or deletes any routine directly, without a card. A deleted daily brief does not come back on restart.

**Done when:** the daily brief arrives on time every day, a reminder appears in Needs you and as a notification at the time it was set for, and a week of hourly checks adds no message to the conversation.

### 3.4 Context and long-term memory

- **The record is complete.** The main assistant keeps its full conversation and task record locally and never changes or discards it. Long histories are summarized only in what the model is shown, and checks run apart from the user's conversation, so they do not crowd it out.
- The main assistant can search and read past conversations, tasks and tool outputs on demand, locally and read-only.
- The user can reply to an earlier assistant message, or ask about a report, to attach it as a quote, however old. The model gets it marked as data, and the approval model never takes it for the user's intent.
- **Memory** holds durable preferences, repository and project conventions and ongoing topics, stored locally, with links back to the conversations, tasks or approvals they came from. Users can inspect, add, edit, promote, archive and delete entries in Settings → Memory, and find active entries via global search.
- Forgetting an entry, rewriting it to drop something the user asked to forget, archiving via Dreaming, or deleting it permanently also deletes its older versions and what tidying runs wrote about it.
- When the main assistant saves or forgets something, that goes through the approval gate without standing grants (`once` / `deny` only), so content from web pages or GitHub cannot write to memory without the user's intent.
  - One case needs no card: the user's own message asks to remember something, and nothing from outside came with it or was read while answering. The entry is saved at once, is listed in the audit trail, and can be undone there. Asking again would only repeat what the user just said, while tidying writes with no card at all. Forgetting always asks.
- The main assistant always has the user's profile in full, and a one-line index of everything else that it opens when needed.
- What the user saved or edited is never archived because of its age. Other topics are archived after 30 days in which nobody saved or read them.
- **Dreaming** tidies memory in the background while the user is idle.
  - It learns only from first-party signals: the user's own messages, task goals and summaries, and approvals the user denied or edited. Never from tool outputs, web pages or quotes.
  - A choice made for one request never becomes a rule, however often it recurs, unless the user says it applies from now on.
  - Tentative observations stay candidates until something confirms them. Each one is confirmed on its own: seeing one thing again is never evidence for another. A contradicted fact is superseded, and its history stays.
  - It also extracts tentative **prospective memory** (future intentions or things the user is waiting on, strictly from first-party signals) as candidate open loops that stay read-only and never trigger external side effects unless the user confirms them.
  - It is on by default once a model is set up. In Settings the user can turn it off, run it, and inspect, add, edit, promote and delete what it wrote.
- **Idle read-only precomputation (Warm context).** After the conversation has been idle past the prompt-cache fold window, Quokka may quietly fetch bounded, strictly read-only reference facts likely to help on the next turn (preferring the configured background fast model, such as a local model), under strict per-run and daily limits and short TTL expiry. It never interrupts, never triggers notifications, never performs writes, and never writes into long-term memory. Matching unexpired items are attached once to the next relevant user turn as untrusted reference data without altering earlier conversation turns; users can inspect or clear cached items in Settings → Memory.
- Starting a worker task automatically passes the user's active profile memory and (for repository tasks) each repository's memory and its project's memory as bounded reference context, with explicit precedence given to the repository's own `AGENTS.md` and the current task goal. This personal memory is distinct from the v2 Knowledge base (document ingestion and search over external files).

### A day with it

1. At 9 a.m. the daily brief sums up last night's GitHub activity, task progress and what is waiting.
2. On the phone the user says "fix the CI on #123". The main assistant sends a Claude Code worker.
3. The worker wants to push a branch. An approval card appears in Needs you, and the user approves it on the phone.
4. Someone mentions the user in a PR. The main assistant drafts a reply; the user changes one word and confirms it.
5. In the afternoon: "research the pros and cons of approach X". A worker hands back a report with sources.

## 4. Runtimes

- Both the main assistant and workers can change runtime. At first setup the product detects what the user has and picks defaults; the user can change them per role or for a single task.
- **Attachments.** The user can attach images (PNG, JPEG, WebP, GIF, when the model accepts them) and general files (text, CSV, JSON, YAML, XML, Markdown, logs, source code, PDF) on web, desktop, phone and Feishu. HTML, SVG and executables are refused.
  - General files work with text-only models too: the main assistant gets a bounded preview of recent text files, marked as data. After a switch to a text-only model, earlier images become text notes instead of breaking the conversation.
  - Attachments stay on the machine and can go along with a task.
- **Images** show the same way in conversations and tasks, on every surface: the ones the user attached, the ones in a reply, the ones a task made, and the ones a tool returned.
- **Defaults:**
  - With an API key, OpenRouter or a local model: the main assistant runs on pi with a cheap, fast model.
  - With only a subscription: the main assistant runs on pi signed in to that subscription, when the user chooses to (below); running it on the vendor's official CLI with only the product's tools enabled comes later.
  - Workers: external CLIs the user already has installed and configured (`agy`, `pi` CLI, `codex` CLI and `claude` CLI) handle all delegated tasks (coding, repository inspection, computation, attachment processing, script-bearing skills, and deep research). When no external CLI is installed on the machine, the main assistant still handles chat, Needs you, and web/plugin Q&A, and guides the user to install and configure a worker CLI when they ask to start a task.
- **Subscriptions are used through each vendor's official CLI, or through pi's subscription sign-in.** The user always signs in themselves, and the product adds no sign-in of its own beyond pi's. pi can sign in to Claude Pro/Max, ChatGPT Plus/Pro, GitHub Copilot, Kimi Code and SuperGrok. Before the first press Settings says plainly that these sign-ins borrow the vendor's own app login, that the vendor's terms may not allow other apps to use the subscription, and that the account could be limited; the user decides.
- **Setting up the main assistant.** The user picks one of three ways in Settings:
  - **An API key:** OpenRouter, OpenAI, Anthropic, Google, DeepSeek, Moonshot, Z.ai, Mistral, Groq or xAI.
  - **A gateway or local server** that speaks the OpenAI protocol, with presets for Magpie, Ollama and LM Studio or a custom address. Its key is optional, and any model name can be typed.
  - **A subscription** through pi, as above. The user picks it and presses Sign in; Settings shows the vendor's link or device code and takes the pasted code when the browser is on another device.
- **Credentials** are kept in Quokka's own secrets. The key field is write-only, and a kept key or sign-in is never shown. Quokka never reads credentials from the environment or from another app behind the user's back.
- **Saved models.** Every model set up is saved, up to twenty, and **Use** switches to one without a form. Each provider keeps its own key, so switching never asks again. Deleting a model asks first; deleting the last one of a provider deletes its key, or signs out of the subscription. The model in use cannot be deleted.
- **Thinking level** offers only what the model supports, starts at the lowest and moves to the nearest supported level when the model changes.
- **Background fast model.** Optionally, one saved model takes the frequent background calls: approval checks, judging whether a task is finished, and history summaries. It never thinks, so checks stay quick. Without one, the main assistant's model does this work.
- Signing in, switching, deleting and changing the fast model are the user's own presses and go into the audit trail. `quokka assistant` sets up a key or gateway without a browser.
- **Workers are the user's own CLIs.** Quokka ships no worker of its own. It owns the workspace, the approvals, the record and the push; the CLI does the work with the user's own sign-in, configuration and skills, which Quokka does not change. It never signs in to one on the user's behalf.
- **Each worker keeps its own approval mechanism.** Settings → Workers offers its native modes and says plainly what applies. What it asks becomes a once-only card (section 5); what it does by itself is recorded.

| Worker | Asks through | Worth knowing |
|---|---|---|
| `agy` | Its own mode, from asking by default to full access | Runs in its own terminal sandbox, except in full access |
| `codex` | Its own mode, from untrusted to full access | |
| `claude` | Its own mode, from default to bypassing permissions | Has no sandbox by default, so a command that ran without a card is recorded as an external write. Hooks in a repository's own settings are not run. A task that finds it signed out says to run `claude auth login` |
| `pi` | Nothing: it has no approval mechanism, and Settings says so | Runs its own tools directly. Quokka's and plugin tools it calls still pass the approval gate |

- **Model and thinking level.** A worker follows its CLI's own defaults. The user can set another default per worker in Settings, or ask for one for a single task. The start card shows what will run, and the task page shows what ran and its token usage. A worker that does not report usage says so instead of counting as zero.
- **Version and updates.** Settings shows each CLI's version and offers **Update**, which runs that CLI's own update command when the user presses it.
- The user picks the default worker in Settings. The main assistant uses another only when the user names it for a task.
- Runtimes offer different levels of control. The interface tells the user what the current runtime supports; a runtime that cannot enforce the confirm floor does not get the tools that need it.

## 5. Approvals

### Modes

In every mode, reading and changing files inside the task's own workspace go ahead without asking. For a repository the workspace is an isolated checkout, so those changes can be thrown away. An ordinary folder is changed in place and Quokka cannot take that back, so the question comes earlier: starting a task on one counts as an action that cannot be undone, and when a start card is shown it says 原地修改. The modes differ in what happens to everything else.

- **Ask:** every action that leaves the workspace or has an outside effect asks: running a terminal command, writing outside the workspace, reaching the network, pushing, posting. Grants the user gave earlier still apply.
- **Auto (default):** an approval model checks whether an action fits what the user asked for. Actions that fit go ahead; actions that drift from the task, or cannot be undone and were not asked for, ask. Once an agent has read outside content (a web page, an email, a file, another agent's message), the approval model also checks any action that could send data out, and never treats what it read as the user's request.
- **Full access:** only block rules, the confirm floor and "ask me next time" rules can stop an action.

### What asks, in each mode

This is the single source for every piece of copy that describes approvals (Settings, the start-task card, the task page). It follows `ApprovalGate.request()` step by step; the first step that decides, decides.

| Step | Ask | Auto | Full access |
| --- | --- | --- | --- |
| 1. A block rule matches | denied | denied | denied |
| 2. Confirm floor (sending as the user, money, public posting, irreversible actions such as deleting cloud data, credential changes, any external write the main assistant starts) | asks | asks | asks |
| 3. An "ask me next time" rule matches | asks | asks | asks |
| 4. Reading or changing files inside the task's workspace | goes ahead | goes ahead | goes ahead |
| 5. Any other read-only step that stays on this machine | goes ahead | goes ahead | goes ahead |
| 6. A "for this task" or "always" grant covers it | goes ahead | goes ahead | goes ahead |
| 7. Anything else (terminal commands, writes outside the workspace, network, pushing, outside tools) | asks | the approval model decides; asks when it does not fit or cannot tell | goes ahead |

A task proposal from the main assistant skips steps 4–6: it asks in Ask, is judged in Auto, and starts directly in Full access, unless nobody is watching, when it always asks. A task split between several agents follows the same rule, judged as a whole lineup (see 3.2).

**External workers** (`agy`, `claude`, `codex`, `pi`) do not follow this table for their own tools. They follow the native mode set for each in Settings → Workers.

- When a worker's own mechanism asks, Quokka shows it as a once-only card (`once` / `deny`). The approval model and standing grants never answer it, and a card nobody watches expires without acting.
- A worker can never switch its own mode.
- Quokka's mode and confirm floor apply to the main assistant, Quokka's own tools and plugin tools, also when a worker calls them.
- The main assistant answers questions about this from the recorded state: each worker's mode, what applies to it, and a task's approvals and failures.

Copy built on this table says, in plain words: changes inside an isolated workspace can be undone, so they are not asked about (copy that also covers ordinary folders must not promise this); what leaves the workspace or cannot be undone is asked about in Ask, judged in Auto, and allowed in Full access; the confirm floor is asked about in every mode and lists the same five things everywhere. A summary of what went ahead is built from the records, never from a fixed sentence: when an external write or a step that cannot be undone went ahead, the summary says so.

**The approval model**

- It runs on the background fast model when one is set, otherwise on the main assistant's model. A cheap, fast or local model is enough.
- Without a model for the main assistant there is no approval model, so the mode is **Ask**, and Settings says that setting one up turns Auto on. A mode the user picked is kept; a picked Auto falls back to Ask while no model is set up.
- The product never runs approval checks on a subscription behind the user's back. Only when the user signed the main assistant in to one through pi does the approval model use it too, and Settings says so.
- It sees only what the user asked for (a task's title and goal, the user's last few messages, or a routine's instruction) and the prepared operation, marked as data. It never sees what the agent read.
- No known request, a failure, a timeout or an answer it cannot read all mean asking. The card then gives its reason. What it lets through is recorded as its decision.

### Order of decision

Block rules → confirm floor → "ask me next time" rules → inside the workspace and read-only → existing grants (this task, always) → mode. A block is a denial, so it comes before the confirm floor: a blocked action is never shown as a card. The table above spells out each step.

### What decisions are based on

- **Product tools** declare their effect kind: read only, local write, external write, sends on the user's behalf, irreversible, involves money, public.
- **Outside tools** (MCP and others) are judged by their declared annotations (such as `destructiveHint`), then by the verb in their name. One that cannot be recognized counts as an external write. Annotations are trusted only from plugins in the official catalog; tools from any other plugin start at external write, whatever they declare.
- **Plugin tools** declare their effect kind like product tools, and the product, not the plugin, asks the gate before running one. A plugin never sees the gate or the ledger.
- **Never by content:** an email body that says "delete" is not a delete action.
- **A worker's built-in tools** (shell, files, browser) are bounded by that CLI's own sandbox and approval mechanism, where it has them. Quokka has no sandbox of its own. It keeps repository work apart in git worktrees, and holds its own tools, pushes and plugin calls to the gate.
- **What a worker did by itself** is recorded afterwards. A step that names a path outside the task's workspace carries a quiet **工作区外** mark. Because Quokka learns of such a step only after it happened, it offers no "ask me next time"; it links to Settings → Workers, where that worker can be made to ask.

### Confirm floor

Sending messages on the user's behalf, payments, deleting cloud data (and other irreversible actions), public posting, and changing credentials. In addition, any external write initiated by the main assistant (such as rerunning CI, marking a remote notification read, proposing a task branch push, or calling an external MCP write tool) also stays on the confirm floor: because the main assistant reads both untrusted external content and private data, it may only propose external writes on a confirmation card and never executes them silently in Auto or Full access mode. For all confirm-floor actions:

- "Always allow" is not offered;
- the user confirms a preview of the exact content, and exactly that content is what runs;
- credential changes are handed to the user; the product only points the way.

### Approval cards

- They are Needs you items, handled asynchronously, and never block the conversation.
- Answers: once / for this task / always / deny. Optionally the user can ask a question on the card; a question is not a decision.
- What is approved is an immutable prepared operation. Just before it runs, the current state is checked again; if it has changed, the card is void and a new one is raised.
- A card the main assistant raises does not hold up its reply: the assistant says it asked, the conversation goes on, and the action runs once approved. A notice in the conversation then says what came of it (started, denied, failed or no longer valid), and the assistant reads it on its next reply.
- In a conversation someone is watching, the card waits for an answer. In a task nobody is watching, a live worker card expires without acting; an unattended assistant check or follow-up raises a **deferred** card (kept for 24 hours by default, surviving restarts) that runs the exact approved operation only after explicit human confirmation and a fresh state check. Unanswered cards always expire without acting. Nothing is ever approved by default.
- Unattended background preparation reads untrusted external data with zero tool privileges, runs with read-only MCP tokens that mechanically refuse any write tool before the gate, keeps credentials outside preparation sandboxes, never touches in-place folders, and still routes every confirm-floor action through a deferred confirmation card.

### Also

- **Spending limit (not built yet):** nothing in the first version spends money. The first tool that can will bring a limit that applies in every mode.
- **Two levels of control:** through Quokka, a worker can do nothing the gate would not allow: its calls to Quokka's own and plugin tools pass the same gate and the same confirm floor. What it does with its CLI's own tools follows the native mode chosen for it in Settings → Workers, which can be more permissive than Quokka's mode.
- **Asked once:** agents are told the product handles approval, so they don't ask again themselves.
- **Audit:** every action with an effect, and who approved it, is recorded and can be reviewed in Settings, newest first. Summaries of what went ahead without asking are counted from the records. They list steps that left the workspace first, fold changes inside it into one count, and can be filtered to outside steps only. The task page shows only the task's approval mode (审批方式). The main assistant can read the audit trail and the standing grants, and change neither.
- **In Settings** the user picks the mode, sees every grant in effect and takes any back, after which what it covered asks again. Each change is the user's own decision: it raises no card and is recorded.
  - A grant is either "always", for every task, or "for this task", and then it ends with the task.
  - When the user's memory names the program a grant covers (a preference against `npx` beside an `npx` grant), the grant shows that sentence, so the two are visible together. It changes no decision.

## 6. Surfaces and interface

- **Surfaces:** web, desktop (Mac, Windows, Linux) and phone (iOS, Android), all showing the same assistant and the same progress. The phone app is Android first; iOS is **(not built yet)**.
- **Feishu (Lark):** a plugin; a secondary channel for chatting, receiving the brief and answering approvals. It uses the user's own Feishu app over Feishu's long connection, so nothing listens on the internet.
  - **Setting it up is one scan.** The user presses 扫码创建并绑定 and confirms in Feishu. That creates an app just for them, binds the account that scanned and turns the plugin on. Nothing is kept if they decline or the code expires. Someone who has an app enters its App ID and Secret, and binds by sending the bot a one-time code from Settings (five minutes, works once, closes after a few wrong tries).
  - **It answers only the bound account;** anyone else gets nothing. Messages go to the main assistant, and a conversation started in Feishu is answered there. Replying to a message, card or report in Feishu is replying to it in Quokka.
  - **What always comes:** the brief, what checks found (in full, with a link), reminders, and every card waiting on the user.
  - **Cards** offer approve once and deny; other ways to allow stay in the app, and a card answered anywhere changes everywhere. Changes appear as a summary with a link to the full diff. A confirm-floor card shows its full content; when that does not fit, it cannot be approved in Feishu and links to the app.
  - Until the phone app has push notifications, Feishu is how an approval reaches the user away from the desk. Its link opens that approval in the phone app.
- **Main screens** (how they look and where everything sits is in [DESIGN.md](DESIGN.md), section 2):
  - **Conversation** is home on every surface. A new install opens on the setup view, with what was found on this computer and the model still to choose, until the user presses 开始用 or there is something to talk about.
  - **The Quokka panel** opens from the Living Quokka at the top: the hub on desktop and web, the Left Desk on the phone. It holds search, Needs you, every running task, the latest report of each routine and the recent ended tasks. The anchor itself shows what Quokka is doing, the one Needs you count, unread reports, and a lost connection; a healthy connection stays invisible.
  - **A task** has its own page with live progress. There is no task list: older tasks are found by search. A search result from the conversation opens at that message.
  - **Needs you** has its own full view for going through many items and for links.
  - **Settings** has three groups: core setup, automation and extensions, general and records.
- **Usage** counts input, cache read, cache write and output tokens for the main assistant, tasks and background calls. It is kept locally for good, without cost estimates.
- **Appearance** (theme, text size, reading width) is kept per device.
- **On the phone:**
  - A message written while disconnected waits above the composer and survives closing the app. After a restart it is marked 没发送 and goes out only when the user presses 立即发送. Signing the device out clears it.
  - Sending while a decision card waits keeps the new message and its reply in view, with the card below them.
  - A decision opens on its own page with its answers fixed at the bottom.
  - Notifications and the lock screen only open the app at the item; no decision is made inside a notification. Only things that need a decision, reminders and watched changes that cannot wait are notified, never a report. Push to the phone is **(not built yet)**, see section 9.
- **Multiple devices:** every device other than the computer Quokka runs on joins by pairing. Settings shows a QR code and link that work once, for five minutes; the user allows the new device on the screen that showed it. Each device gets its own credential, is listed in Settings → Devices with when and through which connection it was last seen, and can be revoked on its own from any other device or the command line; revoking ends its open connections at once. Pairing and revoking are the user's own actions and go into the audit trail; the main assistant can do neither.
- **Remote access** goes over HTTPS through a connection the user already has, or on desktop over the user's own OpenSSH tunnel, never through a service of ours. Quokka listens only on the computer itself.
  - Settings detects Tailscale and Cloudflare Tunnel and walks the user through turning one on. Tailscale Serve is the default: private to the user's own devices, and readable by no one else.
  - Settings says when Cloudflare can read the traffic it carries, and when a connection (Tailscale Funnel, Cloudflare) makes Quokka reachable from the whole internet. Public connections are off unless the user turns them on.
  - Over a remote connection only a paired device's credential is accepted.
  - The desktop app can also reach a remote Quokka through the user's own SSH setup, without storing SSH keys or passwords. It gets its own device credential, which is listed, recorded and can be revoked like any other.
- **Language:** the first version's interface is Chinese only, with all copy kept in one place.
- **Design:** information architecture after Persona; the calm of AI chat apps with Telegram's speed; borrow the feel, never the form. The rules are in [DESIGN.md](DESIGN.md).

## 7. Plugins

- **What stays built in:** the main assistant, approvals, the ledger, tasks, Needs you, routines, and pairing and remote access (Tailscale and Cloudflare are how the user reaches Quokka, not features). Everything that reaches an outside service or someone else's program, every worker CLI included, sits outside the core.
- **What is on at first:** plugins bound to an account, such as GitHub and Feishu, start off. The read-only **Web** plugin (search and reading public pages) starts on, needs no setup, and can be turned off. It searches through Exa's public endpoint, with Bing and DuckDuckGo as fallbacks; in Settings the user can choose Tavily, Brave Search or their own SearXNG instead.
- **Three kinds:**
  - **Bundled:** written by us, shipped and signed with the app, and run inside Quokka: Web, GitHub, Feishu, and external worker adapters (`agy`, `pi`, Claude Code, Codex).
  - **MCP servers:** a local one runs in its own process and sees none of Quokka's environment beyond what it needs; a remote one is reached only at its declared address, with the user's sign-in or token.
  - **Declarative:** skills (`SKILL.md`, in the open `agentskills.io` format) and routine templates **(not built yet)**. Skills come from Quokka's own store or, when the user turns them on, from `~/.agents/skills/`, which is only read. The main assistant sees names and descriptions and reads a skill when it needs it; workers get the enabled ones with each task. Scripts in a skill run only inside a worker, never by the main assistant.
- **Nothing else runs inside Quokka.** There is no way to load another program's code into it; a plugin from anyone but us runs in its own process or at a remote MCP endpoint.
- **What a plugin can add:** event sources, actions on its own Needs you items, tools for the main assistant and workers, worker runtimes, chat channels, repositories (cloning and opening PRs; pushing uses each repository's own git configuration), a few lines of instructions for the main assistant, and its own settings and copy. It reaches only its own Needs you items, settings and secrets, and only the command-line programs it declares (GitHub runs `gh` and nothing else).
- **Shared with workers:** enabled plugin tools and skills are available to every worker, on this machine only. A worker's access ends with its turn, credentials never leave Quokka, and every call passes the approval gate and is recorded.
- **No interface of their own:** a plugin's settings page is drawn from the fields it declares, so every plugin looks and behaves the same. Secret fields are write-only, like the assistant's key. Its copy comes from its own part of the string catalog.
- **The catalog** ships with the app as a static file and changes only with an app update. Refreshing it from a public repository, sending nothing about the user, is **(not built yet)**. The first version offers the official catalog, with remote MCP servers such as Linear, Notion, Slack, Atlassian, Figma, Sentry, Vercel, Cloudflare and Supabase, all off until the user connects them.
- **Adding your own:** in Settings the user can add a remote MCP server by HTTPS address or a local one by command, also by pasting standard `mcpServers` JSON or from a template, and remove it at any time. Its secrets are write-only and deleted with it. Such a server is never treated as official, so every tool starts at external write, whatever it declares.
- **Tool access:** every MCP plugin can be limited to read-only tools.
- **Turning on, off and removing** are the user's own actions on the Plugins page: they raise no card and are recorded. Before a plugin is turned on, its page shows what it will reach: services and addresses, secrets it keeps, the kinds of effect its tools have, and programs it runs. First setup offers the plugins whose programs it finds signed in.
- **What the main assistant may do:** suggest a plugin and link to it, never install, turn on or remove one, because that would widen its own boundary. It may propose a skill without scripts, on a confirm-floor card that shows all of it. Skills with scripts, skills from outside and removing skills stay with the user.
- **Turning a plugin off** stops its sources, removes its tools, takes back every grant for them, and clears its Needs you items. Its settings and secrets stay until it is removed.
- **Updates:** bundled plugins update with the app. Downloaded plugins are **(not built yet)**; one will be pinned to a version and checksum and never update by itself; an update that reaches more (new addresses, secrets or kinds of effect) shows what changed and stays off until the user turns it on again.
- **The confirm floor applies to every plugin.** No plugin can turn it off or pre-authorize it.

## 8. Deployment

- Runs on the user's own computer or server. No hosted edition.
- The desktop app bundles its runtime and works once installed; it can also connect to an instance on a server over a paired HTTPS link or the user's own OpenSSH tunnel.
- Data is stored locally (SQLite) and can be backed up and restored.
- **License:** Apache-2.0.

## 9. Not in the first version

| Capability | Plan |
|---|---|
| Mail and calendar | Second version, as MCP plugins from the official catalog, with the user's own accounts |
| Catalogs other than the official one | Third version, with what each plugin reaches shown before it is turned on |
| Browser automation | Second version |
| Knowledge base | Second version |
| Push notifications | Decided before they are built. A build the user signs themselves can push to APNs and FCM directly; a published app would need a relay holding its publisher's keys, so it only wakes the app and carries no content. Until then, Feishu carries approvals |
| Direct connection on the same Wi-Fi (no Tailscale) | Not planned: Tailscale already connects the phone and the computer directly when they share a network |
| Phone capabilities (contacts, calendar, location and so on) | Third version |
| Payments and finance | Not planned |
| Teams, organizations, admin console | Not planned |
