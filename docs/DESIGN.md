# Design rules (draft)

> Read with [VISION.md](VISION.md) and [PRODUCT.md](PRODUCT.md). The visual direction is **A · Quiet Ink** (section 17). Values still marked **(starting point)** get tuned while building the first screens.

These are the rules for how the product looks, reads and behaves on every surface: web, desktop, phone and Feishu cards. Every UI change follows them, whoever writes it: the author, a contributor or a coding agent.

They are rules, not suggestions. A reviewer can point at a section number and ask for a change. If a rule stops you from doing the right thing, change the rule in the same PR and say why. Don't quietly break it.

Fix what you touch. Don't restyle the app in sweeps; they conflict with everyone else's work.

Section 18 lists the rules that checks enforce. The rest rely on review.

## 1. Principles

1. **Calm by default.** The resting screen is quiet. Nothing blinks, counts or competes for attention unless the person needs to act. When in doubt, leave it out.
2. **Needs you is the heart.** The product exists so people can stop watching agents. Anything that needs a decision goes to Needs you, and nothing else pretends to need one.
3. **Show what will happen.** Before an action with an effect, the person sees exactly what it does, to what, and whether it can be undone. No vague "Allow tool?" prompts.
4. **One product.** A new screen looks like it was always there. Use the tokens, components and words that already exist. A one-off style is a bug.
5. **Name it, don't explain it.** A good label beats a paragraph. If a control needs help text to be understood, rename or redesign it first.
6. **Plain words.** Say what people know, not what the code calls it: "workspace", not "sandbox root"; "pushed the branch", not "ran git push".
7. **Every state is designed.** Empty, loading, error, offline, long text, narrow window, light and dark. Nobody ships only the happy path.
8. **Every surface is first class.** A screen is not done until it works on a phone. Desktop is not the "real" app with a cramped mobile copy.
9. **Everyone can use it.** Keyboard, touch, screen readers and reduced motion are part of the design, not a follow-up.
10. **Borrow the feel, never the form.** Other products may inspire the finish. Don't copy their signature parts, layouts or art; build ours.

## 2. Where things go

The product is **Conversation-first** — removing permanent sidebar chrome, top-level Today/Tasks tabs, and top-level Routines tabs so the resting screen stays truly calm (Principle 1), while keeping Needs you, live tasks, search, and Settings one glance or one gesture away.

| Place | What lives there |
|---|---|
| **Conversation** (对话) | The default place (`/` and `/chat`). The conversation with the main assistant, anchored at top-center by the **Living Quokka** status and navigation hub. On a new install it shows the setup view first. |
| **Task detail** (任务) | One task's own page (`/tasks/:id`), opened from a task card, the Quokka hub / Left Desk or search when deep inspection is needed. There is no task list: running and recent tasks live in the hub, older ones are found by search, and old `/tasks` links land in Conversation. |
| **Needs you** (需要你) | Dedicated full inbox view (`/today`, `/needs-you`) for batch event-source items, approvals, and deep links; individual task approvals also open directly in context via the right task panel (desktop) or decision screen (phone). |
| **Settings** (设置) | Reached via a single quiet bottom-left gear (`Cmd/Ctrl+,`) on desktop or the single sticky bottom `设置` row inside the mobile Left Desk. Organized into three semantic groups: core setup (assistant, workers, projects, safety & approvals), automation & extensions (**routines & reminders** with run reports, plugins, skills, memory), and general & records (general — combining appearance, workspace cleanup, and desktop app preferences — devices & connections, and records & usage). Legacy paths (`/routines`, `/settings/appearance`, `/settings/cleanup`, `/settings/desktop`, `/settings/audit`, `/settings/usage`) continue to resolve cleanly. |

- **No permanent sidebar or tab bar.** New features live inside Conversation, the Living Quokka hub, a task's page, or Settings — never as extra persistent chrome.
- **One count only.** Needs you, on the Living Quokka anchor, is the only count badge in the product. Nothing else shows a count badge. A status mark on the row it belongs to is fine.
- **Quiet connectivity.** Connection state is invisible while healthy (no permanent `已连接` indicator). It surfaces directly on the Living Quokka anchor (and inside the hub/desk) only when disconnected, reconnecting, or signed out; connection details live in Settings → Devices.
- **One way back.** A page has one back link, in the top bar. On a phone, a settings page goes back to the settings list.
- **No new settings by default.** Prefer a good automatic behavior. A new setting needs a reason in the PR: who needs it, and why a default can't serve them.
- **A setting has one home.** Don't add a second place to change the same thing. Routines live in Settings → Routines (and remain reachable via search and 全部例行 in the Quokka hub and Left Desk).
- **Routine results never enter the conversation.** A report is something to read when there is time, so it lives in the hub and the Left Desk (one row per routine, however often it ran) and is read beside the conversation. It is announced with a word on the resting anchor, never with a count, an accent color or a notification; only 就着它聊 brings it into the composer, and only sending brings it into the conversation.
- **Tasks open in context.** A task opened from Conversation or the Quokka hub opens in the wide-screen right detail panel (or full page with `‹ 对话` back navigation), and secondary screens (`Task detail`, `Settings`, `Needs you`) show `‹ 对话` (plus `Esc` return on desktop).

### Layout per surface (starting point)

- **Desktop and wide web:** zero left sidebar rail. Conversation sits centered in the full viewport with a frameless top region holding the centered **Living Quokka anchor** (naturally clearing macOS traffic lights on the left and Windows window controls on the right):
  - *Idle*: calm `BrandMark` and quiet `Quokka` label, borderless.
  - *Working*: animated `QuokkaEatingMark`, a single-line live task/reply summary, and a quiet 2px top-rim activity indicator (frozen under reduced motion).
  - *New report*: the idle anchor with 有新报告 in place of its name, in the same quiet color. It shows only when nothing needs the user and nothing is running.
  - *Needs you*: attentive `BrandMark` paired with the single amber `NeedsYouCount` badge.
  - *Disconnected / Reconnecting / Signed out*: subtle status mark and clear disconnect/reconnect text directly in the anchor.
  - *Hover (`~170ms`)*: gently unfolds an in-place **Peek** card directly beneath Quokka showing top Needs you items, active tasks and up to two unread reports, retracting on pointer leave.
  - *Click or `Cmd/Ctrl+K`*: unfolds the **Full Hub** in place (`~520px`, `shadow.overlay`), holding only: live Search (tasks, chat, reports, routines, settings), offline notice when disconnected, Needs you, In progress (every running task, never cut short), 例行 (each routine's latest conclusion, unread ones first and never cut short, read ones filling up to four rows, a failure in red with its reason, and 全部例行 to Settings → Routines), and Recent ended tasks (four at first, ten more with each press of 显示更早的) — no tabs and no Settings gear inside the hub. Clicking any task or report on wide screens (`>=1280px`) opens the 420px right slide-over detail panel without leaving Conversation; it holds one thing at a time. A report there steps through earlier runs with two arrows and has 就着它聊 at its foot instead of a composer of its own, since the conversation's is right beside it.
  - *Bottom-left quiet Settings button*: a single borderless muted gear button sits in the bottom-left paper margin (`Cmd/Ctrl+,`), fading gently while typing in the composer and gracefully tucking out of the composer's path on narrow widths.
  - On wide screens (`>=1280px`), `/tasks/:id` is a calm single-column reading-width session stream at rest (no permanent right sidebar rail), topped with a quiet `‹ 对话` return link in the Living Quokka top bar and a compact header holding status, title, one-line metadata, and (when artifacts exist) a quiet toggle pill. Opening workspace diffs, read sources, or execution steps from an inline artifact card or the header smoothly expands a direct wide split artifact workbench (`~54–56%`) beside the stream without modals. Settings uses its two-column section list + reading-width detail pane with `‹ 对话` return and embeds Routines under `automation & extensions`.
- **Phone:** Conversation-first with the centered **Living Quokka header** (same live states; tapping opens the Left Desk or reconnects when offline) and a pure floating bottom composer (no `[≡]` orb, no voice button). Swiping right anywhere on Conversation performs a **1:1 direct-manipulation right-push** (axis-gated so vertical scrolling never conflicts) that slides Conversation aside to reveal the full-height **Left Desk**: top Quokka mark + live Search input, offline notice only if disconnected, Needs you (tapping an approval opens `/decision/[id]`; event-source items open `/needs-you`), In progress (every running task), 例行 (as in the hub; a report opens full screen over the desk), Recent ended, and a single sticky bottom thumb-zone `⚙ 设置` entry (with Routines & Reminders and Devices & Connections inside Settings). When Needs you items wait and scroll out of view in Conversation, a quiet amber strip docks above the composer for one-handed reach. Full secondary screens (`Settings`, `Needs you`, `Decision`, `Task detail`, `Routines`) use `surface.grouped` with borderless cards and a single quiet top-left back navigation in the top bar (on `Task detail` the top-right slot holds only Stop, and is empty once there is nothing to stop; artifacts open in place from the inline artifact cards inside the stream). Background approvals and finished or failed tasks still surface via a transient top pill (`shadow.overlay`) that jumps to the target. Sheets or in-place sub-views for details, never a third column.
- **Feishu:** brief, cards and replies only; anything longer links to the app.

## 3. Needs you and approval cards

Approval cards are the product's most important component. They follow one anatomy on every surface, Feishu included.

### Anatomy

1. **What:** a verb and an object, in plain words: "Push branch `fix-ci` to `origin`", "Post a comment on #123".
2. **Where:** the target: repository, person, service, path.
3. **Preview:** the exact content or change: the comment text, the diff summary, the command. Never replace confirm-floor content with a summary; long previews collapse cleanly by default with a one-tap expand toggle so the decision buttons stay in view while the complete exact text remains inspectable.
4. **Why it asks:** one short reason: "Crosses the workspace boundary", "Sends on your behalf", "Doesn't match what you asked for".
5. **Effect:** whether it can be undone, shown as a fixed mark and word, not color alone.
6. **Who:** the task and runtime that asked, as a quiet line under the preview. On that task's own page, the runtime alone.
7. **Answers:** once / for this task / always / deny. Confirm-floor cards never offer "always". "Ask a question" sits apart from the answers.

### Layout of the answers

- **Approve once** (primary, wider) and **Deny** sit side by side. On a phone, a card that also offers **Edit** gives the primary button its own row, with **Edit** and **Deny** side by side under it, since three labels do not fit one row without wrapping.
- **For this task** and **Always** live behind a quiet "More ways to allow" disclosure; on phones, behind a "More" button.
- **Ask a question** is a text link on the same line as the disclosure. Where they fit, both sit at the far end of the answers' row, apart from the answers; on a phone they take the row below.
- The title uses the heading size in semibold. The effect (step 5) sits right under it as marks, not at the bottom of the card.
- **Where** and **why** (steps 2 and 4) share one line above the preview, so the preview stands out. Their labels, and the preview's, are for screen readers only.
- The preview uses the code face, except editable content, which is text written for people and uses the text face.
- **Confirm-floor cards** carry a fixed mark: a lock icon and "<kind> · confirm every time" (公开发布 · 每次都要确认), outlined in the needs-you color. Their exact content is inspectable in full (collapsing cleanly with one-tap expand when long); their answers are confirm, edit and deny.

### States

- **Waiting:** the default.
- **Clarifying:** a question is being answered; the card stays valid.
- **Stale:** the state changed before the answer; the card says so and offers nothing to approve.
- **Expired:** nobody answered in an unattended task; the card says nothing was done.
- **Answered:** shows the answer, who gave it and when, then leaves Needs you.
- A stale or expired card stays where it was, as a one-line card, until the person removes it: nothing ran, and they may not have seen it happen. An answered card leaves by itself after a few seconds.

### Rules

- A card never blocks the conversation.
- Never stack more than one primary button. Deny is always visible and never hidden in a menu.
- The same card answered on one device updates everywhere at once.
- Event-source items (a review request, a CI failure) use the same row style as cards, with their own suggested action instead of approve and deny.
- A notice that only has to be seen (a reminder, a missed run) has one visible action, **知道了**, which puts it away. It never says 去决定, because there is nothing to decide.
- Task review items (`NeedsYouKind.review`, tasks paused in `pending-next`) appear in their own quiet "待你决定下一步" group with an amber dot, the factual closure headline, the top recommended next action preview, and a direct navigation link to the task page; on phones, the top card of the Needs you view opens the task page rather than triggering side-effect actions from there.

## 4. Tasks and progress

- **One status vocabulary everywhere:** Queued, Working, Needs you, Done, Failed, Stopped. No synonyms. Stopping a follow-up turn on an already completed task marks only that turn as stopped and keeps the task's overall status as Done so delivered work is never masked as Stopped.
- **Active work comes first.** Wherever tasks are listed (the hub, the Left Desk, search), active tasks sit above ended ones, without adding count badges outside Needs you.
- **A task row says each fact once:** the title with one short time beside it (how long it has run, or when it ended), then the current step or result, then one quiet line. The status word is left out only when a waiting task's step already says what it waits for; screen readers still hear it. How long an ended task took, and its turns, are on its page.
- **Chronological single-session stream, inline artifact cards, bottom-anchored decisions, conversation-aligned tools and loading.** A task presents its turns as a continuous single-session conversation across every status: Turn 1 renders as the first right-aligned user bubble (with a quiet one-line origin and timestamp caption above it, without mode/mandate lock labels) just like follow-up turns; worker output renders without bubbles as clean natural-language prose (streaming live with the inline accent caret while in flight, with a quiet copy action once settled). Mirroring Conversation's calm stream grammar, all tool calls (both routine and failed tool steps), intermediate thoughts, and flat research plan/findings cards stay out of the main timeline so transient exploratory errors never clutter the stream, while an active turn waiting on work or running tools displays the same eating-leaf `QuokkaEatingMark` with a calm, tool-agnostic breathing phase label (`思考中` / `查资料中` / `计算中` / `处理中`) and live elapsed time (entering smoothly after ~2.5s on fresh turns and appearing immediately when opening an already-running task), with the task's current step, the same line the hub shows, on one muted line under it. A task that is over opens at its latest answer when that would otherwise be below the fold; one at work opens at its newest line. Full per-turn execution steps (including failed steps and their error outputs) remain inspectable on demand from a quiet **`执行步骤 · N 步`** trigger in the task header metadata line (red only when the task itself failed) (opening cleanly inside the zero-modal right workbench on desktop or an in-place sub-view in the 420px side panel and on phones), keeping diagnostic auditability without cluttering the stream or requiring a permanent right sidebar; if a research task is stopped before producing any prose reply, its interim findings still surface as a fallback so partial work is never lost. Active watchdog alerts surface at the top when triggered; workspace diffs, output files and read sources appear below the stream replies as quiet **Inline Artifact Cards** (with direct-jump file/source chips) before pending approvals, settled approval stamps, failure/stop recovery, and the universal **TaskNextCard** (when `closure.stage === 'pending-next'`), which anchor at the **bottom of the live stream directly above the composer**, matching the reader's bottom focal point during active pairing. While a newer turn is queued, at work or waiting for an approval, the artifact cards stay under the turn before it, so an earlier result never sits under a new message; they move below the newest reply once that turn ends. They always show the whole task's changes, not one turn's. `TaskNextCard` uses one domain-agnostic anatomy across coding, pure analysis/decision, and arbitrary MCP tasks: an amber-accented header ("待决定下一步" + reason), the factual closure headline, optional pending checks, up to three data-driven dynamic next-action options (the first recommended option carries the single primary button, alternatives render as quiet clickable rows, every option executes inside the current task without jumping to Conversation, and boundary-crossing or tool-backed options clearly show the lock mark and confirmation hint), and a universal closure footer holding only **标记完成** and **放弃并清理**. Tasks in `watching` omit the amber Needs you chrome and display a quiet external-wait summary instead. Queued instructions while a task is active appear as slightly muted user bubbles at the stream tail with inline "run now" and "cancel" links—no dashed boxes or extra mode toolbars. Follow-up input sits fixed at the bottom outside the scroll area in the same calm single-box composer as Conversation (without extra model/thinking pickers or mandate footers); while active and empty, the right circular button (web and desktop) acts as a direct one-click Stop (`■`), morphing into Send (`↑`) paired with the inline interrupt verb once the person starts typing or attaches a file. Task header metadata omits routine `权限` (`工作区可写`), auto-allowed step count links, and workspace retention ("保留中") / inline cleanup buttons, labels startup approval as `审批方式` with the approval mode alone (without auto-start/manual-approval outcome tags), attaches external-CLI sandbox disclosure quietly to the worker item when applicable, expands Token usage breakdowns inline without popovers, and surfaces workspace state only when cleaned or holding unpushed/uncommitted changes.
- **Live progress stays readable.** Never let streaming output push the reader's place around. Scrolling past the task title reveals a quiet sticky compact bar with status mark, truncated title, and (on desktop when artifacts exist) the quiet artifact workbench toggle—never a duplicate back link or stop button.
- **Live means visible.** A task in progress shows its current step and elapsed time for the active turn wherever it appears (the hub, conversation card, task detail), with a thin progress bar when progress is known. In the conversation, a single task renders one unified live card while active (whether started from a handoff proposal or directly), shows its worker runtime and start time quietly in the card's metadata line (both while active and once ended), omits internal proposal-settlement notices and separate started-task status lines, and transitions cleanly to its single Task Result Card once ended, where up to two earlier rounds keep one muted line each above the latest conclusion (swapping in-place if the ended result notice has not yet arrived, and yielding to the Task Result Card once present so each task always renders one card). The card does not move. When something was said between the card and the task's newest result, that result is also shown where it arrived, unframed: one line with the status mark, title, status word and time, and under it the same conclusion as on the card (what the task waits for when it needs the person), at most two lines, left out when the worker stated none. It opens the task; actions stay on the card. There is one such line per task, only for its newest result, never for a task the person stopped, and it disappears while the task works again. Settled assistant replies omit tool-call trees—both routine and failed steps—so transient exploratory errors never clutter the conversation (the assistant's own reply, turn error recovery, approval cards, task cards, inline Markdown links and Audit already surface every outcome, effect and source). While an assistant reply is in progress before text streams (or while a tool is running), the conversation shows the animated eating-leaf `BrandMark` (`QuokkaEatingMark`) and gently reveals a calm, tool-agnostic phase label and elapsed seconds after ~2.5s, exiting cleanly once text takes over or the reply settles. Ended tasks show when they ended, and on their page how long they took, while keeping their origin link and read sources inspectable. A working task's mark is a ring; a task that needs you has a filled needs-you dot.
- **Sends feel instant.** The person's message appears at once with a quiet "delivered" mark; the assistant's reply streams in with a caret. No spinner for anything local.
- **Stop lives with Send on web and desktop.** Matching Conversation's unified composer, stopping an active task uses the same circular action button on the right of the task composer: when the task is active (running or waiting on approval, not `pending-next`) and the draft is empty, the button shows a filled Stop square (`■`, `text.primary` on `surface.card`) that stops immediately on a single click without two-step confirmation or top-header clutter. Entering text or adding an attachment switches the button to Send (`↑`, queue) with the inline interrupt verb beside it. The phone app keeps Stop in the task page's top bar instead, where a second tap confirms it.
- **Changes and outputs are reviewable without modals.** Workspace diffs, output files and read sources surface inside the stream as quiet **Inline Artifact Cards** (showing file count, `diff.added` / `diff.removed` totals, and direct-jump file/source strips). On desktop, clicking an artifact card, a file chip, or the quiet header toggle opens a direct wide split workbench (`~54–56%`) beside the stream with horizontal file tabs and hover `+ 提问` line citation into the live composer; on the 420px side panel and on phones, clicking pushes cleanly into an in-place sub-view (`‹ 返回进展`) while keeping the bottom composer live. Newly added Markdown files default to rendered preview with a standard `SegmentedControl` (`源码 | 预览`) to switch modes, and diffs of prose files (`.md`, `.mdx`, `.txt`, `.rst`) wrap lines cleanly instead of scrolling sideways. Output files get their own card only when there is no diff to show them; for a task without a repository its last row holds two quiet actions for taking the files out, **打开文件夹** (only in the desktop app on the same computer) and **全部下载**; a file link in the worker's prose opens the same view. Clean read-only tasks with no changes or output files omit workspace retention/cleanup chrome.

### Several agents on one task

> Behavior is in [PRODUCT.md](PRODUCT.md) 3.2. Where a rule here differs from one above, this one applies.

Handing work between agents adds no new panel, step list or picker. It uses the places a task already has.

- **Who is working sits in the metadata line.** Where the line names the worker, it names the lineup in order: `claude › codex`. The current agent is semibold in `text.primary`, the others are `text.muted`. Agents working at the same time are separated by `、`. Weight and color are not the only signal: screen readers hear each agent's state. The conversation card shows the same lineup in its own metadata line.
- **Agents working at the same time are stacked, not put in columns.** Each has its caption and its live text, in the order the user named them, and none folds until the agent after them starts. While they work there is no "打断" or "立即执行", because cutting in would end what all of them are doing; what is typed waits and can be withdrawn. They count as one round ("第 1 轮"), because the user asked once; the step list is headed by agent instead of by round.
- **An agent that wants another one asks with the ordinary approval card** ("claude 想让 codex 接着做"), with the new lineup and each part in its preview. Once approved, the lineup in the metadata line grows; nothing else is added to the page.
- **Each agent's output is captioned once:** the agent, what it was asked to do, and the time ("codex 实现 · 14:06"). No avatars, colors or bubbles per agent.
- **Finished work folds when the next agent starts.** It becomes one row with a done mark, the agent, the assignment and how long it took ("claude 起草方案 · 用时 4 分钟"), and opens in place to the full text. It never folds while the person is reading it: on the web it folds once it has scrolled out of view, and what the reader is looking at stays where it is; in the phone app it folds the next time the page opens. If another agent had to take over halfway, each of them gets its own caption, and only the one that finished gets the done mark. The artifact cards stay outside the folded row, under it, so a result never folds away.
- **The composer says who is listening.** Its placeholder names the agent ("告诉 codex"); while several work at the same time, the one that will get the message. There is no agent picker.
- **A handover that waits is one row, not a full `TaskNextCard`.** It has the needs-you outline and dot, one fact ("方案写好了，等你看过") and one primary button ("交给 codex"). On a phone the button takes its own row when it does not fit. `TaskNextCard` stays for the end of the task, where there is a real choice.
- **A typed note can go along.** While the composer holds a draft, that button reads "附上这句，交给 codex" and hands over with the note. Send still goes to the agent that just finished and says so beside it ("让 claude 改"). Here Send uses `text.primary`, not the accent, so there is one primary button.
- **Stop stays available while a handover waits.** The task still has work left, so the empty composer shows `■`. This widens "Stop lives with Send", which hides Stop in `pending-next`.
- **The conversation card does not hand over.** The plan cannot be read there, so the card has no button and opens the task page.
- **A failure uses the recovery card as it is,** with "重试" and "换 claude 试试". Changing the agent stays on the task page instead of going back to Conversation.

Two changes apply to every task, with one agent or several. They are **(not built yet)**; until they ship, the start card keeps "改一下":

- **The card appears at once.** As soon as the main assistant proposes a task, its card shows "正在准备" while Quokka decides whether it may start. It uses the queued mark, not the working ring, and opens nothing, because nothing has started. The same card then turns into the live card, or into the start card if it has to ask.
- **The start card has two answers:** "开始" (primary) and "先不用" (quiet, always visible). Changes are typed in the composer, whose placeholder says so while a start card waits ("想改哪里，直接说"). "改一下" is removed only once a new proposal replaces the waiting card.

## 5. Color

- **Every color is a token.** No raw hex, rgb or named colors in components.
- **One accent.** The accent marks the primary action, links, focus and the person's own messages. Nothing else.
- **Status colors have fixed meanings:** working, needs you, done, failed, and caution for effects that can't be undone. Each pairs with an icon or a word; color is never the only signal.
- **Light and dark ship together.** Every token has both values. A change is checked in both themes.
- **Contrast meets WCAG AA** for text and meaningful icons.
- **No decorative gradients, glows or glass.**
- **Diff counts use their own tokens** (`diff.added`, `diff.removed`), never a status color.

### Palette (Quiet Ink, starting values)

Near-monochrome warm neutrals with one cobalt accent.

| Token | Light | Dark | Role |
|---|---|---|---|
| `surface.page` | #FAFAF9 | #141413 | Page |
| `surface.card` | #FFFFFF | #1C1C1B | Cards, panels, composer |
| `surface.sunken` | #F3F3F1 | #262624 | Selected row, quotes, inline code, progress track, skeletons |
| `line` | #E7E6E3 | #34332F | Hairlines and control borders |
| `text.primary` | #1C1C1A | #ECEBE7 | Text |
| `text.secondary` | #55544F | #BDBBB4 | Secondary text |
| `text.muted` | #6B6A65 | #A2A099 | Meta, timestamps, placeholders |
| `accent` | #2747D9 | #8EA2FF | Primary action, links, focus, working state |
| `accent.on` | #FFFFFF | #10131F | Text on the accent |
| `accent.soft` | #EEF1FD | #232A4D | The person's own messages |
| `status.needsYou` | #B45309 | #F2A65A | Needs you: dots, count, effect marks |
| `status.needsYou.soft` | #FDF3E3 | #3A2A17 | Needs-you marks and banners |
| `status.done` | #15803D | #6CCB8A | Finished steps, connected |
| `status.failed` | #B42318 | #F28B82 | Failed tasks and steps, errors |
| `diff.added` | #15803D | #6CCB8A | Lines added |
| `diff.removed` | #B4443C | #F0918A | Lines removed |
| `qr.surface` | #FFFFFF | #FFFFFF | Behind a QR code: light in both themes, so phone cameras read it |
| `qr.module` | #1C1C1A | #1C1C1A | A QR code's dark squares, dark in both themes |
| `surface.grouped` | #F3F3F1 | #141413 | Phone pages behind borderless cards |
| `overlay.scrim` | rgba(28,28,26,0.35) | rgba(0,0,0,0.5) | Behind sheets, drawers and the search overlay |
| `control.selected` | #FFFFFF | #474641 | The chosen option of a segmented control |
| `brand.coat` | #F3EFE8 | #ECEBE7 | Quokka brand mark coat, warm cream in both themes |
| `brand.ink` | #1C1C1A | #1C1C1B | Quokka brand mark linework and features, dark ink in both themes |
| `brand.leaf` | #15803D | #6CCB8A | Quokka brand mark leaf accent |

The source of truth is `packages/tokens/tokens.json`; this table mirrors it. Its tests check every text and mark color for WCAG AA on each surface, in both themes.

## 6. Type

- **Faces:** Instrument Sans for Latin text, IBM Plex Mono for code, paths and commands. Chinese uses the platform's system face: PingFang SC on Apple, Microsoft YaHei UI on Windows, Noto Sans SC on Linux and Android. Components never set a font family.
- **Scale:** 12 caption, 13 secondary, 14 body, 16 reading, 16 heading, 20 title, 26 display. Default body is 14 (and conversation reading prose is 16) on every surface; in **Settings → Appearance** (stored per device), the user may pick one of three token scales—small (13 body / 14 reading), standard (14 body / 16 reading, default), or large (16 body / 18 reading)—scaling the type hierarchy cleanly while keeping caption at a 12px Chinese legibility floor and body Chinese line-height at least 1.6.

| Token | Size | Leading | Weight | Role |
|---|---|---|---|---|
| `text.caption` | 12 | 1.5 | regular | Meta, timestamps (12px Chinese legibility floor) |
| `text.secondary` | 13 | 1.6 | regular / medium | Secondary text, buttons, controls |
| `text.body` | 14 | 1.6 | regular | Default body text on every surface |
| `text.reading` | 16 | 1.75 | regular | Conversation reading text: assistant replies and user bubbles |
| `text.heading` | 16 | 1.5 | semibold | Card titles, dialog titles, section headings |
| `text.title` | 20 | 1.4 | semibold | Page subtitles and conversation section headings |
| `text.display` | 26 | 1.3 | semibold | Page display headings |

- **Three weights:** regular for text, medium for navigation, buttons and labels, semibold for headings and for the titles of cards and list rows. Microsoft YaHei UI has no medium, so on Windows medium Chinese looks regular: never rely on medium alone to set something apart.
- **Chinese text:** line height at least 1.6 for body text; no letter spacing; no italics; no all-caps for mixed text.
- **Code, paths and commands** use the code face and are never truncated in a preview that asks for approval.

## 7. Space and layout

- **4px grid.** Every margin, padding and gap is a multiple of 4.
- **Spacing scale (starting point):** 4, 8, 12, 16, 24, 32, 48.
- **Touch targets** are at least 44 by 44 on every surface.
- **Breakpoints (starting point):** phone under 640, tablet 640 to 1024, desktop above 1024. The right detail panel needs 1280.
- **Safe areas** are respected on phones and in desktop windows with custom title bars.
- **Reading width** for conversation and results stays under about 720 by default so lines don't run too long; on desktop and wide web, **Settings → Appearance** offers an optional wide reading width (960) for long code blocks, tables and reports.

## 8. Shape and depth

- **Radius scale (starting point):** 6 marks and inline code, 8 nav rows and small buttons, 10 buttons, 12 cards and panels (phone cards too), 16 message bubbles, the composer, sheets and dialogs, full for pills and avatars.
- **Assistant replies have no bubble;** only the person's messages sit in a soft accent bubble. Replying to an assistant message or asking about a routine report stays equally quiet: a single-line reference strip inside the composer and a quiet clickable reference line above the sent message that scrolls back to the message or opens the report—never nested quote boxes inside bubbles, and never horizontal swipe-to-reply on phones (which would compete with the right-push navigation desk swipe). Explicit composer references (`@` projects / `/` skills, or picked via the unified left `+` button) follow the same quiet grammar: zero chrome at rest, removable chips inside the top of the composer only once selected, an overlay popover (desktop) or bottom sheet (phone) with `shadow.overlay`, and a muted metadata reference line above the sent user bubble.
- **Depth comes from surfaces, not shadows.** Three surface levels: page, card, overlay. Shadows only on overlays (menus, popovers, dialogs, sheets, and transient event pills); composers stay flat `surface.card` with hairline borders.
- **Dividers** are hairlines, used only where spacing can't separate.
- **Frames in the conversation** are for approval cards and for the tasks a message started, which share one list. Routine results are not in the conversation at all (section 2).
- **Scrollbars** on web and desktop are thin, on a clear track; high contrast keeps the system's own.

## 9. Icons

- **One icon set** across web, desktop and phone: **Phosphor** (`@phosphor-icons/react` on web/desktop, `phosphor-react-native` on Expo), `regular` weight by default and `duotone` for the active settings section so Quiet Ink stays calm without adding extra colors. Phone uses the same set, or the platform's symbols where the native control expects them.
- **No emoji as icons**, no icon fonts, no mixed sets.
- **Sizes:** 16 inline, 20 in controls, 24 in navigation.
- **Icon-only buttons** have an accessible name and a tooltip on desktop.
- **Brand mark:** the Quokka brand mark (`BrandMark`, and its live-reply animated companion `QuokkaEatingMark`) is the one custom graphic outside Phosphor—a flat vector Quokka holding a leaf using only the `brand.*` tokens (`brand.coat`, `brand.ink`, `brand.leaf`), never gradients or shadows. Favicons and app icons use the companion dark-tile squinting-smile Quokka badge on Quiet Ink surfaces.

## 10. Components

- **Base:** on web and desktop, Base UI primitives (dialog, menu, popover, select, switch, tooltip) styled with the tokens. A component library's default look is not our look.
- **Screens use product components, not primitives.** They live in `src/components` of each app; a screen that needs something new adds it there.
- **Buttons come in six kinds,** all at least 44 tall, `text.secondary` medium: **primary** (the one main action of a card), **secondary** (other explicit actions, on/off buttons), **ghost** (quiet actions: cancel, revoke, ask, stop), **danger** (outlined in the failed color, for deleting or removing), **link** (accent text, navigation only, never an action), and **chip** (a soft pill for a row's suggested action or an example). An accent-colored text button that doesn't navigate is a bug.
- **On and off:** a preference that takes effect at once is a **Switch**, and so is a plugin: its row shows a switch, with an expand arrow when the row opens on its details and setup, and turning one off still asks first. Something else with its own state (a skill, remote access) shows that state in words and a secondary 打开 / 关闭 button. Filters and exclusive view options are a **SegmentedControl**: a track one step darker than its surface, the chosen option on `control.selected`. A switch's thumb is `text.muted` when off, so it stays visible on the dark track.
- **Core components:** Button, Switch, SegmentedControl, Chip, RowLink, StatusMark, WorkingRing, LiveElapsed, EmptyState, SkeletonRows, Markdown, ApprovalCard, SettledCard, NeedsYouRow, TaskHandoffCard, TaskResultCard, TaskNextCard, TaskLineup, the composer (Composer, AssistantComposer on the phone), the attachment gallery and BrandMark. The phone prefixes some of them with `Mobile`. Look here before adding one.
- **Phone:** Expo builds the same components from the same tokens. Platform conventions win where people expect them: navigation, sheets, pickers, share and keyboard behavior follow iOS and Android.
- **Markdown** renders the same on every surface, streams without reflowing finished blocks, keeps code blocks scrollable rather than wrapped, and renders safe images (HTTPS with `no-referrer`, first-party Quokka attachments, and verified task workspace raster images) with tap/click full-size preview and a quiet broken-image fallback; attached images and files share one `AttachmentGallery` pattern across Conversation and Task turns (right-aligned for user bubbles, left-aligned for assistant and worker replies).

## 11. Motion

- **Motion explains, never decorates.** It shows where something came from, went to, or changed.
- **Durations (starting point):** 120ms for small state changes, 200ms for panels and sheets, nothing above 300ms.
- **Curves come from tokens:** `easing.standard` (smooth deceleration / critically damped spring) for overlays, disclosures, segmented indicators and sheets; `easing.snappy` (light tactile confirmation) for copy checks, settled approval marks and Needs you count bumps. Error alerts may use a single brief horizontal shake (`<= 240ms`, `transform` only) when a validation or action fails.
- **Animate transform and opacity only.**
- **Reduced motion** turns movement into fades or nothing, and freezes looping indicators into calm static marks.
- **Loading and work-in-progress grammar:** keep looping motion quiet and consistent across web, desktop and phone, animating `opacity` and `transform` only:
  - **`QuokkaEatingMark`** (28px two-handed eating-leaf `BrandMark`, `transform` and `opacity` only) is the live-reply indicator in both the assistant conversation and the task detail stream while waiting before text streams or while tools run: it plays alone for the first ~2.5s of a fresh turn, then gently reveals a breathing tool-agnostic phase label (`思考中` / `查资料中` / `计算中` / `处理中`) and `LiveElapsed` (showing immediately when opening an already-running task past 2.5s), exiting cleanly once text streams without running tools or the turn finishes, and freezing to a calm static full leaf under reduced motion.
  - **`WorkingRing`** (a subtle 2s opacity pulse on a hollow ring) is the primary live mark for tasks, controls, and anything else actively running, polling, connecting or waiting on a model/subprocess.
  - **Inline button busy state** shows a small `WorkingRing` (and an active verb when helpful) only on the pressed control after a brief delay (`~250ms`), so fast local responses never flicker while slow network or CLI operations never look frozen.
  - **Streaming prose, caret & live elapsed:** streaming assistant text settles in smoothly via short `opacity` fades (`<= 150ms`) with an adaptive client cadence and an inline pulsing caret attached to the trailing text block (never jumping to a detached line beneath it), while surfacing elapsed seconds once a live step or wait runs past a few seconds. Under reduced motion, text appears directly without fade or buffering and the caret stays static.
  - **Skeletons** use a very low-amplitude opacity breath (no decorative gradients or shimmer sweeps) and **indeterminate progress bars** slide a token-colored bar across `surface.sunken` via `transform` only.
  - Explicit manual refresh/update icons (`ArrowsClockwise`) may spin while probing or updating. Local instant preferences never show a spinner.

## 12. Words

- **All copy comes from the string catalog.** No literal text in components. The first version ships Chinese; English follows.
- **One glossary.** Assistant, task, worker, runtime, Needs you, routine, approval, workspace: each has one name in each language and is never swapped for a synonym. The product name **Quokka** appears in chrome, titles, pairing, CLI and external channels; the main assistant is **助手** everywhere, Settings included, never 主助手; a worker is **执行器**, never worker or 运行时. One exception: where several work on one task, each of them is an **agent** (lowercase, as in "最多分给 5 个 agent"), because the person calls them by name and hands work from one to the next.
- **Buttons are verbs:** 批准, 拒绝, 停止, 重试. Not 确定 or OK.
- **Errors say what happened and what to do next,** in that order. Never raw error text, stack traces or provider messages.
- **No exclamation marks, no emoji, no hype words.**
- **Say who acts.** "助手已推送分支" or "需要你确认推送", never a passive sentence that hides who did it.

## 13. States

Every screen and component designs these, and a PR shows them:

- empty (with one clear next step; an empty conversation shows the brand mark and one example that fills the composer and never sends by itself),
- loading (gently breathing skeletons for structure, no spinner walls; inline `WorkingRing` on slow user-triggered actions),
- error (what failed and a way forward),
- offline and reconnecting (keep showing the last known state, mark it with when it was last synced, and sync when back; what was never read is said to be unread, never shown as empty, zero or nothing to do),
- long text and many items,
- narrow width and large text,
- light and dark.

## 14. Accessibility

- Full keyboard use on web and desktop, with visible focus.
- One focus mark per control. Buttons, links and rows get a 2px `accent` outline 2px outside them. A text field shows that it is focused with a 2px `accent` outline drawn inside its own edge, and nothing else: no outer ring, no second border, because a text field is focused by every click and a ring outside its border reads as two. A search box that is a dialog's header keeps no mark; the dialog only opens with the caret in it.
- Screen reader names for every control; live regions for streaming replies and new Needs you items, without announcing every token.
- Respects system text size, reduced motion and high contrast.
- Nothing relies on color, hover or gesture alone. Copy and reply on older messages may wait for the mouse or keyboard focus where the main pointer is a mouse; they stay in view on the newest message and on touch devices.

## 15. Across surfaces

- **Same meaning, native manners.** A card, a status or a word means the same everywhere; how it is laid out follows the surface.
- **Same state everywhere.** Answering, reading or stopping on one device updates the others immediately.
- **Feishu cards** keep the approval anatomy (section 3) in a reduced form, and link to the app for anything they can't show in full. Changes appear as a summary (files and lines changed) with a link to the full diff. A confirm-floor card must show the full content; if it doesn't fit, the card offers no approval and links to the app.

## 16. Tokens

- **One source.** Tokens live as JSON in the tokens package: color, type, space, radius, motion, surface.
- **Generated outputs:** CSS variables and the Tailwind theme for web and desktop, a theme object for Expo. Generated files are never edited by hand.
- **Names are semantic,** by role, not by value: `surface.card`, `text.secondary`, `status.needsYou`, not `gray-100`.
- **A new token** has a value in both themes, a description of its role, and a reason it can't reuse an existing one.

## 17. How design work happens

1. **Direction first.** Before building screens, explore two or three visual directions and prototype the key screens in each. Check each on phone and desktop, light and dark. Pick one; the losers are deleted, not kept as options.

   **Chosen (2026-11-24): A · Quiet Ink.** Calm and typographic: near-monochrome warm neutrals, one cobalt accent, generous space, hairlines instead of shadows, assistant replies without bubbles. Speed shows through live task progress, instant sends and a visible connection state rather than through density or color. It beat B · Swift (messenger density, bubbles everywhere) and C · Night Shift (dark-first console). The prototypes, including settings and the empty, reconnecting and large-text states, are in the [Visual directions canvas](https://claude.ai/artifact/McLKxZcM5wgnEToJKLL93V) (private to its owner).
2. **References.** We take the feel, never the form, from three places:
   - **Persona** for information architecture: one assistant, an inbox of what needs you, approvals you can answer anywhere.
   - **AI chat apps** for calm: quiet chrome, the conversation at the center, generous reading type, a composer that is always ready.
   - **Telegram** for speed: sends appear instantly, local actions never show a spinner, lists scroll and open without delay, the last known state shows at once after a reconnect, transitions are short and direct.

   We don't copy their layouts, bubble shapes, colors, icons, illustrations or names.
3. **Every UI PR** includes before and after screenshots (desktop and phone, light and dark), names the rules it follows, and explains any deviation.
4. **Declutter pass.** Look at a real screenshot, not the code: remove anything that doesn't help the current job, say each fact once, keep one accent, put the main action first.
5. **Self-check** before asking for review: tokens only, one icon set, copy from the catalog, every state shown, keyboard and screen reader checked, works at phone width.

## 18. What checks enforce

Checked now, in `packages/tokens` and the `test/design-rules.test.ts` of `apps/web` and `apps/mobile`: raw colors, font families, literal Chinese copy outside the catalog, icon imports, shadows and gradients in the web and phone apps; one count badge only, the Needs you count on the Living Quokka anchor (the 99+ cap and the badge styles live only in the badge itself); both themes, contrast and generated files for the tokens. The web app's Tailwind theme holds only the tokens, so a class outside them does not exist. Screenshot tests (`pnpm test:screens`, the Screens workflow) render Needs you (the `today` baselines), a task, Conversation and Settings from the demo data at 1280 and 390, light and dark, and compare them with baselines in `apps/web/test/screens/baseline/`. The baselines are renders from GitHub's Ubuntu runner, so the comparison runs there; to accept an intended change, commit the renders from the run's `screens` artifact. The phone app's native screens are not covered.

In short:

- No raw colors or font families in component styles.
- Every token defined in both themes; generated files in sync with the JSON.
- Icons imported only from the chosen set.
- No literal user-facing text outside the string catalog.
- No count badges outside Needs you.
- Screenshot tests for the key screens in both themes and at phone width.

## 19. Open questions

- How Chinese and Instrument Sans sit together on each platform (weights, baseline), checked on real devices.
