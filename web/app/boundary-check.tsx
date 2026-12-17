'use client';

import { useEffect, useState } from 'react';

type Status =
  | { state: 'checking' }
  | { state: 'answered'; code: number }
  | { state: 'unreachable'; reason: string };

/**
 * Calls the Express server through the permanent compatibility prefix.
 *
 * A 401 is the pass condition, not a failure: it means Express received the
 * request, matched the same handler it serves at /api/invoices, and refused
 * it for lack of a token. That is the whole claim this page makes, that two
 * systems are serving the same traffic at once.
 */
export function BoundaryCheck(): React.ReactElement {
  const [status, setStatus] = useState<Status>({ state: 'checking' });

  useEffect(() => {
    const controller = new AbortController();

    fetch('/api/legacy/invoices', { signal: controller.signal })
      .then((response) => {
        setStatus({ state: 'answered', code: response.status });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setStatus({
          state: 'unreachable',
          reason: error instanceof Error ? error.message : 'request failed',
        });
      });

    return () => {
      controller.abort();
    };
  }, []);

  if (status.state === 'checking') {
    return <span className="mono">checking…</span>;
  }

  if (status.state === 'unreachable') {
    return (
      <span className="mono pending">
        unreachable, {status.reason}
      </span>
    );
  }

  const expected = status.code === 401;
  return (
    <span className={`mono ${expected ? 'ok' : 'pending'}`}>
      {status.code}
      {expected ? ' — Express answered, token refused' : ' — unexpected'}
    </span>
  );
}
