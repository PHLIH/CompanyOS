'use client';

/**
 * Agentation: the click-to-annotate toolbar for local UI testing with an agent.
 *
 * Local only, twice over: the root layout mounts this only when
 * `NODE_ENV === 'development'`, so a production build drops it, and it
 * renders only on a loopback host, so a dev server reached through a
 * tunnel or a LAN address shows nothing. Annotations go to the
 * `agentation-mcp` server on port 4747 (`npx agentation-mcp server`).
 */

import dynamic from 'next/dynamic';
import { useEffect, useState } from 'react';

const Agentation = dynamic(() => import('agentation').then((mod) => mod.Agentation), {
  ssr: false,
});

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export function AgentationDev() {
  const [local, setLocal] = useState(false);
  useEffect(() => {
    setLocal(LOCAL_HOSTS.has(window.location.hostname));
  }, []);
  if (!local) return null;
  return <Agentation endpoint="http://localhost:4747" />;
}
