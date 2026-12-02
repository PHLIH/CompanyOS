import type { Metadata } from 'next';
import { preload } from 'react-dom';

import { HumanoidStage } from './humanoid-stage';

export const metadata: Metadata = {
  title: { absolute: 'Humanoid — Kortix' },
  robots: { index: false, follow: false },
};

export default function HumanoidPage() {
  // The figure downloads alongside the page's code instead of after it: same request as three's loader (cors,
  // same-origin credentials), so the loader takes the preloaded response.
  preload('/humanoid/figure.glb', { as: 'fetch', crossOrigin: 'anonymous' });
  return (
    <main className="relative h-dvh w-screen overflow-hidden bg-black">
      <HumanoidStage />
    </main>
  );
}
