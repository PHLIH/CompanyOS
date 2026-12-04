'use client';

import { RobotIcon, ShareNetworkIcon, UsersIcon, UsersThreeIcon } from '@phosphor-icons/react';
import { listWorkspaceMembers, type WorkspaceRelationSubject } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { useTranslations } from '../../i18n';
import { AvatarGroup, AvatarGroupCount } from '../../primitives/avatar';
import { Button } from '../../primitives/button';
import { EntityAvatar } from '../../primitives/entity-avatar';
import { UserAvatar } from '../../primitives/user-avatar';
import { cn } from '../../internal/lib/utils';
import { shareRows, subjectKey } from '../access/relations/resource-share-dialog';
import { useResourceAccess } from '../access/relations/use-relations';
import { AgentShareDialog } from './agent-share-dialog';

/**
 * The header's share control: a stack of who has this agent (the access
 * model's relations on it) and Share, which opens `AgentShareDialog`. The
 * page owns the dialog's open state, so the Overview's People row opens the
 * same dialog. Everyone who reads the agent sees who has it; only its owner
 * or a workspace admin changes it (the dialog says so).
 */

/** How many avatars the stack shows before it folds the rest into "+N". */
const STACK_LIMIT = 3;

function SubjectAvatar({ subject, email }: { subject: WorkspaceRelationSubject; email: string | undefined }) {
  if (subject.type === 'user') return <UserAvatar email={email ?? subject.id} size="sm" />;
  const icon = subject.type === 'agent' ? RobotIcon : subject.type === 'group' ? UsersIcon : UsersThreeIcon;
  return <EntityAvatar icon={icon} size="sm" className="ring-secondary ring-2" />;
}

export function AgentShareControl({
  projectId,
  agentName,
  open,
  onOpenChange,
}: {
  projectId: string;
  agentName: string;
  /** The Share dialog, owned by the page. */
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('accessRelations');
  const access = useResourceAccess(projectId, { type: 'agent', id: agentName });
  const members = useQuery({ queryKey: [...qk.project.detail(projectId), 'share-members'], queryFn: () => listWorkspaceMembers(projectId), retry: false });
  const emailOf = (id: string) => members.data?.find((m) => m.user_id === id)?.email ?? undefined;
  const rows = useMemo(() => shareRows(access.data?.grants ?? [], ['user', 'editor', 'owner']), [access.data]);
  const shown = rows.slice(0, STACK_LIMIT);
  const rest = rows.length - shown.length;

  return (
    <div className="flex items-center gap-2">
      {rows.length > 0 ? (
        <button
          type="button"
          onClick={() => onOpenChange(true)}
          aria-label={t('whoHasAccess', { count: rows.length })}
          className={cn(
            'bg-secondary hover:bg-secondary/90 flex h-8 items-center rounded-md px-1 transition-colors duration-fast',
            'focus-visible:ring-ring/50 focus-visible:ring-2 focus-visible:outline-none',
          )}
        >
          <AvatarGroup className="*:data-[slot=avatar]:ring-secondary -space-x-1.5">
            {shown.map((row) => (
              <SubjectAvatar key={subjectKey(row.subject)} subject={row.subject} email={row.subject.type === 'user' ? emailOf(row.subject.id) : undefined} />
            ))}
            {rest > 0 ? <AvatarGroupCount className="h-6 w-auto min-w-6 px-1.5 text-xs tabular-nums">+{rest}</AvatarGroupCount> : null}
          </AvatarGroup>
        </button>
      ) : null}
      <Button variant="secondary" size="sm" onClick={() => onOpenChange(true)}>
        <ShareNetworkIcon className="size-3.5 shrink-0" />
        {t('share')}
      </Button>

      <AgentShareDialog projectId={projectId} agentName={agentName} open={open} onOpenChange={onOpenChange} />
    </div>
  );
}
