'use client';

import { startProjectSession } from '@kortix/sdk';
import { useEffect, useState } from 'react';

/**
 * The box a call rings: the session's sandbox, once /start says it is ready (its external id). A placed call waits
 * here while a fresh session's box boots; `failed` when it never becomes ready. Mount it once per call (key it by
 * the session): the answer belongs to the session it was asked for.
 */
export function useCallBox(projectId: string, sessionId: string): { sandboxId?: string; failed?: boolean } {
  const [box, setBox] = useState<{ sandboxId?: string; failed?: boolean }>({});
  useEffect(() => {
    let stopped = false;
    void (async () => {
      // Each /start long-polls up to 25 s; a fresh session's first ones may find no row yet (null): asked again.
      for (let i = 0; i < 24 && !stopped; i++) {
        const started = await startProjectSession(projectId, sessionId, 25_000).catch(() => undefined);
        if (stopped) return;
        const sandboxId = started?.stage === 'ready' ? started.sandbox?.external_id : undefined;
        if (sandboxId) return void setBox({ sandboxId });
        if (started && started.stage === 'failed' && !started.retriable) return void setBox({ failed: true });
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (!stopped) setBox({ failed: true });
    })();
    return () => {
      stopped = true;
    };
  }, [projectId, sessionId]);
  return box;
}
