'use client';

import { ArrowRightIcon, XIcon } from '@phosphor-icons/react';
import { useSession } from '@kortix/sdk/react';

import { useTranslations } from '../../i18n';
import { uiRoutes } from '../../lib/routes';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { UiLink as Link } from '../../providers/ui-provider';
import { SessionThread } from '../../session/thread/session-thread';
import { AuthorAvatar } from './author-avatar';

/**
 * "View activity" (D6): the agent's own session beside the conversation,
 * read-only and compact, live while it works. "Open session" goes to the
 * full session page, where a person with access can steer it.
 */
export function ActivityPanel({
  projectId,
  sessionId,
  agentName,
  agentLabel,
  place,
  onClose,
}: {
  projectId: string;
  sessionId: string;
  agentName: string | null;
  agentLabel: string | null;
  place: string;
  onClose: () => void;
}) {
  const t = useTranslations('channels.activity');
  const session = useSession(projectId, sessionId);
  const name = agentLabel ?? session.agentName ?? t('agent');
  return (
    <aside aria-label={t('title', { name })} className="bg-background flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b px-5">
        {agentName ? <AuthorAvatar author={{ kind: 'agent', id: agentName, name }} size="sm" /> : null}
        <div className="flex min-w-0 flex-col">
          <h2 className="text-foreground truncate text-sm font-medium">{t('title', { name })}</h2>
          <span className="text-muted-foreground truncate text-xs">{place}</span>
        </div>
        <span className="ml-auto flex items-center gap-1">
          <Button asChild variant="ghost" size="xs">
            <Link href={uiRoutes().session(projectId, sessionId)}>
              {t('openSession')}
              <ArrowRightIcon />
            </Link>
          </Button>
          <Hint label={t('close')} side="bottom">
            <Button variant="ghost" size="icon-sm" aria-label={t('close')} onClick={onClose} className="[&_svg]:size-4">
              <XIcon />
            </Button>
          </Hint>
        </span>
      </header>
      <SessionThread session={session} hideHeader readOnly density="compact" className="min-h-0 flex-1" />
    </aside>
  );
}
