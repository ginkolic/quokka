// Floating Claude-style Settings overlay shell (DESIGN 2, 7, 8, 11, 14):
// renders centered over `overlay.scrim` on desktop/tablet and as a bottom-up modal sheet on phone,
// keeping the active underlying screen (Conversation by default) visible and inert beneath it.
import { t } from '@quokka/strings';
import { useCallback, useEffect, useRef, type PointerEvent, type ReactNode } from 'react';
import { useDismissLayer } from '../lib/back-stack.ts';
import { useDesktopOverlayScrim, type DesktopTitleBar } from '../lib/desktop.ts';

/** True when a nested popup/dialog/listbox rendered above Settings should consume Escape first. */
function hasNestedTopOverlay(container: HTMLElement | null): boolean {
  if (typeof document === 'undefined') return false;
  if (document.querySelector('[role="alertdialog"], [role="listbox"]')) return true;
  const dialogs = document.querySelectorAll('[role="dialog"]');
  for (const el of dialogs) {
    if (el !== container && !container?.contains(el)) return true;
  }
  return false;
}

export function SettingsOverlay({
  open,
  titleBar,
  onClose,
  children,
}: {
  open: boolean;
  titleBar?: DesktopTitleBar | undefined;
  onClose: () => void;
  children: ReactNode;
}) {
  useDesktopOverlayScrim(open);

  const backdropRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const pressedBackdropRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const handleDismiss = useCallback(() => {
    if (hasNestedTopOverlay(dialogRef.current)) return;
    onClose();
  }, [onClose]);

  useDismissLayer(open, handleDismiss);

  // Move keyboard focus into the overlay when opened and return it to the invoker on close (DESIGN 14).
  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    previousFocusRef.current = prev;
    const dialog = dialogRef.current;
    if (dialog && !dialog.contains(document.activeElement)) {
      dialog.focus({ preventScroll: true });
    }
    return () => {
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      if (target && target.isConnected) {
        target.focus({ preventScroll: true });
      }
    };
  }, [open]);

  if (!open) return null;

  const frameless = Boolean(titleBar && titleBar !== 'native');

  // Light-dismiss only when both pointerdown and pointerup land on the backdrop itself, so
  // dragging a text selection from inside Settings out onto the scrim never closes it.
  const onBackdropPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    pressedBackdropRef.current = event.target === backdropRef.current;
  };

  const onBackdropPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const shouldClose = pressedBackdropRef.current && event.target === backdropRef.current;
    pressedBackdropRef.current = false;
    if (shouldClose && !hasNestedTopOverlay(dialogRef.current)) {
      onClose();
    }
  };

  return (
    <div
      ref={backdropRef}
      data-settings-overlay=""
      onPointerDown={onBackdropPointerDown}
      onPointerUp={onBackdropPointerUp}
      className={
        'qk-settings-backdrop fixed inset-0 z-30 flex items-end justify-center overflow-hidden overscroll-contain bg-overlay-scrim tablet:items-center tablet:p-6 ' +
        (frameless ? 'tablet:pt-10' : '')
      }
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="qk-settings-dialog-title"
        aria-label={t('nav.settings')}
        tabIndex={-1}
        className="qk-settings-dialog relative flex h-[92dvh] w-full flex-col overflow-hidden overscroll-contain rounded-t-sheet border-t border-line bg-surface-grouped text-text-primary shadow-overlay outline-none tablet:h-[min(704px,calc(100dvh-48px))] tablet:w-[min(920px,calc(100vw-48px))] tablet:rounded-sheet tablet:border tablet:bg-surface-card"
      >
        {children}
      </div>
    </div>
  );
}
