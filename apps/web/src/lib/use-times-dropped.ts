import { useEffect, useRef, useState } from 'react';

/**
 * How many times `value` went from present to undefined. Live steps are dropped after a resync and
 * once a task has long ended (client-core's `liveSteps`); a page that shows them reads again then.
 */
export function useTimesDropped(value: unknown): number {
  const present = value !== undefined;
  const wasPresent = useRef(present);
  const [times, setTimes] = useState(0);
  useEffect(() => {
    if (wasPresent.current && !present) setTimes((n) => n + 1);
    wasPresent.current = present;
  }, [present]);
  return times;
}
