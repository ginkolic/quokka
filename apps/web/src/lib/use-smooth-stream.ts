// React hook wrapping @quokka/client-core's adaptive smooth-stream engine on requestAnimationFrame.
// Keeps initial mount text revealed immediately (safe for SSR and tab switches) while smoothing all
// subsequently arriving chunks at 60/120Hz and honoring prefers-reduced-motion (DESIGN 11).
import {
  createSmoothStreamState,
  hasPendingSmoothText,
  stepSmoothStream,
  syncSmoothStreamTarget,
  type SmoothStreamState,
} from '@quokka/client-core';
import { useEffect, useRef, useState } from 'react';

function readReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  );
}

export function useSmoothStream(
  targetText: string,
  streaming: boolean,
  options?: {
    /** Called after each revealed-text advance so callers can drive smooth stick-to-bottom. */
    onAdvance?: () => void;
  },
): string {
  const [reducedMotion, setReducedMotion] = useState(readReducedMotion);
  const stateRef = useRef<SmoothStreamState | null>(null);
  if (stateRef.current === null) {
    // Reveal already-present text immediately (SSR, reconnect snapshot, or returning mid-stream).
    stateRef.current = createSmoothStreamState(targetText, true);
  }
  const [displayed, setDisplayed] = useState(() => stateRef.current!.displayed);
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;
  const onAdvanceRef = useRef(options?.onAdvance);
  onAdvanceRef.current = options?.onAdvance;
  const rafRef = useRef<number | null>(null);
  const lastFrameRef = useRef<number | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => setReducedMotion(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    const next = syncSmoothStreamTarget(stateRef.current!, targetText, reducedMotion);
    stateRef.current = next;

    if (next.displayed !== displayed) {
      setDisplayed(next.displayed);
      onAdvanceRef.current?.();
    }

    const cancel = () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      lastFrameRef.current = null;
    };

    if (typeof window === 'undefined' || reducedMotion || !hasPendingSmoothText(next)) {
      cancel();
      return;
    }

    if (rafRef.current !== null) return;

    const tick = (now: number) => {
      const prevTime = lastFrameRef.current ?? now;
      lastFrameRef.current = now;
      const dt = now - prevTime || 16.67;
      const current = stateRef.current!;
      const stepped = stepSmoothStream(current, dt, {
        streaming: streamingRef.current,
        reducedMotion: reducedMotionRef.current,
      });
      stateRef.current = stepped;
      if (stepped.displayed !== current.displayed) {
        setDisplayed(stepped.displayed);
        onAdvanceRef.current?.();
      }
      if (hasPendingSmoothText(stepped)) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        rafRef.current = null;
        lastFrameRef.current = null;
      }
    };

    rafRef.current = requestAnimationFrame(tick);
  }, [targetText, streaming, reducedMotion]);

  useEffect(
    () => () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    },
    [],
  );

  // Under SSR or reduced motion, always reflect targetText directly without waiting for effects.
  if (typeof window === 'undefined' || reducedMotion) return targetText;
  return displayed;
}
