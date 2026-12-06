# Contributing to Quokka

Thank you for your interest in contributing to Quokka!

## Prerequisites

- **Node.js 24.21+** (see `.node-version`)
- **pnpm 12.x** (see `packageManager` in `package.json`)

## Getting Started

```sh
git clone https://github.com/ginkolic/quokka.git
cd quokka
pnpm install
```

Read [docs/VISION.md](docs/VISION.md), [docs/PRODUCT.md](docs/PRODUCT.md), and [docs/DESIGN.md](docs/DESIGN.md) before making larger architectural or UI changes.

## Local Checks

Before opening a pull request, run:

```sh
pnpm format      # format files with Prettier
pnpm check       # format:check + typecheck + web/desktop build + tests
```

## Screenshot Baselines (`Screens` CI)

The `Screens` workflow renders key web UI views on GitHub's Ubuntu runner and compares them against `apps/web/test/screens/baseline/`.

If your UI change intentionally alters visual output:

1. Let the `Screens` workflow run on your PR.
2. Download the `screens` artifact and inspect `diff/` and `actual/`.
3. If the renders look right, copy the updated PNGs from `actual/` into `apps/web/test/screens/baseline/` and commit them.

## Pull Requests

- Keep PRs focused and include tests for behavior changes.
- Follow conventional commit messages when possible (e.g., `feat(web): ...`, `fix(daemon): ...`, `ci: ...`).
- Never commit API keys, tokens, `.env` files, or personal host paths.
