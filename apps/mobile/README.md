# apps/mobile

Android-first (iOS-compatible) mobile app for Quokka built with Expo Router. Connects to your own daemon over Tailscale Serve or Cloudflare Tunnel, shares state and API logic through `@quokka/client-core`, copy through `@quokka/strings`, and themes from `@quokka/tokens`.

## Getting an Android APK (Zero Local SDK)

1. Push your branch to GitHub and run **Actions → Mobile Android APK** (`.github/workflows/mobile-android.yml`):
   - `profile: dev` produces a Development Build APK (`expo-dev-client`) for Metro hot reload.
   - `profile: release` produces a standalone Release APK.
2. Download the APK artifact and install it on your Android device.

## Daily Development (Metro Hot Reload)

Once the Dev APK is installed, only native dependency changes require rebuilding the APK. For JS/TS UI work:

```bash
pnpm --filter @quokka/mobile start
```

Open the installed Quokka Dev app and connect to Metro over your LAN or Tailscale.

## Updates (OTA)

Pushes to `main` that touch the phone app or its shared packages run **Mobile OTA Update** (`.github/workflows/mobile-ota.yml`), which publishes the Android JS bundle to the `mobile-ota-latest` release. The daemon syncs it and serves it to the phone; no Expo account is needed. Changes to native dependencies still need a new APK.

## Pairing & Deep Links

- Open **Settings → Devices & connections → Pair new device** on your computer and scan the QR code in the mobile app (or paste the pairing link).
- Deep link scheme: `quokka://`
  - `quokka://needs-you?approval=<id>` (used by Feishu approval cards on mobile)
  - `quokka://tasks/<id>`
  - `quokka://routines`, `quokka://settings`
  - `quokka://assistant` and `quokka://tasks` open Conversation, the home screen
  - `quokka://pair?url=<encodedPairingUrl>`

## Checks

Included in root `pnpm check`:

```bash
pnpm --filter @quokka/mobile typecheck
pnpm --filter @quokka/mobile test
```
