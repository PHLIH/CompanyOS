'use client';

import { cn } from '../../lib/utils';

/**
 * Three 4px dots that pulse in turn (Buzz §4.9: opacity 0.35 ↔ 1 over 1.4 s,
 * staggered). Opacity only, so reduced motion keeps them as they are.
 */
export function TypingDots({ className }: { className?: string }) {
  return (
    <span aria-hidden className={cn('inline-flex items-center gap-0.5', className)}>
      {[0, 200, 400].map((delay) => (
        <span
          key={delay}
          style={{ animationDelay: `${delay}ms` }}
          className="size-1 animate-pulse rounded-full bg-current opacity-35 motion-reduce:animate-none"
        />
      ))}
    </span>
  );
}
