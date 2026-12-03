'use client';

import { RobotIcon, XIcon } from '@phosphor-icons/react';
import type { WorkspaceRelation, WorkspaceRelationSubject } from '@kortix/sdk';

import { useTranslations } from '../../../i18n';
import { Button } from '../../../primitives/button';
import { EntityAvatar } from '../../../primitives/entity-avatar';
import Hint from '../../../primitives/hint';
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '../../../primitives/select';
import { errorToast, successToast } from '../../../primitives/toast';
import { UserAvatar } from '../../../primitives/user-avatar';
import { relationLabel } from './agent-can-access';
import { useRelationMutations, useRelations } from './use-relations';

/**
 * Who may change an agent's configuration besides workspace admins: the
 * `owner` and `editor` relations on the agent, held by people or by other
 * agents. Shown in the agent's Share dialog, under who may use it.
 */
export function AgentEditors({
  projectId,
  agentName,
  agentLabel,
  members,
  agents,
}: {
  projectId: string;
  agentName: string;
  agentLabel: string;
  members: readonly { id: string; label: string; email: string | null }[];
  /** The workspace's other agents. */
  agents: readonly { name: string; label: string }[];
}) {
  const t = useTranslations('accessRelations');
  const resource = { type: 'agent' as const, id: agentName };
  const relations = useRelations(projectId, { resource });
  const { grant, revoke, busy } = useRelationMutations(projectId);
  const rows = (relations.data ?? []).filter((r) => r.relation === 'owner' || r.relation === 'editor');
  const holds = (s: WorkspaceRelationSubject) =>
    rows.some((r) => r.subject.type === s.type && (s.type === 'members' || (r.subject.type !== 'members' && r.subject.id === s.id)));

  const nameOf = (s: WorkspaceRelationSubject) =>
    s.type === 'members'
      ? t('everyMember')
      : s.type === 'agent'
        ? (agents.find((a) => a.name === s.id)?.label ?? s.id)
        : (members.find((m) => m.id === s.id)?.label ?? s.id);
  const kindOf = (s: WorkspaceRelationSubject) =>
    s.type === 'agent' ? t('agentMeta') : s.type === 'group' ? t('groupMeta') : s.type === 'members' ? t('membersMeta') : t('personMeta');

  const add = (value: string) => {
    const [type, ...rest] = value.split(':');
    const subject: WorkspaceRelationSubject = { type: type as 'user' | 'agent', id: rest.join(':') };
    grant.mutate(
      { resource, relation: 'editor', subject },
      { onSuccess: () => successToast(t('granted')), onError: (e: Error) => errorToast(e.message || t('failed')) },
    );
  };
  const remove = (r: WorkspaceRelation) =>
    revoke.mutate(
      { resource, relation: r.relation, subject: r.subject },
      { onSuccess: () => successToast(t('removed')), onError: (e: Error) => errorToast(e.message || t('failed')) },
    );

  const people = members.filter((m) => !holds({ type: 'user', id: m.id }));
  const otherAgents = agents.filter((a) => a.name !== agentName && !holds({ type: 'agent', id: a.name }));

  return (
    <section className="space-y-2" data-testid="agent-editors">
      <div className="space-y-0.5">
        <p className="text-foreground text-sm font-medium">{t('editorsTitle', { agent: agentLabel })}</p>
        <p className="text-muted-foreground text-xs text-pretty">{t('editorsDescription')}</p>
      </div>
      {rows.length > 0 ? (
        <ul className="divide-border divide-y">
          {rows.map((r) => (
            <li key={`${r.subject.type}:${r.subject.type === 'members' ? '' : r.subject.id}:${r.relation}`} className="flex items-center gap-3 py-2">
              {r.subject.type === 'agent' ? (
                <EntityAvatar icon={RobotIcon} size="sm" />
              ) : (
                <UserAvatar email={r.subject.type === 'user' ? (members.find((m) => m.id === (r.subject as { id: string }).id)?.email ?? nameOf(r.subject)) : nameOf(r.subject)} size="sm" />
              )}
              <span className="min-w-0 flex-1">
                <span className="text-foreground block truncate text-sm">{nameOf(r.subject)}</span>
                <span className="text-muted-foreground block truncate text-xs">
                  {kindOf(r.subject)} · {relationLabel(t, r.relation)}
                </span>
              </span>
              <Hint label={t('remove')}>
                <Button variant="ghost" size="icon-sm" aria-label={`${t('remove')}: ${nameOf(r.subject)}`} disabled={busy} onClick={() => remove(r)}>
                  <XIcon className="size-3.5" />
                </Button>
              </Hint>
            </li>
          ))}
        </ul>
      ) : null}
      {people.length + otherAgents.length > 0 ? (
        <Select value="" onValueChange={add} disabled={busy}>
          <SelectTrigger aria-label={t('addEditor')} className="h-8 w-full" data-testid="agent-editors-add">
            <SelectValue placeholder={t('addEditor')} />
          </SelectTrigger>
          <SelectContent>
            {people.length > 0 ? (
              <SelectGroup>
                <SelectLabel>{t('peopleGroup')}</SelectLabel>
                {people.map((m) => (
                  <SelectItem key={m.id} value={`user:${m.id}`}>
                    {m.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            ) : null}
            {otherAgents.length > 0 ? (
              <SelectGroup>
                <SelectLabel>{t('agentsGroup')}</SelectLabel>
                {otherAgents.map((a) => (
                  <SelectItem key={a.name} value={`agent:${a.name}`}>
                    {a.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            ) : null}
          </SelectContent>
        </Select>
      ) : null}
    </section>
  );
}
