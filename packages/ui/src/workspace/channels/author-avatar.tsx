'use client';

import { AgentMark, type AgentMarkSize } from '../../internal/components/agent-mark';
import { KortixLogo } from '../../primitives/kortix-logo';
import { cn } from '../../lib/utils';
import { UserAvatar, type UserAvatarSize } from '../../primitives/user-avatar';
import type { ChannelAuthor } from './model/types';

/**
 * Edge in px per density. A person is a circle and an agent a rounded square
 * (its pixel-mark tile), decided from the author's kind, never guessed. The
 * edges match `UserAvatar`'s boxes on this spacing scale so both line up.
 */
const SIZES = {
  xs: { tile: 18, mark: 14, person: 'xs' },
  sm: { tile: 22, mark: 14, person: 'sm' },
  md: { tile: 29, mark: 21, person: 'md' },
  lg: { tile: 37, mark: 28, person: 'lg' },
} as const satisfies Record<string, { tile: number; mark: AgentMarkSize; person: UserAvatarSize }>;

export type AuthorAvatarSize = keyof typeof SIZES;

export function AuthorAvatar({ author, size = 'lg', className }: { author: ChannelAuthor; size?: AuthorAvatarSize; className?: string }) {
  const s = SIZES[size];
  if (author.kind === 'agent') {
    return <AgentMark slug={author.id} size={s.mark} tile={s.tile} label={author.name} className={cn('rounded-md', className)} />;
  }
  if (author.kind === 'system') {
    return (
      <span
        aria-hidden
        style={{ width: s.tile, height: s.tile }}
        className={cn('bg-muted text-muted-foreground inline-flex shrink-0 items-center justify-center rounded-md', className)}
      >
        <KortixLogo size={Math.round(s.tile / 2)} />
      </span>
    );
  }
  return (
    <span aria-hidden data-slot="author-avatar" className={cn('inline-flex shrink-0 [&_[data-slot=avatar]]:rounded-full [&_[data-slot=avatar-fallback]]:rounded-full', className)}>
      <UserAvatar email="" name={author.name} avatarUrl={author.avatarUrl ?? null} colorKey={author.id} size={s.person} />
    </span>
  );
}

/** Up to `max` faces overlapping, newest on top, then `+N`. */
export function AuthorStack({
  authors,
  max = 3,
  size = 'sm',
  className,
}: {
  authors: readonly ChannelAuthor[];
  max?: number;
  size?: AuthorAvatarSize;
  className?: string;
}) {
  const shown = authors.slice(-max);
  const rest = authors.length - shown.length;
  return (
    <span className={cn('inline-flex items-center', className)}>
      <span className="flex -space-x-1.5">
        {shown.map((author) => (
          <span key={`${author.kind}:${author.id}`} className="ring-background inline-flex rounded-full ring-2 [&_[data-slot=agent-mark]]:rounded-md">
            <AuthorAvatar author={author} size={size} />
          </span>
        ))}
      </span>
      {rest > 0 ? <span className="text-muted-foreground ml-1 text-xs tabular-nums">+{rest}</span> : null}
    </span>
  );
}
