// Mobile foreground/background connection lifecycle and offline-banner anti-flash gate.
// Keeps SSE alive across brief app switches and iOS `inactive` transitions, suspends after a
// background grace period, forces an immediate incremental reconnect if the OS froze JS past the
// grace window, and suppresses transient `reconnecting` banner flashes on quick resumes.
import type { Connection } from '@quokka/client-core';

export type AppLifecycleState = 'active' | 'background' | 'inactive' | 'unknown' | 'extension';

/** Keep the live SSE stream open for 20s in background so quick app switches stay seamless. */
export const DEFAULT_BACKGROUND_GRACE_MS = 20_000;

/** Wait 1.5s in foreground before surfacing OfflineBanner so fast resumes never flash. */
export const DEFAULT_OFFLINE_BANNER_DELAY_MS = 1_500;

export interface BackgroundLifecycleOptions {
  graceMs?: number;
  now?: () => number;
  /** Return whether the stream is currently live; used to recover drops that happened mid-grace. */
  isLive?: () => boolean;
  onPause: () => void;
  onResume: () => void;
}

export interface BackgroundLifecycleController {
  handleAppState(next: AppLifecycleState): void;
  dispose(): void;
}

export function createBackgroundLifecycle(
  options: BackgroundLifecycleOptions,
): BackgroundLifecycleController {
  const graceMs = options.graceMs ?? DEFAULT_BACKGROUND_GRACE_MS;
  const now = options.now ?? Date.now;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let backgroundedAt: number | undefined;
  let paused = false;
  let disposed = false;

  const clearGraceTimer = () => {
    if (graceTimer !== undefined) {
      clearTimeout(graceTimer);
      graceTimer = undefined;
    }
  };

  return {
    handleAppState(next: AppLifecycleState) {
      if (disposed) return;
      if (next === 'active') {
        clearGraceTimer();
        const wasBackgrounded = backgroundedAt !== undefined;
        const elapsed = wasBackgrounded ? now() - backgroundedAt! : 0;
        backgroundedAt = undefined;
        if (paused) {
          paused = false;
          options.onResume();
        } else if (
          wasBackgrounded &&
          (elapsed >= graceMs || (options.isLive !== undefined && !options.isLive()))
        ) {
          // OS suspended JS past the grace window (likely zombie socket) or the socket already
          // dropped while backgrounded: recycle immediately into an incremental resume.
          options.onPause();
          options.onResume();
        }
        return;
      }
      if (next === 'background') {
        if (paused || backgroundedAt !== undefined) return;
        backgroundedAt = now();
        graceTimer = setTimeout(() => {
          graceTimer = undefined;
          if (disposed || paused) return;
          paused = true;
          options.onPause();
        }, graceMs);
      }
      // Transient states (`inactive`, etc.) keep the live stream open without pausing.
    },
    dispose() {
      disposed = true;
      clearGraceTimer();
    },
  };
}

export interface OfflineBannerGateOptions {
  delayMs?: number;
  onChange: (visible: boolean) => void;
}

export interface OfflineBannerGate {
  update(connection: Connection, foreground: boolean): void;
  dispose(): void;
}

export function createOfflineBannerGate(options: OfflineBannerGateOptions): OfflineBannerGate {
  const delayMs = options.delayMs ?? DEFAULT_OFFLINE_BANNER_DELAY_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let visible = false;
  let disposed = false;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const setVisible = (next: boolean) => {
    if (visible === next) return;
    visible = next;
    if (!disposed) options.onChange(next);
  };

  return {
    update(connection: Connection, foreground: boolean) {
      if (disposed) return;
      if (!foreground || connection !== 'reconnecting') {
        clearTimer();
        setVisible(false);
        return;
      }
      if (visible || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (disposed) return;
        setVisible(true);
      }, delayMs);
    },
    dispose() {
      disposed = true;
      clearTimer();
    },
  };
}
