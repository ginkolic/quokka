# apps/web

The web app: Assistant, Needs you, Tasks, Routines and Settings. React + Vite + Tailwind, styled only through `@quokka/tokens`, with copy from `@quokka/strings`. Follow [docs/DESIGN.md](../../docs/DESIGN.md).

```sh
pnpm --filter @quokka/web build    # the daemon serves dist/ at http://127.0.0.1:4747/
pnpm --filter @quokka/web dev      # Vite on :5173, with /api sent to a daemon on :4747
```

Sign in with the link `quokka web` prints (it works for ten minutes). With the Vite dev server, open the same link with `http://localhost:5173` in place of the daemon's origin.

- Built so far: the shell (sidebar on desktop, icons on tablets, and on phones a `[≡]` button that opens a bottom sheet); the Assistant, the home page: the conversation with replies streaming in, the tools the assistant used as quiet lines, links to the tasks it started, its approval cards, and a composer that never sends while an input method is composing; Needs you, live from the daemon, with approval cards, an item's own action ("修复这个 CI") and a quiet menu with 标为已处理 (GitHub items) and 忽略; Tasks, a list and each task's page (the result first, its approval cards, the current step, the record folded below, Stop in the corner). Routines: the brief, reminders and checks, with their next and last runs, the brief's time, and pause, run now and delete in a menu. Settings: assistant, memory, workers, approvals, plugins, skills, cleanup, devices, audit trail and appearance, plus a desktop section in the desktop app. Replies and the brief render as Markdown (`streamdown` with `@streamdown/cjk`, no raw HTML), loaded on first use.
- Components live in `src/components` until a second app needs them. Menus use Base UI; there are no shadcn components yet, since nothing here needs one.
- `test/design-rules.test.ts` checks what DESIGN.md section 18 lists: no raw colors, no font families, no literal Chinese copy, Phosphor only, no shadows or gradients.
