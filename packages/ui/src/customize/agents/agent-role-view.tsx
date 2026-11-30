'use client';

/**
 * The agent page's Role view: what this agent may do, in the words a person's
 * access uses. Its role is the most it can reach (Members shows the same
 * role beside each person). Its rules on each connector decide what runs,
 * asks a person first, or is blocked; the Kortix API is one such connector.
 * People-only actions always ask.
 *
 * `kortix_permissions` is no checklist here. It is the Kortix connector's
 * switch on the Connectors view (`"*"` on, `none` off). A list written
 * before this view still works: listed actions run, the others are blocked.
 * This view names it and offers to hand the decision to the role and rules.
 * It replaced the "Kortix permissions" checklist and the authority card
 * (2026-11-30, `.agents/skills/learnings/work/kortix-surface/README.md`
 * "Phase 8").
 */

import { getProjectDetail } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { UiLink as Link } from '../../providers/ui-provider';

import { RoleSelect } from '../../access/access/role-select';
import { useAgentRoles } from '../../access/access/agent-role';
import { useTranslations as useI18nTranslations } from '../../i18n';
import { Badge } from '../../primitives/badge';
import { Button } from '../../primitives/button';
import { Skeleton } from '../../primitives/skeleton';
import { errorToast, successToast } from '../../primitives/toast';
import { EditorSection, SettingBlock, SettingRow } from '../sections/view/agent-editor-primitives';
import type { AgentGrantSetV2 } from '@kortix/sdk';

export function AgentRoleView({
  projectId,
  agentName,
  kortixPermissions,
  onUseRules,
  canManageRole,
  connectorsHref,
}: {
  projectId: string;
  agentName: string;
  /** The agent's `kortix_permissions`: the editor's draft, or the committed block when read-only. */
  kortixPermissions: AgentGrantSetV2 | undefined;
  /** Writes `kortix_permissions: "*"` to the draft. Absent when read-only. */
  onUseRules?: () => void;
  canManageRole: boolean;
  /** This agent's Connectors view. */
  connectorsHref: string;
}) {
  const t = useI18nTranslations('agentRole');
  const detail = useQuery({
    queryKey: qk.project.detail(projectId),
    queryFn: () => getProjectDetail(projectId),
    ...contract('config'),
  });
  const accountId = detail.data?.project?.account_id;
  const { roles, isLoading, hidden, setRole } = useAgentRoles(accountId, projectId);
  const mine = roles.find((r) => r.agentName === agentName);
  const legacyList = Array.isArray(kortixPermissions) && kortixPermissions.length > 0 ? kortixPermissions : null;
  const kortixOff = kortixPermissions === undefined || kortixPermissions === 'none' || (Array.isArray(kortixPermissions) && kortixPermissions.length === 0);

  return (
    <div className="space-y-8" data-testid="agent-role">
      <EditorSection title={t('sectionTitle')} description={t('description')}>
        <SettingRow label={t('role')} help={t('roleHelp')}>
          <div className="sm:w-64" data-testid="agent-role-select">
            {isLoading || !accountId ? (
              <Skeleton className="h-9 w-full rounded-lg" />
            ) : hidden ? (
              <span className="text-muted-foreground text-sm">{t('roleHidden')}</span>
            ) : !mine ? (
              <span className="text-muted-foreground text-sm">{t('noIdentity')}</span>
            ) : (
              <RoleSelect
                scope="project"
                accountId={accountId}
                ariaLabel={t('role')}
                value={mine.value}
                allowNone
                noneLabel={t('defaultRole')}
                disabled={!canManageRole || setRole.isPending}
                onChange={(next) =>
                  setRole.mutate(
                    { agentName, next },
                    {
                      onSuccess: () => successToast(t('roleSaved', { agent: agentName })),
                      onError: (e) => errorToast((e as Error).message || t('roleFailed')),
                    },
                  )
                }
              />
            )}
          </div>
        </SettingRow>

        <SettingRow label={t('rules')} help={t('rulesHelp')}>
          <Button asChild variant="secondary" size="sm">
            <Link href={connectorsHref}>{t('openConnectors')}</Link>
          </Button>
        </SettingRow>

        <SettingRow label={t('alwaysAsks')} help={t('alwaysAsksHelp')}>
          <span className="text-muted-foreground text-sm sm:text-right">{t('alwaysAsksValue')}</span>
        </SettingRow>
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
            {onUseRules ? (
              <div>
                <Button variant="secondary" size="sm" onClick={onUseRules} data-testid="agent-use-rules">
                  {t('useRules')}
                </Button>
              </div>
            ) : null}
          </SettingBlock>
        </EditorSection>
      ) : kortixOff ? (
        <p className="text-muted-foreground text-xs text-pretty" data-testid="agent-kortix-off">
          {t('kortixOff')}
        </p>
      ) : null}
    </div>
  );
}
