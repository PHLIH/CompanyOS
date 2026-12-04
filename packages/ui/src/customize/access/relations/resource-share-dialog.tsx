'use client';

import { RobotIcon, ShareNetworkIcon, UsersIcon, UsersThreeIcon, XIcon } from '@phosphor-icons/react';
import {
  getProjectDetail,
  listWorkspaceGroups,
  listWorkspaceMembers,
  type WorkspaceRelation,
  type WorkspaceRelationResource,
  type WorkspaceRelationSubject,
} from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';

import { useTranslations } from '../../../i18n';
import { agentDisplayName } from '../../../internal/components/agent-mark';
import { Button } from '../../../primitives/button';
import { EntityAvatar } from '../../../primitives/entity-avatar';
import Hint from '../../../primitives/hint';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalHeader, ModalTitle } from '../../../primitives/modal';
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '../../../primitives/select';
import { Skeleton } from '../../../primitives/skeleton';
import { errorToast, successToast } from '../../../primitives/toast';
import { UserAvatar } from '../../../primitives/user-avatar';
import { toArray } from '../../shared/utils';
import { relationLabel } from './agent-can-access';
import { useRelationMutations, useResourceAccess } from './use-relations';

/** A level of access, lowest first: use it, edit it, own it (edit and decide who has access). */
export type ShareLevel = 'user' | 'editor' | 'owner';

const RANK: Record<ShareLevel, number> = { user: 0, editor: 1, owner: 2 };

/** One row per subject: the highest level it holds. */
export function shareRows(grants: readonly WorkspaceRelation[], levels: readonly ShareLevel[]): Array<{ subject: WorkspaceRelationSubject; level: ShareLevel; held: ShareLevel[] }> {
  const bySubject = new Map<string, { subject: WorkspaceRelationSubject; level: ShareLevel; held: ShareLevel[] }>();
  for (const g of grants) {
    const level = g.relation as ShareLevel;
    if (!levels.includes(level)) continue;
    const key = subjectKey(g.subject);
    const row = bySubject.get(key);
    if (!row) bySubject.set(key, { subject: g.subject, level, held: [level] });
    else {
      row.held.push(level);
      if (RANK[level] > RANK[row.level]) row.level = level;
    }
  }
  return [...bySubject.values()];
}

export const subjectKey = (s: WorkspaceRelationSubject) => (s.type === 'members' ? 'members' : `${s.type}:${s.id}`);

/**
 * Who has access to one agent, skill or trigger, and at which level: the
 * relations of the access model (apps/api/src/access/). One row per person,
 * group, agent or everyone in the workspace; workspace admins always own it.
 *
 *   Workspace admins                 Owner · always
 *   Ada Lovelace  ada@example.test   [Can edit ▾] [×]
 *   Finance       Group              [Can use  ▾] [×]
 *   [Add people, groups or agents ▾]
 *
 * Only its owner or a workspace admin changes the list (`can_manage`, decided
 * by the server); anyone else reads it.
 */
export function ResourceShareDialog({
  projectId,
  resource,
  name,
  levels,
  open,
  onOpenChange,
}: {
  projectId: string;
  resource: WorkspaceRelationResource;
  /** The name people read: an agent's title, a skill's name, a trigger's name. */
  name: string;
  /** The levels this type has, lowest first: an agent `user`, `editor`, `owner`; a skill or a trigger `editor`, `owner`. */
  levels: readonly ShareLevel[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('accessRelations');
  const access = useResourceAccess(projectId, resource, open);
  const { grant, revoke, busy } = useRelationMutations(projectId);
  const members = useQuery({ queryKey: [...qk.project.detail(projectId), 'share-members'], queryFn: () => listWorkspaceMembers(projectId), enabled: open, retry: false });
  const groups = useQuery({ queryKey: [...qk.project.detail(projectId), 'share-groups'], queryFn: () => listWorkspaceGroups(projectId), enabled: open, retry: false });
  const detail = useQuery({ queryKey: qk.project.detail(projectId), queryFn: () => getProjectDetail(projectId), enabled: open, ...contract('config') });

  const canManage = access.data?.can_manage === true;
  const rows = useMemo(() => shareRows(access.data?.grants ?? [], levels), [access.data, levels]);
  const agents = toArray(detail.data?.config?.agents).map((a) => ({ name: a.name, label: agentDisplayName(a.name, a.title) }));

  const nameOf = (s: WorkspaceRelationSubject) => {
    if (s.type === 'members') return t('everyMember');
    if (s.type === 'agent') return agents.find((a) => a.name === s.id)?.label ?? s.id;
    if (s.type === 'group') return groups.data?.find((g) => g.group_id === s.id)?.name ?? s.id;
    return members.data?.find((m) => m.user_id === s.id)?.email ?? s.id;
  };
  // A person's or group's name is a request away: a placeholder, never their id, until it arrives.
  const namePending = (s: WorkspaceRelationSubject) => (s.type === 'user' && members.isPending) || (s.type === 'group' && groups.isPending);
  const kindOf = (s: WorkspaceRelationSubject) =>
    s.type === 'agent' ? t('agentMeta') : s.type === 'group' ? t('groupMeta') : s.type === 'members' ? t('membersMeta') : t('personMeta');

  const notify = { onSuccess: () => successToast(t('granted')), onError: (e: Error) => errorToast(e.message || t('failed')) };
  const add = (value: string) => {
    const subject: WorkspaceRelationSubject =
      value === 'members' ? { type: 'members' } : { type: value.slice(0, value.indexOf(':')) as 'user' | 'group' | 'agent', id: value.slice(value.indexOf(':') + 1) };
    grant.mutate({ resource, relation: levels[0]!, subject }, notify);
  };
  // A new level is granted before the old ones go, so the subject never drops to none in between.
  const change = async (row: ReturnType<typeof shareRows>[number], level: ShareLevel) => {
    try {
      await grant.mutateAsync({ resource, relation: level, subject: row.subject });
      for (const old of row.held.filter((l) => l !== level)) await revoke.mutateAsync({ resource, relation: old, subject: row.subject });
      successToast(t('granted'));
    } catch (error) {
      errorToast((error as Error).message || t('failed'));
    }
  };
  const remove = async (row: ReturnType<typeof shareRows>[number]) => {
    try {
      for (const level of row.held) await revoke.mutateAsync({ resource, relation: level, subject: row.subject });
      successToast(t('removed'));
    } catch (error) {
      errorToast((error as Error).message || t('failed'));
    }
  };

  const held = new Set(rows.map((r) => subjectKey(r.subject)));
  const people = (members.data ?? []).filter((m) => !held.has(`user:${m.user_id}`));
  const groupOptions = (groups.data ?? []).filter((g) => !held.has(`group:${g.group_id}`));
  const agentOptions = agents.filter((a) => !(resource.type === 'agent' && a.name === resource.id) && !held.has(`agent:${a.name}`));

  return (
    <Modal open={open} onOpenChange={onOpenChange}>
      <ModalContent className="sm:max-w-lg" data-testid="resource-share-dialog">
        <ModalHeader>
          <ModalTitle>{t('shareTitle', { name })}</ModalTitle>
          <ModalDescription className="text-pretty">{t('shareDescription', { name })}</ModalDescription>
        </ModalHeader>
        <ModalBody className="space-y-3 pb-5">
          <ul className="divide-border divide-y">
            <li className="flex items-center gap-3 py-2">
              <EntityAvatar icon={UsersThreeIcon} size="sm" />
              <span className="min-w-0 flex-1">
                <span className="text-foreground block truncate text-sm">{t('workspaceAdmins')}</span>
                <span className="text-muted-foreground block truncate text-xs">{t('workspaceAdminsMeta')}</span>
              </span>
              <span className="text-muted-foreground text-xs">{t('relationOwner')}</span>
            </li>
            {access.isPending ? (
              <li className="py-2">
                <Skeleton className="h-6 w-56 rounded-sm" />
              </li>
            ) : (
              rows.map((row) => (
                <li key={subjectKey(row.subject)} className="flex items-center gap-3 py-2" data-testid={`share-row-${subjectKey(row.subject)}`}>
                  {row.subject.type === 'agent' ? (
                    <EntityAvatar icon={RobotIcon} size="sm" />
                  ) : row.subject.type === 'group' ? (
                    <EntityAvatar icon={UsersIcon} size="sm" />
                  ) : row.subject.type === 'members' ? (
                    <EntityAvatar icon={UsersThreeIcon} size="sm" />
                  ) : (
                    <UserAvatar email={nameOf(row.subject)} size="sm" />
                  )}
                  <span className="min-w-0 flex-1">
                    {namePending(row.subject) ? (
                      <Skeleton className="h-4 w-40 rounded-sm" />
                    ) : (
                      <span className="text-foreground block truncate text-sm">{nameOf(row.subject)}</span>
                    )}
                    <span className="text-muted-foreground block truncate text-xs">{kindOf(row.subject)}</span>
                  </span>
                  {canManage ? (
                    <>
                      <Select value={row.level} onValueChange={(level) => void change(row, level as ShareLevel)} disabled={busy}>
                        <SelectTrigger aria-label={t('levelFor', { name: nameOf(row.subject) })} className="h-8 w-32">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent align="end">
                          {levels.map((level) => (
                            <SelectItem key={level} value={level}>
                              {relationLabel(t, level)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <Hint label={t('remove')}>
                        <Button variant="ghost" size="icon-sm" aria-label={`${t('remove')}: ${nameOf(row.subject)}`} disabled={busy} onClick={() => void remove(row)}>
                          <XIcon className="size-3.5" />
                        </Button>
                      </Hint>
                    </>
                  ) : (
                    <span className="text-muted-foreground text-xs">{relationLabel(t, row.level)}</span>
                  )}
                </li>
              ))
            )}
          </ul>
          {canManage ? (
            <Select value="" onValueChange={add} disabled={busy}>
              <SelectTrigger aria-label={t('addPeople')} className="h-8 w-full" data-testid="share-add">
                <SelectValue placeholder={t('addPeople')} />
              </SelectTrigger>
              <SelectContent>
                {!held.has('members') ? (
                  <SelectItem value="members">{t('everyMember')}</SelectItem>
                ) : null}
                {people.length > 0 ? (
                  <SelectGroup>
                    <SelectLabel>{t('peopleGroup')}</SelectLabel>
                    {people.map((m) => (
                      <SelectItem key={m.user_id} value={`user:${m.user_id}`}>
                        {m.email ?? m.user_id}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                ) : null}
                {groupOptions.length > 0 ? (
                  <SelectGroup>
                    <SelectLabel>{t('groupsGroup')}</SelectLabel>
                    {groupOptions.map((g) => (
                      <SelectItem key={g.group_id} value={`group:${g.group_id}`}>
                        {g.name}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                ) : null}
                {agentOptions.length > 0 ? (
                  <SelectGroup>
                    <SelectLabel>{t('agentsGroup')}</SelectLabel>
                    {agentOptions.map((a) => (
                      <SelectItem key={a.name} value={`agent:${a.name}`}>
                        {a.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                ) : null}
              </SelectContent>
            </Select>
          ) : (
            <p className="text-muted-foreground text-xs">{t('manageOnlyResource', { name })}</p>
          )}
        </ModalBody>
      </ModalContent>
    </Modal>
  );
}

/** A Share button that opens `ResourceShareDialog`: on a skill, on a trigger. */
export function ResourceShareButton(props: Omit<Parameters<typeof ResourceShareDialog>[0], 'open' | 'onOpenChange'> & { className?: string }) {
  const t = useTranslations('accessRelations');
  const [open, setOpen] = useState(false);
  const { className, ...dialog } = props;
  return (
    <>
      <Button variant="secondary" size="sm" className={className} onClick={() => setOpen(true)} data-testid="resource-share-button">
        <ShareNetworkIcon className="size-3.5 shrink-0" />
        {t('share')}
      </Button>
      <ResourceShareDialog {...dialog} open={open} onOpenChange={setOpen} />
    </>
  );
}
