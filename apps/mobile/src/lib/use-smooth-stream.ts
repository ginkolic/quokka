// Mobile adaptive text smoother (~30fps cadence to stay light on the RN JS thread/Fabric bridge)
// using @quokka/client-core's shared boundary-safe streaming buffer (DESIGN 11).
import {
  createSmoothStreamState,
  hasPendingSmoothText,
  stepSmoothStream,
  syncSmoothStreamTarget,
  type SmoothStreamState,
} from '@quokka/client-core';
import { useEffect, useRef, useState } from 'react';
import { usePrefersReducedMotion } from '../components/ui.tsx';

const MOBILE_STEP_MS = 32;

export function useMobileSmoothStream(targetText: string, streaming: boolean): string {
  const reducedMotion = usePrefersReducedMotion();
  const stateRef = useRef<SmoothStreamState | null>(null);
  if (stateRef.current === null) {
    stateRef.current = createSmoothStreamState(targetText, true);
  }
  const [displayed, setDisplayed] = useState(() => stateRef.current!.displayed);
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;
  const reducedRef = useRef(reducedMotion);
  reducedRef.current = reducedMotion;
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastTickRef = useRef<number>(Date.now());

  useEffect(() => {
    const next = syncSmoothStreamTarget(stateRef.current!, targetText, reducedMotion);
    stateRef.current = next;

    if (next.displayed !== displayed) {
      setDisplayed(next.displayed);
    }

    const stop = () => {
      if (timerRef.current !== null) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };

    if (reducedMotion || !hasPendingSmoothText(next)) {
      stop();
      return;
    }

    if (timerRef.current !== null) return;
    lastTickRef.current = Date.now();
    timerRef.current = setInterval(() => {
      const now = Date.now();
      const dt = Math.max(16, Math.min(50, now - lastTickRef.current));
      lastTickRef.current = now;
      const current = stateRef.current!;
      const stepped = stepSmoothStream(current, dt, {
        streaming: streamingRef.current,
        reducedMotion: reducedRef.current,
      });
      stateRef.current = stepped;
      if (stepped.displayed !== current.displayed) {
        setDisplayed(stepped.displayed);
      }
      if (!hasPendingSmoothText(stepped)) {
        stop();
      }
    }, MOBILE_STEP_MS);
  }, [targetText, streaming, reducedMotion]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    },
    [],
  );

  if (reducedMotion) return targetText;
  return displayed;
}
