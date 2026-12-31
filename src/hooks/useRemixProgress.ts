import { useEffect, useRef } from 'react';
import { connectProgress, getSessionStatus } from '../api/client';
import type { AppAction, ProgressEvent } from '../types';

const TIMEOUT_BY_STEP: Record<string, number> = {
  downloading: 120_000, // 2 minutes per song download
  separating: 180_000, // 3 minutes (cold start + separation)
  analyzing: 60_000,
  interpreting: 60_000,
  processing: 120_000,
  rendering: 120_000,
  queue_position: 600_000, // 10 minutes — could be waiting a while
  queue_estimate: 600_000,
  processing_started: 120_000,
};
const DEFAULT_TIMEOUT = 120_000;
const TICK_INTERVAL_MS = 250;

export function useRemixProgress(
  sessionId: string | null,
  dispatch: React.Dispatch<AppAction>,
) {
  const eventSourceRef = useRef<EventSource | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const delayTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const errorCountRef = useRef(0);
  const currentStepRef = useRef<string>('separating');

  useEffect(() => {
    if (!sessionId) return;

    let tickInterval: number | undefined;
    const startTicking = () => {
      if (tickInterval !== undefined) return;
      tickInterval = window.setInterval(() => dispatch({ type: 'PROGRESS_TICK' }), TICK_INTERVAL_MS);
    };
    const stopTicking = () => {
      window.clearInterval(tickInterval);
      tickInterval = undefined;
    };

    const resetTimeout = () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
      const ms = TIMEOUT_BY_STEP[currentStepRef.current] ?? DEFAULT_TIMEOUT;
      timeoutRef.current = setTimeout(async () => {
        // Before showing an error, check if the pipeline actually finished.
        // Mobile Safari suspends timers when backgrounded — the timeout can
        // fire immediately on return even though the backend completed fine.
        try {
          const status = await getSessionStatus(sessionId);
          if (status.status === 'complete' && status.last_event) {
            dispatch({
              type: 'PROGRESS_EVENT',
              event: { step: 'rendering', detail: 'Complete!', progress: 1.0 },
            });
            delayTimeoutRef.current = setTimeout(() => {
              dispatch({
                type: 'REMIX_READY',
                explanation: status.last_event?.explanation ?? '',
                warnings: status.last_event?.warnings ?? [],
                usedFallback: status.last_event?.usedFallback ?? false,
                keyWarning: status.last_event?.keyWarning,
              });
            }, 800);
            stopTicking();
            eventSourceRef.current?.close();
            return;
          }
          if (status.status === 'processing') {
            // Still running — reset timeout and let SSE continue
            resetTimeout();
            return;
          }
          if (status.status === 'queued') {
            // Still queued — re-emit queue event so the UI stays in queue mode
            dispatch({
              type: 'PROGRESS_EVENT',
              event: { step: 'queue_position', detail: 'Waiting for an open slot...', progress: 0 },
            });
            resetTimeout();
            return;
          }
        } catch {
          // Status endpoint unreachable — fall through to error
        }
        dispatch({
          type: 'ERROR',
          message: 'Processing is taking longer than expected. Please try again.',
          source: 'timeout',
        });
        stopTicking();
        eventSourceRef.current?.close();
      }, ms);
    };

    const es = connectProgress(sessionId);
    eventSourceRef.current = es;
    errorCountRef.current = 0;

    es.onopen = startTicking;

    es.onmessage = (event) => {
      errorCountRef.current = 0; // Reset on any successful message
      try {
        const data: ProgressEvent = JSON.parse(event.data);

        // Keepalive -- reset timeout but don't update UI
        if (data.step === 'keepalive') {
          resetTimeout();
          return;
        }

        // processing_started is a transitional event (queue → active).
        // Skip it so the queue UI persists until real progress arrives.
        if (data.step === 'processing_started') {
          currentStepRef.current = data.step;
          resetTimeout();
          return;
        }

        currentStepRef.current = data.step;
        resetTimeout();

        if (data.step === 'complete') {
          // Push animation to full merge/glow state
          dispatch({
            type: 'PROGRESS_EVENT',
            event: { step: 'rendering', detail: 'Complete!', progress: 1.0 },
          });
          // Delay transition to ready phase so the merge animation holds
          delayTimeoutRef.current = setTimeout(() => {
            dispatch({
              type: 'REMIX_READY',
              explanation: data.explanation ?? '',
              warnings: data.warnings ?? [],
              usedFallback: data.usedFallback ?? false,
              keyWarning: data.keyWarning,
            });
          }, 800);
          stopTicking();
          es.close();
          return;
        }

        if (data.step === 'error') {
          // Forward the structured-error fields (optional, pending backend).
          dispatch({
            type: 'ERROR',
            message: data.detail || 'Something went wrong.',
            errorClass: data.error_class,
            failedSong: data.failed_song,
          });
          stopTicking();
          es.close();
          return;
        }

        dispatch({ type: 'PROGRESS_EVENT', event: data });
      } catch {
        // Malformed event -- log and ignore
        console.warn('Malformed SSE event:', event.data);
      }
    };

    es.onerror = async () => {
      stopTicking();
      errorCountRef.current++;
      if (errorCountRef.current >= 5) {
        // Before giving up, check if the pipeline finished while we were disconnected
        try {
          const status = await getSessionStatus(sessionId);
          if (status.status === 'complete' && status.last_event) {
            dispatch({
              type: 'PROGRESS_EVENT',
              event: { step: 'rendering', detail: 'Complete!', progress: 1.0 },
            });
            delayTimeoutRef.current = setTimeout(() => {
              dispatch({
                type: 'REMIX_READY',
                explanation: status.last_event?.explanation ?? '',
                warnings: status.last_event?.warnings ?? [],
                usedFallback: status.last_event?.usedFallback ?? false,
                keyWarning: status.last_event?.keyWarning,
              });
            }, 800);
            es.close();
            return;
          }
        } catch {
          // Status endpoint unreachable — fall through to error
        }
        dispatch({
          type: 'ERROR',
          message: 'Lost connection to the server. Please try again.',
          source: 'connection',
        });
        es.close();
      }
      // Otherwise let EventSource auto-reconnect
    };

    resetTimeout();

    return () => {
      stopTicking();
      es.close();
      eventSourceRef.current = null;
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
      if (delayTimeoutRef.current) clearTimeout(delayTimeoutRef.current);
    };
  }, [sessionId, dispatch]);
}
