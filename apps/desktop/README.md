# @quokka/desktop

Electron shell for macOS, Windows and Linux. Runs `@quokka/daemon` inside an Electron `utilityProcess` on Electron's bundled Node 24 runtime (`node:sqlite` included, with `RunAsNode` fuse disabled), loads the built `@quokka/web` app with automatic `HttpOnly` session sign-in, supports connecting to remote Quokka servers by pairing (`DeviceKind.desktop`, credentials encrypted via OS `safeStorage`) or over the user's own OpenSSH tunnel (`src/ssh-*.ts`), and adds tray, Calm native notifications, `quokka://` deep links, launch at login, and GitHub Releases rolling/stable version checks with SHA-256 verified Windows NSIS and macOS `.zip`/`.dmg` one-click updates.

## Commands

```bash
pnpm --filter @quokka/desktop build     # bundle main.mjs, preload.cjs, and daemon/daemon.mjs
pnpm --filter @quokka/desktop dev       # download Electron on demand, build web + desktop, and launch
pnpm --filter @quokka/desktop pack:dir  # build fuse-hardened unpacked app directory
pnpm --filter @quokka/desktop pack:win  # build Windows NSIS installer + portable executable
pnpm --filter @quokka/desktop pack:mac  # build macOS DMG + ZIP
pnpm --filter @quokka/desktop pack:linux # build Linux AppImage + deb
```

`electron` binary downloads are deferred via `scripts/ensure-electron.mjs` so `pnpm install --ignore-scripts` and `pnpm check` stay fast in headless CI.
