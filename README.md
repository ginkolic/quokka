# Quokka

English | [简体中文](README.zh-CN.md)

[![Check](https://github.com/ginkolic/quokka/actions/workflows/check.yml/badge.svg)](https://github.com/ginkolic/quokka/actions/workflows/check.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

> Active development: the daemon and the web, desktop, and phone apps work, with device pairing and remote access. There is no stable release yet; rolling pre-releases are published on [GitHub Releases](https://github.com/ginkolic/quokka/releases).

A personal assistant that runs on your own computer or server. You talk to one assistant; it keeps an eye on what matters, hands work to the right agent (`agy`, `pi`, `Codex` and `Claude Code` today, through the CLIs you already have set up), and comes to you only when it needs a decision.

![A conversation in Quokka, with a running task and an approval card](apps/web/test/screens/baseline/chat-desktop-light.png)

## What it does today

- **One conversation.** Ask in plain language. Quick questions are answered on the spot, with web search on by default; real work becomes a task.
- **Tasks run in the agents you already have.** A repository task gets its own git worktree, so your checkout stays as it is. One task can be split between agents, in turn or at the same time ("let claude draft the plan, then codex implement it").
- **Needs you.** Approvals, questions and GitHub items that wait on you are in one place, on every device.
- **Approvals.** Choose Ask, Auto or Full access for Quokka's own actions. Sending as you, payments, public posts, deletions that cannot be undone and credential changes ask every time. Each agent CLI keeps its own approval mode, and its requests show up as cards.
- **Routines.** A daily brief, scheduled checks and reminders.
- **Plugins, skills and memory.** Web, GitHub, Feishu, MCP servers (remote or local), `SKILL.md` skills, and long-term memory kept on your machine.

The interface is in Chinese only for now.

## Read first

- [Vision](docs/VISION.md): why this exists and what it won't do.
- [Product](docs/PRODUCT.md): users, concepts, first-version scenarios, runtimes, and approvals.
- [Design](docs/DESIGN.md): the rules for how it looks, reads, and behaves.
- [Architecture](docs/ARCHITECTURE.md): how it works inside, from handing over a task to the plugin gateway.

## Layout

```
apps/
  daemon/        the always-on service (Node + TypeScript)
  web/           web app (React + Vite + Tailwind, Base UI)
  desktop/       Electron shell that bundles the daemon
  mobile/        phone app (Expo; Android first, iOS not yet built)
packages/
  protocol/      the API and event spec every client is generated from
  tokens/        design tokens, generated into CSS and the Expo theme
  client-core/   framework-free connection and state logic shared by web and mobile
  strings/       the string catalog: every user-facing string
  plugin-sdk/    what a plugin is, and what it can add
plugins/         the plugins shipped with the app: Web, GitHub, Feishu
docs/            vision, product, design and architecture
```

## Quick Start & Development

Requires **Node.js 24.21+** and **pnpm** (`corepack enable` or `pnpm@12.23.0`). Node runs the daemon's TypeScript directly.

```sh
pnpm install

# Run the desktop app (builds web + Electron shell and launches the local daemon)
pnpm --filter @quokka/desktop dev

# Or run the daemon and web app separately. The daemon prints a sign-in link:
# open it with http://localhost:5173 in place of its own address
pnpm --filter @quokka/daemon start
pnpm --filter @quokka/web dev

# Format check, typecheck, web/desktop build, and full test suite
pnpm check
pnpm format
```

To give Quokka tasks, have at least one agent CLI installed and signed in: `agy`, `pi`, `codex` or `claude`. The assistant itself needs a model, set up on first run: an API key, a local model or gateway, or a subscription.

### Pre-built apps

- **Desktop:** rolling installers are on [GitHub Releases](https://github.com/ginkolic/quokka/releases/tag/desktop-latest). The macOS ones are rebuilt from `main`; the Windows ones are built by hand and can be older. For Linux, build one with `pnpm --filter @quokka/desktop pack:linux`.
- **Android:** build the APK with the **Mobile Android APK** workflow, see [apps/mobile](apps/mobile/README.md). The `mobile-ota-latest` release only holds updates for an installed app.

## Security & Contributing

- Security boundaries and private vulnerability reporting: [SECURITY.md](SECURITY.md)
- Development workflow and PR guidelines: [CONTRIBUTING.md](CONTRIBUTING.md)
- Community standards: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)

## License

[Apache-2.0](LICENSE)
