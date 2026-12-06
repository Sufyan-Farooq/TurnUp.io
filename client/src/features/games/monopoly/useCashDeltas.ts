import { useEffect, useRef, useState } from 'react';

/**
 * Watches each player's cash and returns the most recent change per player
 * for a short window, so balances can flash "+200" / "−110" when money moves.
 */
export function useCashDeltas(cash: Record<string, number>, visibleMs = 2600): Record<string, number> {
  const previous = useRef<Record<string, number> | null>(null);
  const [deltas, setDeltas] = useState<Record<string, number>>({});
  const timers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const signature = Object.entries(cash).map(([id, amount]) => `${id}:${amount}`).join('|');

  useEffect(() => {
    const before = previous.current;
    previous.current = { ...cash };
    if (!before) return; // first render: nothing has changed yet

    const changed: Record<string, number> = {};
    for (const [id, amount] of Object.entries(cash)) {
      if (before[id] !== undefined && before[id] !== amount) changed[id] = amount - before[id];
    }
    if (Object.keys(changed).length === 0) return;

    setDeltas(current => ({ ...current, ...changed }));
    for (const id of Object.keys(changed)) {
      clearTimeout(timers.current[id]);
      timers.current[id] = setTimeout(() => {
        setDeltas(current => {
          const next = { ...current };
          delete next[id];
          return next;
        });
      }, visibleMs);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, visibleMs]);

  useEffect(() => () => Object.values(timers.current).forEach(clearTimeout), []);

  return deltas;
}

export const formatCashDelta = (delta: number) =>
  `${delta > 0 ? '+' : '−'}$${Math.abs(delta).toLocaleString()}`;
