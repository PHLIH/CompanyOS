'use client';

import { RobotIcon } from '@phosphor-icons/react';
import { createContext, memo, type ReactNode, useCallback, useContext, useMemo } from 'react';

import { MarkdownLinkRendererContext } from '../../markdown/unified-markdown';
import { UnifiedMarkdown } from '../../markdown';
import { cn } from '../../lib/utils';
import { useTranslations } from '../../i18n';
import { type MentionKind, type MentionNamer, type MentionRef, mentionLabel, splitMentions } from './model/mention-tokens';

/** The link prefix a mention token becomes inside markdown, so the renderer hands it back as a chip. */
const MENTION_HREF = '#kx-mention/';

/** Who a mention names, and what a click on its chip does. One per conversation view. */
export interface MentionResolver {
  name: MentionNamer;
  viewerId: string | null;
  onOpen?: (ref: MentionRef) => void;
}

export const MentionResolverContext = createContext<MentionResolver>({ name: () => null, viewerId: null });

function escapeLabel(label: string): string {
  return label.replace(/[[\]\\]/g, (char) => `\\${char}`);
}

/** Markdown in which every mention token is a fragment link the chip renderer recognises. */
export function tokensToMarkdown(text: string, name: MentionNamer): string {
  return splitMentions(text)
    .map((segment) => {
      if (segment.type === 'text') return segment.text;
      const { kind, id } = segment.mention;
      return `[${escapeLabel(mentionLabel(segment.mention, name))}](${MENTION_HREF}${kind}/${encodeURIComponent(id)})`;
    })
    .join('');
}

function parseMentionHref(href: string): MentionRef | null {
  if (!href.startsWith(MENTION_HREF)) return null;
  const [kind, id] = href.slice(MENTION_HREF.length).split('/');
  if ((kind !== 'user' && kind !== 'agent' && kind !== 'space') || !id) return null;
  return { kind: kind as MentionKind, id: decodeURIComponent(id) };
}

/**
 * A mention chip in a sent message: a person reads `@Ana`, an agent leads
 * with the robot glyph, a channel reads `#general`. A mention of the viewer
 * takes the blue tint, the one hue that says "this is about you".
 */
export function MentionChip({ mention, label, self, onOpen }: { mention: MentionRef; label: string; self: boolean; onOpen?: () => void }) {
  const t = useTranslations('channels.message');
  const isAgent = mention.kind === 'agent';
  const text = isAgent ? label.replace(/^@/, '') : label;
  return (
    <button
      type="button"
      data-mention={mention.kind}
      data-mention-self={self || undefined}
      aria-label={isAgent ? t('agentMention', { name: text }) : undefined}
      onClick={onOpen}
      className={cn(
        'inline-flex items-baseline gap-0.5 rounded-sm px-1 align-baseline font-medium whitespace-nowrap',
        'transition-colors duration-fast',
        self ? 'bg-kortix-blue/15 text-foreground hover:bg-kortix-blue/25' : 'bg-primary/[0.08] text-foreground hover:bg-foreground/10',
        !onOpen && 'cursor-default',
      )}
    >
      {isAgent ? <RobotIcon aria-hidden className="size-[0.95em] shrink-0 self-center" /> : null}
      {text}
    </button>
  );
}

/**
 * A message body: markdown with chat line breaks (one newline is one line),
 * mention tokens as chips, and " (edited)" at the end when it changed.
 */
export const MessageText = memo(function MessageText({
  text,
  edited,
  large,
  className,
}: {
  text: string;
  edited?: boolean;
  /** An emoji-only message: drawn large, as in Slack. */
  large?: boolean;
  className?: string;
}) {
  const t = useTranslations('channels.message');
  const resolver = useContext(MentionResolverContext);
  const markdown = useMemo(() => tokensToMarkdown(text, resolver.name), [text, resolver.name]);
  const renderLink = useCallback(
    (href: string, children: ReactNode): ReactNode | null => {
      const mention = parseMentionHref(href);
      if (!mention) return null;
      const label = typeof children === 'string' ? children : mentionLabel(mention, resolver.name);
      const self = mention.kind === 'user' && mention.id === resolver.viewerId;
      return (
        <MentionChip mention={mention} label={label} self={self} onOpen={resolver.onOpen ? () => resolver.onOpen?.(mention) : undefined} />
      );
    },
    [resolver],
  );
  if (large) {
    return (
      <p className={cn('text-4xl leading-tight', className)}>
        {text.trim()}
        {edited ? <EditedMark label={t('edited')} hint={t('editedHint')} /> : null}
      </p>
    );
  }
  return (
    <div className={cn('relative min-w-0', className)}>
      <MarkdownLinkRendererContext.Provider value={renderLink}>
        <UnifiedMarkdown
          content={markdown}
          trust="untrusted"
          lineBreaks="chat"
          className="text-sm [&_.kortix-markdown_div]:font-normal [&_div]:my-1 [&>div>div:first-child]:mt-0"
        />
      </MarkdownLinkRendererContext.Provider>
      {edited ? <EditedMark label={t('edited')} hint={t('editedHint')} /> : null}
    </div>
  );
});

function EditedMark({ label, hint }: { label: string; hint: string }) {
  return (
    <span title={hint} className="text-muted-foreground ml-1 text-xs">
      {label}
    </span>
  );
}
