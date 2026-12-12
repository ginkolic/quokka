# Quokka

English | [简体中文](README.zh-CN.md)

[![Check](https://github.com/ginkolic/quokka/actions/workflows/check.yml/badge.svg)](https://github.com/ginkolic/quokka/actions/workflows/check.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

> Active development: the daemon and the web, desktop, and phone apps work, with device pairing and remote access. There is no stable release yet; rolling pre-releases are published on [GitHub Releases](https://github.com/ginkolic/quokka/releases).

A personal assistant that runs on your own computer or server. You talk to one assistant; it keeps an eye on what matters, hands work to the right agent (`agy`, `pi`, `Codex` and `Claude Code` today, through the CLIs you already have set up), and comes to you only when it needs a decision.

![Quokka Today view](apps/web/test/screens/baseline/today-desktop-light.png)

## Read first

- [Vision](docs/VISION.md): why this exists and what it won't do.
- [Product](docs/PRODUCT.md): users, concepts, first-version scenarios, runtimes, and approvals.
- [Design](docs/DESIGN.md): the rules for how it looks, reads, and behaves.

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
docs/            vision, product, design, and architecture notes
```

## Quick Start & Development

Requires **Node.js 24.21+** and **pnpm** (`corepack enable` or `pnpm@12.23.0`). Node runs the daemon's TypeScript directly.

```sh
pnpm install

# Run the desktop app (builds web + Electron shell and launches the local daemon)
pnpm --filter @quokka/desktop dev

# Or run the daemon and web app separately
pnpm --filter @quokka/daemon start
pnpm --filter @quokka/web dev

# Format check, typecheck, web/desktop build, and full test suite
pnpm check
pnpm format
```

Pre-built rolling desktop installers and Android OTA bundles are available under [GitHub Releases](https://github.com/ginkolic/quokka/releases).

## Security & Contributing

- Security boundaries and private vulnerability reporting: [SECURITY.md](SECURITY.md)
- Development workflow and PR guidelines: [CONTRIBUTING.md](CONTRIBUTING.md)
- Community standards: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)

## License

[Apache-2.0](LICENSE)
