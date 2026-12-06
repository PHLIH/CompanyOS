'use client';

import Link from '@/components/site-link';
import { useRequestDemo } from '@/features/contact/request-demo-provider';
import { MarketingButton } from '@/features/marketing/kit/marketing-button';
import { useAuth } from '@/features/providers/auth-provider';
import { trackCtaSignup } from '@/lib/analytics/gtm';
import { cn } from '@kortix/ui';
import { HoverPrefetchLink } from '@kortix/ui/internal/components/hover-prefetch-link';
import { latestProjectPath } from '@kortix/ui/internal/lib/onboarding/last-project-cookie';
import { KortixLogo } from '@kortix/ui/kortix-logo';
import { ArrowRightIcon } from '@phosphor-icons/react';
import { useSyncExternalStore } from 'react';

import { storyActions, type StorySlug } from './registry';

const noSubscription = () => () => {};

/**
 * Where "Start for free" goes: `/auth`, or the visitor's last project once
 * signed in. The server renders `/auth` (the cookie is browser-only); the
 * browser adopts the remembered project after hydration.
 */
function useStartHref() {
  const { user } = useAuth();
  return useSyncExternalStore(
    noSubscription,
    () => (user ? latestProjectPath(user.id) : '/auth'),
    () => '/auth',
  );
}

/**
 * The two actions every story ends on. "Start for free" is a real anchor
 * (middle-click, copy link) and fires `cta_signup_clicked` with the story's
 * path. "Book a call" opens the global demo modal; the lead records
 * `story-<slug>-<place>` as its source, so each story and each spot on it
 * can be compared.
 */
export function StoryActions({
  slug,
  place,
  size = 'md',
  className,
}: {
  slug: StorySlug;
  place: 'bar' | 'end';
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}) {
  const openDemo = useRequestDemo();
  const href = useStartHref();
  const inBar = place === 'bar';
  return (
    <div className={cn('flex items-center gap-2', className)}>
      <MarketingButton
        variant="secondary"
        size={size}
        className={cn(inBar ? 'hit-area-y-3 hidden sm:inline-flex' : 'hit-area-y-1 min-w-36')}
        onClick={() => openDemo({ source: `story-${slug}-${place}` })}
      >
        {storyActions.call}
      </MarketingButton>
      <MarketingButton
        variant="primary"
        size={size}
        className={cn(inBar ? 'hit-area-y-3' : 'hit-area-y-1 min-w-36', !inBar && 'order-first')}
        asChild
      >
        <HoverPrefetchLink href={href} prefetch onClick={trackCtaSignup}>
          {storyActions.start}
          {inBar ? null : <ArrowRightIcon />}
        </HoverPrefetchLink>
      </MarketingButton>
    </div>
  );
}

/**
 * The top row of a story: the logo home, and the two actions. It sits inside
 * the pinned stage, so it stays for the whole story and leaves with it when
 * the site footer scrolls in.
 */
export function StoryBar({ slug }: { slug: StorySlug }) {
  return (
    <header
      className="absolute inset-x-0 top-0 z-50 flex items-center justify-between gap-3 px-4 py-3 sm:px-6"
      data-kx-titlebar-owner=""
    >
      <Link href="/" aria-label="Kortix home" className="text-foreground transition-colors duration-slower">
        <KortixLogo size={15} variant="brandmark" />
      </Link>
      <StoryActions slug={slug} place="bar" size="sm" />
    </header>
  );
}
