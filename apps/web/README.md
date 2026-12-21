# apps/web

The web app: Conversation, Needs you, a page for each task, and Settings. React + Vite + Tailwind, styled only through `@quokka/tokens`, with copy from `@quokka/strings`. Follow [docs/DESIGN.md](../../docs/DESIGN.md).

```sh
pnpm --filter @quokka/web build    # the daemon serves dist/ at http://127.0.0.1:4747/
pnpm --filter @quokka/web dev      # Vite on :5173, with /api sent to a daemon on :4747
```

Sign in with the link `quokka web` prints (it works for ten minutes). With the Vite dev server, open the same link with `http://localhost:5173` in place of the daemon's origin.

- `src/lib/router.ts` is the list of places and their paths. There is no sidebar and no task list (DESIGN 2):
  - **Conversation** (`/`, `/chat`) is the home page: replies streaming in, task and approval cards, and the composer with `@` projects and `/` skills. A new install shows the setup view first.
  - **The Quokka hub** (`src/components/quokka-hub.tsx`) sits at the top: status and the one Needs you count; hover to peek, click or `Cmd/Ctrl+K` for search, Needs you and tasks. At phone width the same things are in the desk that a right swipe opens.
  - **Needs you** (`/today`; `/needs-you` leads there): approval cards, items from event sources, and work in progress.
  - **A task** (`/tasks/:id`): its turns as one stream, with changes, files and sources opening beside it. On wide screens a task opened from Conversation uses the side panel.
  - **Settings** (`/settings/:section`): assistant, workers, projects, approvals; routines, plugins, skills, memory; general, devices, records. A routine's report is at `/routines/:id/runs/:runId`.
  - Old paths (`/assistant`, `/tasks`, `/routines`, `/settings/audit` and so on) still work.
- Replies and the brief render as Markdown (`streamdown` with `@streamdown/cjk`, no raw HTML), loaded on first use.
- Conversation and Needs you load first. Settings, tasks and routines load on their own (`src/lib/lazy-page.tsx`) and are fetched while the app is idle.
- A build keeps only the Phosphor weights in use (`phosphor-weights.ts`). To show an icon in a weight other than `regular`, add it to the list there.
- Components live in `src/components` until a second app needs them. Menus use Base UI; there are no shadcn components yet, since nothing here needs one.
- `test/design-rules.test.ts` checks what DESIGN.md section 18 lists: no raw colors, no font families, no literal Chinese copy, Phosphor only, no shadows outside overlays, no gradients, and one count badge.
- `pnpm test:screens` compares the key screens with `test/screens/baseline/`. The baselines come from GitHub's Ubuntu runner; [CONTRIBUTING.md](../../CONTRIBUTING.md) says how to update them.
