import { useEffect, useRef, useState } from 'react';
import type { TurnTimerState } from '../hooks/useGameState';

/** Seconds left on the clock, refreshed a few times a second. */
function useSecondsLeft(timer: TurnTimerState | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!timer) return;
    setNow(Date.now());
    const interval = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(interval);
  }, [timer]);
  return timer ? Math.max(0, Math.ceil((timer.endsAt - now) / 1000)) : null;
}

interface TurnCountdownProps {
  timer: TurnTimerState | null;
  currentUserId?: string;
}

/**
 * The clock inside the turn pill: a draining bar plus the seconds left. In the
 * last ten seconds of your own clock it turns urgent and, on phones, buzzes once.
 */
export function TurnCountdown({ timer, currentUserId }: TurnCountdownProps) {
  const seconds = useSecondsLeft(timer);
  const mine = !!timer && timer.playerId === currentUserId;
  const urgent = seconds !== null && seconds <= 10;
  const buzzedFor = useRef<number | null>(null);

  useEffect(() => {
    if (!timer || !mine || !urgent || buzzedFor.current === timer.endsAt) return;
    buzzedFor.current = timer.endsAt;
    navigator.vibrate?.(120);
  }, [timer, mine, urgent]);

  if (!timer || seconds === null) return null;
  const fraction = Math.min(1, Math.max(0, (timer.endsAt - Date.now()) / timer.durationMs));
  return (
    <span className={`turn-countdown${urgent ? ' is-urgent' : ''}${mine ? ' is-mine' : ''}`}>
      <span className="turn-countdown__value" aria-label={`${seconds} seconds left`}>{seconds}s</span>
      <span className="turn-countdown__track" aria-hidden="true">
        <span className="turn-countdown__fill" style={{ transform: `scaleX(${fraction})` }} />
      </span>
    </span>
  );
}
