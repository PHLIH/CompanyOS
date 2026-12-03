'use client';

import { XIcon } from '@phosphor-icons/react';
import type { WorkspaceRelation, WorkspaceRelationInput } from '@kortix/sdk';

import { useTranslations } from '../../../i18n';
import { Button } from '../../../primitives/button';
import Hint from '../../../primitives/hint';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../../primitives/select';
import { Skeleton } from '../../../primitives/skeleton';
import { errorToast, successToast } from '../../../primitives/toast';
import { useRelationMutations, useRelations } from './use-relations';

/**
 * What an agent may change in Kortix beyond using its tools: the access
 * model's relations whose subject is this agent (apps/api/src/access/).
 *
 *   Itself                     Edit     always (every agent edits itself)
 *   Sales                      Edit     [×]
 *   Every agent                Edit     [×]
 *   Push to the main branch             [×]
 *   [Add access ▾]
 *
 * A change saves at once. Anything not listed, the agent asks a person for.
 * Only a person who manages access (a workspace admin) changes the list.
 */
export function AgentCanAccess({
  projectId,
  agentName,
  agentLabel,
  otherAgents,
  canManage,
  showHeader = true,
}: {
  projectId: string;
  agentName: string;
  agentLabel: string;
  /** The workspace's other agents (kortix.yaml), for "Add access". */
  otherAgents: readonly { name: string; label: string }[];
  canManage: boolean;
  /** Off when the page around it already titles the section. */
  showHeader?: boolean;
}) {
  const t = useTranslations('accessRelations');
  const subject = { type: 'agent' as const, id: agentName };
  const relations = useRelations(projectId, { subject });
  const { grant, revoke, busy } = useRelationMutations(projectId);
  const rows = relations.data ?? [];

  const labelOf = (r: WorkspaceRelation) =>
    r.resource.type === 'workspace'
      ? t('pushMain')
      : r.resource.id === '*'
        ? t('everyAgent')
        : (otherAgents.find((a) => a.name === r.resource.id)?.label ?? r.resource.id);
  const metaOf = (r: WorkspaceRelation) => (r.resource.type === 'workspace' ? t('pushMainMeta') : relationLabel(t, r.relation));

  const run = (action: 'grant' | 'revoke', input: WorkspaceRelationInput) =>
    (action === 'grant' ? grant : revoke).mutate(input, {
      onSuccess: () => successToast(action === 'grant' ? t('granted') : t('removed')),
      onError: (error: Error) => errorToast(error.message || t('failed')),
    });

  const held = new Set(rows.map((r) => `${r.resource.type}:${r.resource.id}:${r.relation}`));
  const options = [
    ...otherAgents
      .filter((a) => !held.has(`agent:${a.name}:editor`))
      .map((a) => ({ value: `agent:${a.name}`, label: t('addAgentOption', { agent: a.label }) })),
    ...(held.has('agent:*:editor') ? [] : [{ value: 'agent:*', label: t('addEveryAgent') }]),
    ...(held.has(`workspace:${projectId}:git_admin`) ? [] : [{ value: 'workspace', label: t('addPushMain') }]),
  ];
  const add = (value: string) => {
    if (value === 'workspace') run('grant', { resource: { type: 'workspace', id: projectId }, relation: 'git_admin', subject });
    else run('grant', { resource: { type: 'agent', id: value.slice('agent:'.length) }, relation: 'editor', subject });
  };

  return (
    <section className="space-y-2" data-testid="agent-can-access">
      {showHeader ? (
        <div className="space-y-0.5">
          <p className="text-foreground text-sm font-medium">{t('canAccessTitle')}</p>
          <p className="text-muted-foreground text-xs text-pretty">{t('canAccessDescription', { agent: agentLabel })}</p>
        </div>
      ) : null}
      <ul className="border-border divide-border divide-y rounded-md border px-4">
        <Row title={t('itself')} meta={t('itselfMeta')} trailing={<span className="text-muted-foreground text-xs">{t('always')}</span>} />
        {relations.isPending ? (
          <li className="py-2.5">
            <Skeleton className="h-5 w-48 rounded-sm" />
          </li>
        ) : (
          rows.map((r) => (
            <Row
              key={`${r.resource.type}:${r.resource.id}:${r.relation}`}
              testId={`can-access-${r.resource.type}-${r.resource.id === '*' ? 'all' : r.resource.type === 'workspace' ? 'push' : r.resource.id}`}
              title={labelOf(r)}
              meta={metaOf(r)}
              trailing={
                canManage ? (
                  <Hint label={t('remove')}>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`${t('remove')}: ${labelOf(r)}`}
                      disabled={busy}
                      onClick={() => run('revoke', { resource: r.resource, relation: r.relation, subject })}
                    >
                      <XIcon className="size-3.5" />
                    </Button>
                  </Hint>
                ) : null
              }
            />
          ))
        )}
        {canManage && options.length > 0 ? (
          <li className="flex items-center justify-end py-2.5">
            <Select value="" onValueChange={add} disabled={busy}>
              <SelectTrigger aria-label={t('addAccess')} className="h-8 w-60" data-testid="can-access-add">
                <SelectValue placeholder={t('addAccess')} />
              </SelectTrigger>
              <SelectContent align="end">
                {options.map((o) => (
                  <SelectItem key={o.value} value={o.value}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </li>
        ) : null}
      </ul>
      {!canManage ? <p className="text-muted-foreground text-xs">{t('manageOnly')}</p> : null}
    </section>
  );
}

function Row({ title, meta, trailing, testId }: { title: string; meta: string; trailing: React.ReactNode; testId?: string }) {
  return (
    <li className="flex items-center gap-4 py-2.5" data-testid={testId}>
      <div className="min-w-0 flex-1">
        <p className="text-foreground truncate text-sm font-medium">{title}</p>
        <p className="text-muted-foreground truncate text-xs">{meta}</p>
      </div>
      {trailing}
    </li>
  );
}

export function relationLabel(t: (key: string) => string, relation: string): string {
  return relation === 'owner' ? t('relationOwner') : relation === 'editor' ? t('relationEdit') : relation === 'user' ? t('relationUse') : relation;
}
