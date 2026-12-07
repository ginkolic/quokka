// Pointer-settle guard shared across web and mobile surfaces (Today plan 4.4.2).
// Clicks/taps within 500ms after the layout under the pointer shifts are ignored.

export const SETTLE_MS = 500;

export interface SettleOptions {
  windowMs?: number;
  now?: () => number;
}

export interface SettleGuard {
  /** Record that the layout under the pointer just moved; clicks within windowMs are ignored. */
  moved(): void;
  /** True while clicks are currently ignored after a recent layout shift. */
  settling(): boolean;
  /**
   * Wrap an event handler so clicks/taps within windowMs of moved() are ignored.
   * Pass `{ moves: true }` when the handler itself moves the layout under the pointer.
   */
  guard<Args extends unknown[]>(
    handler: ((...args: Args) => void) | undefined,
    options?: { moves?: boolean },
  ): (...args: Args) => void;
}

export function createSettleGuard(options: SettleOptions = {}): SettleGuard {
  const windowMs = options.windowMs ?? SETTLE_MS;
  const now = options.now ?? Date.now;
  let movedAt = -Infinity;

  const moved = () => {
    movedAt = now();
  };

  const settling = () => now() - movedAt < windowMs;

  const guard = <Args extends unknown[]>(
    handler: ((...args: Args) => void) | undefined,
    guardOptions?: { moves?: boolean },
  ) => {
    return (...args: Args) => {
      if (settling()) return;
      if (guardOptions?.moves) moved();
      handler?.(...args);
    };
  };

  return { moved, settling, guard };
}
