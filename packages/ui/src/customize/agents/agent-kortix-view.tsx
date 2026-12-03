'use client';

/**
 * The agent page's Kortix view: everything that decides what this agent may do
 * in Kortix, on one page.
 *
 *   Kortix API   on or off (`kortix_permissions`: `"*"` / none)
 *   Can access   what it may change beyond its tools: itself, other agents,
 *                pushing the main branch (the access model's relations,
 *                apps/api/src/access/); anything else it asks a person for
 *   Rules        per topic and per action: Allow, Ask or Block, the agent's
 *                own rule set on the `kortix` connector
 *
 * Agents get no role. A role bound before shows as "Role (old)" until removed:
 * it still caps the agent, so it stays visible. People-only actions always
 * ask. The rules save with the agent page's Save bar, together with the switch.
 */

import { getProjectDetail, getRolePermissions, listConnectors, listOperations, listRoles, type AgentGrantSetV2 } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { KORTIX_CONNECTOR_SLUG } from '@kortix/shared/built-in-connectors';

import { useAgentRoles } from '../../access/access/agent-role';
import { ROLE_NONE, builtinRoleLabel, type RoleValue } from '../../access/access/role-select';
import { Button } from '../../primitives/button';
import { AgentCanAccess } from '../access/relations/agent-can-access';
import { useTranslations as useI18nTranslations } from '../../i18n';
import { Badge } from '../../primitives/badge';
import { Skeleton } from '../../primitives/skeleton';
import { Switch } from '../../primitives/switch';
import { errorToast, successToast } from '../../primitives/toast';
import { agentDisplayName } from '../../internal/components/agent-mark';
import { useAgentConnectorAccess } from '../access/use-connector-access';
import { toArray } from '../shared/utils';
import { ConnectorTools, type RulesDraftHost } from '../connectors/detail/connector-tools';
import { EditorSection, SettingBlock, SettingRow } from '../sections/view/agent-editor-primitives';

/** Actions every agent with Kortix on holds, whatever its role (`agent-principal.ts`). */
const ALWAYS_REACHED = new Set(['none', 'project.read']);

/** The agent's operations its role does not reach. Null: no role bound, the default reaches them all. */
export function operationsOutsideRole(
  operations: ReadonlyArray<{ id: string; action: string; exposure: string }>,
  roleActions: ReadonlySet<string> | null,
): Set<string> | null {
  if (!roleActions) return null;
  return new Set(
    operations
      .filter((op) => op.exposure === 'agent' && !ALWAYS_REACHED.has(op.action) && !roleActions.has(op.action))
      .map((op) => op.id),
  );
}

export function AgentKortixView({
  projectId,
  agentName,
  agentLabel,
  kortixPermissions,
  onKortixChange,
  canManageRole,
  canEditRules,
  onDraft,
}: {
  projectId: string;
  agentName: string;
  agentLabel: string;
  /** The agent's `kortix_permissions`: the editor's draft, or the committed block when read-only. */
  kortixPermissions: AgentGrantSetV2 | undefined;
  /** Turns Kortix on (`"*"`) or off. Absent when read-only. */
  onKortixChange?: (on: boolean) => void;
  canManageRole: boolean;
  canEditRules: boolean;
  /** The page's Save bar saves the rules. */
  onDraft?: (host: RulesDraftHost | null) => void;
}) {
  const t = useI18nTranslations('agentRole');
  const tAccess = useI18nTranslations('accessRelations');
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const detail = useQuery({ queryKey: qk.project.detail(projectId), queryFn: () => getProjectDetail(projectId), ...contract('config') });
  const accountId = detail.data?.project?.account_id;
  const { roles, isLoading, hidden, setRole } = useAgentRoles(accountId, projectId);
  const mine = roles.find((r) => r.agentName === agentName);
  const legacyList = Array.isArray(kortixPermissions) && kortixPermissions.length > 0 ? kortixPermissions : null;
  const kortixOn = !(kortixPermissions === undefined || kortixPermissions === 'none' || (Array.isArray(kortixPermissions) && kortixPermissions.length === 0));

  // The role's actions, read from the role itself: the ceiling the API checks.
  const roleList = useQuery({
    queryKey: ['iam-roles', accountId],
    queryFn: () => listRoles(accountId!),
    enabled: Boolean(accountId) && mine !== undefined && mine.value.kind !== 'none',
    staleTime: 60_000,
  });
  const roleId = roleIdOf(mine?.value, roleList.data);
  const rolePermissions = useQuery({
    queryKey: ['iam-role-permissions', accountId, roleId],
    queryFn: () => getRolePermissions(accountId!, roleId!),
    enabled: Boolean(accountId && roleId),
    staleTime: 60_000,
  });
  const roleLabel = roleLabelOf(mine?.value, roleList.data, tI18nComplete) ?? t('defaultRole');
  const outsideRole = useMemo(
    () =>
      mine?.value.kind === 'none' || !rolePermissions.data
        ? null
        : operationsOutsideRole(listOperations(), new Set(rolePermissions.data.actions)),
    [mine?.value.kind, rolePermissions.data],
  );

  const connectors = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract('config'),
  });
  const kortix = connectors.data?.connectors.find((c) => c.slug === KORTIX_CONNECTOR_SLUG);
  const access = useAgentConnectorAccess(projectId, agentName);
  const kortixCell = access.data?.connectors.find((c) => c.slug === KORTIX_CONNECTOR_SLUG);
  const roleReady = mine?.value.kind === 'none' || rolePermissions.isSuccess || rolePermissions.isError;
  // The agents kortix.yaml declares, for "Configure other agents".
  const otherAgents = useMemo(
    () =>
      toArray(detail.data?.config?.agents)
        .filter((agent) => agent.name !== agentName)
        .map((agent) => ({ name: agent.name, label: agentDisplayName(agent.name, agent.title) })),
    [detail.data?.config?.agents, agentName],
  );

  return (
    <div className="space-y-8" data-testid="agent-kortix">
      <EditorSection title={t('sectionTitle')} description={t('description', { agent: agentLabel })}>
        <SettingRow label={t('kortixApi')} help={t('kortixApiHelp', { agent: agentLabel })}>
          <Switch
            aria-label={t('kortixApi')}
            checked={kortixOn}
            disabled={!onKortixChange}
            onCheckedChange={(on) => onKortixChange?.(on)}
          />
        </SettingRow>
        {/* Agents no longer get a role: Can access below says what they may change. A role bound before stays visible until removed. */}
        {mine && mine.value.kind !== 'none' && accountId && !hidden ? (
          <SettingRow label={tAccess('legacyRole', { role: roleLabel })} help={tAccess('legacyRoleHelp', { agent: agentLabel })}>
            <Button
              variant="outline"
              size="sm"
              data-testid="agent-role-remove"
              disabled={!canManageRole || setRole.isPending}
              onClick={() =>
                setRole.mutate(
                  { agentName, next: ROLE_NONE },
                  {
                    onSuccess: () => successToast(t('roleSaved', { agent: agentLabel })),
                    onError: (e) => errorToast((e as Error).message || t('roleFailed')),
                  },
                )
              }
            >
              {tAccess('removeRole')}
            </Button>
          </SettingRow>
        ) : null}
      </EditorSection>

      {legacyList ? (
        <EditorSection title={t('legacyTitle')} description={t('legacyDescription', { count: legacyList.length })}>
          <SettingBlock label={t('legacyListLabel')} help={t('legacyListHelp')}>
            <ul className="flex flex-wrap gap-1" data-testid="agent-legacy-permissions">
              {legacyList.map((action) => (
                <li key={action}>
                  <Badge variant="outline" size="xs" className="font-mono">
                    {action}
                  </Badge>
                </li>
              ))}
            </ul>
          </SettingBlock>
        </EditorSection>
      ) : null}

      {kortixOn ? (
        <EditorSection title={tAccess('canAccessTitle')} description={tAccess('sectionDescription', { agent: agentLabel })}>
          <AgentCanAccess projectId={projectId} agentName={agentName} agentLabel={agentLabel} otherAgents={otherAgents} canManage={canManageRole} showHeader={false} />
        </EditorSection>
      ) : null}

      <EditorSection title={t('rulesTitle')} description={t('rulesDescription', { agent: agentLabel })}>
        {!kortixOn ? (
          <p className="text-muted-foreground text-sm text-pretty" data-testid="agent-kortix-off">
            {t('kortixOff', { agent: agentLabel })}
          </p>
        ) : !kortix || !kortixCell || !roleReady ? (
          <div className="space-y-2">
            {[0, 1, 2].map((row) => (
              <Skeleton key={row} className="h-12 rounded-md" />
            ))}
          </div>
        ) : (
          <ConnectorTools
            projectId={projectId}
            connector={kortix}
            displayName={kortix.name ?? 'Kortix'}
            canWrite={canEditRules}
            onChanged={() => void connectors.refetch()}
            agent={{
              name: agentName,
              label: agentLabel,
              ruleSet: kortixCell.policy_set,
              ruleSets: kortixCell.policy_sets,
              outsideRole,
              roleLabel,
            }}
            onDraft={onDraft}
          />
        )}
      </EditorSection>
    </div>
  );
}

function roleIdOf(value: RoleValue | undefined, roles: ReadonlyArray<{ role_id: string; key: string; is_system: boolean }> | undefined): string | null {
  if (!value || value.kind === 'none') return null;
  if (value.kind === 'custom') return value.roleId;
  return roles?.find((r) => r.is_system && r.key === value.role)?.role_id ?? null;
}

function roleLabelOf(
  value: RoleValue | undefined,
  roles: ReadonlyArray<{ role_id: string; name: string }> | undefined,
  tI18nComplete: Parameters<typeof builtinRoleLabel>[2],
): string | null {
  if (!value || value.kind === 'none') return null;
  if (value.kind === 'builtin') return builtinRoleLabel('project', value.role, tI18nComplete);
  return roles?.find((r) => r.role_id === value.roleId)?.name ?? null;
}
