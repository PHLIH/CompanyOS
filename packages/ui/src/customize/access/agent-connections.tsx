'use client';

/**
 * Agent › Connectors: every account the agent may use, one row each, with
 * what runs without asking (Read access, Full access, or its own picks).
 *
 *   [logo] Gmail            Shared    Read access ▾   ⋯
 *          sales@example.test
 *
 * "Add connection" gives it an account the workspace has, or connects a new
 * one in one dialog. Every change saves at once.
 */

import { getConnectorPolicies, listConnectors, type AdminConnector } from '@kortix/sdk';
import { contract, qk, useProjectAccountId } from '@kortix/sdk/react';
import { CaretRightIcon, DotsThreeIcon, LockSimpleIcon, MagnifyingGlassIcon, PlusIcon, UsersThreeIcon } from '@phosphor-icons/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';

import { KORTIX_CONNECTOR_SLUG } from '@kortix/shared/built-in-connectors';

import { useProjectAgentIdentities } from '../../access/access/agent-principals';
import { AgentMark } from '../../internal/components/agent-mark';
import { agentHref } from '../../internal/lib/capability-tab-routes';
import { useTranslations } from '../../i18n';
import { ConnectorLogo } from '../../internal/connector-logo/connector-logo';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { UiLink as Link, useUiPathname, useUiRouter, useUiSearchParams } from '../../providers/ui-provider';
import { Button } from '../../primitives/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../../primitives/dropdown-menu';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import { Input } from '../../primitives/input';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalHeader, ModalTitle } from '../../primitives/modal';
import { Skeleton } from '../../primitives/skeleton';
import { errorToast, successToast } from '../../primitives/toast';
import { agentLocationHref } from '../agents/agent-tabs';
import { agentGrantHref } from '../connectors/add-for-agent';
import { connectorHref } from '../connectors/connector-routes';
import { AddConnectorDialog } from '../connectors/connectors-page';
import { useAgentAccess } from '../connectors/use-agent-access';
import { SetCredentialModal } from '../sections/connectors-view';
import { AccessLevelMenu, GiveAccessButton } from './access-level-menu';
import { allowedTools, type AccessLevel } from './access-level';
import { ConnectAccountDialog } from './connect-account-dialog';
import { CustomizeToolsDialog, type CustomizeTarget } from './customize-tools-dialog';
import { agentRuleSetName } from '../connectors/detail/connector-tools';
import { useConnectorLogos } from './use-connector-logos';
import { useAgentConnections, useConnectorAgents, type ConnectionRow, type LevelPick } from './use-agent-connections';

type Preset = Exclude<AccessLevel, 'custom'>;

/** Where Customize… was opened: a given row, or an account about to be given. */
type Customizing = CustomizeTarget & { row: ConnectionRow; giving: boolean };

export function AgentConnections({
  projectId,
  agentName,
  agentLabel,
  kortixHref,
  canEdit,
  onSaved,
}: {
  projectId: string;
  agentName: string;
  agentLabel: string;
  /** The agent's Kortix view: its switch and role. */
  kortixHref: string;
  /** Default: `project.agent.write` and `project.connector.write`. */
  canEdit?: boolean;
  /** A change saved: it may have edited the agent's kortix.yaml block. */
  onSaved?: () => void;
}) {
  const t = useTranslations('agentConnections');
  const agentAccess = useAgentAccess(projectId);
  const editable = canEdit ?? agentAccess.canEdit;
  const queryClient = useQueryClient();
  const data = useAgentConnections(projectId, agentName, onSaved);
  const logoOf = useConnectorLogos(projectId);
  const [adding, setAdding] = useState(false);
  const [customizing, setCustomizing] = useState<Customizing | null>(null);
  const connect = useConnectFlow(projectId, agentName, agentLabel, data);

  const fail = (e: unknown) => errorToast((e as Error)?.message || t('saveFailed'));
  const pick = (row: ConnectionRow, level: LevelPick, giving: boolean) =>
    (giving ? data.give : data.setLevel).mutateAsync({ row, pick: level }).then(
      () => successToast(giving ? t('given', { account: row.label, agent: agentLabel }) : t('levelSaved', { account: row.label })),
      fail,
    );
  const openCustomize = (row: ConnectionRow, giving: boolean) =>
    setCustomizing({ row, giving, slug: row.slug, connectorName: row.connectorName, account: row.label, policySet: giving ? null : row.policySet });

  return (
    <section className="space-y-4" data-testid="agent-connections">
      <header className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-sm font-medium">{t('title')}</h2>
          <p className="text-muted-foreground text-sm text-pretty">{t('description', { agent: agentLabel })}</p>
        </div>
        {editable ? (
          <Button variant="secondary" size="sm" onClick={() => setAdding(true)} data-testid="add-connection">
            <PlusIcon className="size-4 shrink-0" />
            {t('addConnection')}
          </Button>
        ) : null}
      </header>

      {data.isLoading ? (
        <div className="space-y-2">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-14 rounded-lg" />
          ))}
        </div>
      ) : data.error ? (
        <ErrorState title={t('loadFailed')} />
      ) : (
        <ul className="divide-y rounded-lg border">
          {data.given.map((row) => (
            <GivenRow
              key={row.key}
              projectId={projectId}
              row={row}
              leading={<ConnectorLogo source={logoOf(row.slug)} size="md" />}
              title={row.connectorName}
              secondary={secondaryOf(row, t('runsAs', { agent: agentLabel }))}
              kortixHref={kortixHref}
              canEdit={editable}
              onPick={(level) => void pick(row, level, false)}
              onCustomize={() => openCustomize(row, false)}
              onDefault={() => data.makeDefault.mutateAsync(row).catch(fail)}
              onRemove={() => data.remove.mutateAsync(row).then(() => successToast(t('removed', { account: row.label })), fail)}
            />
          ))}
          {data.given.every((row) => row.builtIn) ? (
            <li className="p-6">
              <EmptyState title={t('emptyTitle', { agent: agentLabel })} description={t('emptyDescription')} />
            </li>
          ) : null}
        </ul>
      )}

      {adding ? (
        <AddConnectionDialog
          projectId={projectId}
          agentLabel={agentLabel}
          available={data.available}
          logoOf={logoOf}
          onGive={(row, level) => void pick(row, level, true)}
          onCustomize={(row) => openCustomize(row, true)}
          onConnect={(connector) => {
            setAdding(false);
            connect.open(connector);
          }}
          onBrowse={() => {
            setAdding(false);
            connect.browse();
          }}
          onOpenChange={setAdding}
        />
      ) : null}

      <CustomizeToolsDialog
        projectId={projectId}
        agentLabel={agentLabel}
        target={customizing}
        loadSet={data.loadSet}
        onApply={(allowed) =>
          (customizing!.giving ? data.give : data.setLevel)
            .mutateAsync({ row: customizing!.row, pick: { custom: allowed } })
            .then(() => {
              void queryClient.invalidateQueries({ queryKey: ['connector-policies', projectId] });
              successToast(t('levelSaved', { account: customizing!.row.label }));
            }, fail)
        }
        onOpenChange={(open) => (open ? undefined : setCustomizing(null))}
      />
      {connect.dialogs}
    </section>
  );
}

/** The account under the title: its name and who it signs in as; a built-in connector runs as the agent. */
function secondaryOf(row: ConnectionRow, runsAs: string): string {
  return row.builtIn ? runsAs : [row.label, row.identity].filter(Boolean).join(' · ');
}

function ReachLabel({ row }: { row: ConnectionRow }) {
  const t = useTranslations('agentConnections');
  if (row.builtIn) return <span className="text-muted-foreground text-xs">{t('builtIn')}</span>;
  const Icon = row.reach === 'private' ? LockSimpleIcon : UsersThreeIcon;
  return (
    <span className="text-muted-foreground flex items-center gap-1.5 text-xs">
      <Icon className="size-3.5 shrink-0" />
      {t(row.reach === 'private' ? 'reachPrivate' : 'reachShared')}
    </span>
  );
}

function GivenRow({
  projectId,
  row,
  leading,
  title,
  secondary,
  kortixHref,
  canEdit,
  onPick,
  onCustomize,
  onDefault,
  onRemove,
}: {
  projectId: string;
  row: ConnectionRow;
  leading: React.ReactNode;
  /** The connector on an agent's page, the agent on a connector's. */
  title: string;
  secondary: string;
  /** The row's agent's Kortix view: its switch, role and rules. */
  kortixHref: string;
  canEdit: boolean;
  onPick: (level: Preset) => void;
  onCustomize: () => void;
  onDefault: () => void;
  onRemove: () => void;
}) {
  const t = useTranslations('agentConnections');
  const tAccess = useTranslations('agentAccess');
  const isKortix = row.slug === KORTIX_CONNECTOR_SLUG;
  const toolbox = row.builtIn && !isKortix;
  const approved = useApprovedCount(projectId, row);
  return (
    <li className="flex items-center gap-3 px-4 py-3" data-testid={`connection-${row.key}`}>
      <span className="shrink-0">{leading}</span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="truncate text-sm font-medium">{title}</span>
          {row.siblings > 0 && row.isDefault ? <span className="text-muted-foreground shrink-0 text-xs">{t('default')}</span> : null}
        </span>
        <span className="text-muted-foreground block truncate text-xs">{secondary}</span>
      </span>
      <span className="hidden w-24 shrink-0 sm:block">
        <ReachLabel row={row} />
      </span>
      <span className="flex w-40 shrink-0 justify-end">
        {toolbox ? (
          <span className="text-muted-foreground text-xs">{t('alwaysOn')}</span>
        ) : isKortix ? (
          // Kortix has one editor, its own page: the role, and Allow, Ask or Block by topic.
          <Button variant="ghost" size="sm" asChild className="text-muted-foreground hover:text-foreground">
            <Link href={kortixHref}>
              {row.policySet === agentRuleSetName(row.agent) ? tAccess('ownRules') : t('workspaceRules')}
              <CaretRightIcon className="size-3.5 shrink-0" />
            </Link>
          </Button>
        ) : (
          <AccessLevelMenu
            value={row.level}
            ruleSet={row.policySet}
            label={row.label}
            approved={approved}
            disabled={!canEdit}
            onPick={onPick}
            onCustomize={onCustomize}
          />
        )}
      </span>
      <span className="w-8 shrink-0">
        {toolbox ? null : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon-sm" aria-label={t('moreFor', { account: row.label })}>
                <DotsThreeIcon className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-48">
              {canEdit && !isKortix ? <DropdownMenuItem onSelect={onCustomize}>{t('customize')}</DropdownMenuItem> : null}
              {canEdit && row.siblings > 0 && !row.isDefault ? <DropdownMenuItem onSelect={onDefault}>{t('makeDefault')}</DropdownMenuItem> : null}
              {isKortix ? (
                <DropdownMenuItem asChild>
                  <Link href={kortixHref}>{t('kortixSettings')}</Link>
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem asChild>
                  <Link href={connectorHref(projectId, row.slug)}>{t('openConnector', { connector: row.connectorName })}</Link>
                </DropdownMenuItem>
              )}
              {canEdit && !row.builtIn ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onSelect={onRemove}>
                    {t('removeAccess')}
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </span>
    </li>
  );
}

/** "N tools approved" for an account under its own picks. */
function useApprovedCount(projectId: string, row: ConnectionRow): number | null {
  const query = useQuery({
    queryKey: ['connector-policies', projectId, row.slug, row.policySet ?? 'base', 'approved'],
    queryFn: () => getConnectorPolicies(projectId, row.slug, { policySet: row.policySet ?? undefined }),
    enabled: row.level === 'custom',
    staleTime: 30_000,
  });
  if (!query.data) return null;
  const allowed = allowedTools(query.data.policies);
  return allowed === 'all' ? null : allowed.size;
}

function AddConnectionDialog({
  projectId,
  agentLabel,
  available,
  logoOf,
  onGive,
  onCustomize,
  onConnect,
  onBrowse,
  onOpenChange,
}: {
  projectId: string;
  agentLabel: string;
  available: ConnectionRow[];
  logoOf: ReturnType<typeof useConnectorLogos>;
  onGive: (row: ConnectionRow, level: Preset) => void;
  onCustomize: (row: ConnectionRow) => void;
  onConnect: (connector: AdminConnector) => void;
  onBrowse: () => void;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('agentConnections');
  const [query, setQuery] = useState('');
  const connectors = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract('config'),
  });
  const q = query.trim().toLowerCase();
  const matches = (...texts: Array<string | null | undefined>) => !q || texts.some((text) => text?.toLowerCase().includes(q));
  const accounts = available.filter((row) => matches(row.connectorName, row.label, row.identity));
  const apps = (connectors.data?.connectors ?? []).filter(
    (c) => c.slug !== KORTIX_CONNECTOR_SLUG && c.provider !== 'channel' && c.slug !== 'kortix_toolbox' && matches(c.name, c.slug),
  );

  return (
    <Modal open onOpenChange={onOpenChange}>
      <ModalContent className="lg:max-w-3xl">
        <ModalHeader>
          <ModalTitle>{t('addTitle', { agent: agentLabel })}</ModalTitle>
          <ModalDescription>{t('addDescription')}</ModalDescription>
        </ModalHeader>
        <ModalBody className="max-h-[70vh] space-y-6 overflow-y-auto">
          <div className="relative">
            <MagnifyingGlassIcon className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" />
            <Input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('searchPlaceholder')} className="pl-9" aria-label={t('searchPlaceholder')} />
          </div>

          {accounts.length > 0 ? (
            <ul className="divide-y rounded-lg border" data-testid="available-accounts">
              {accounts.map((row) => (
                <li key={row.key} className="flex items-center gap-3 px-4 py-3">
                  <ConnectorLogo source={logoOf(row.slug)} size="md" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{row.connectorName}</span>
                    <span className="text-muted-foreground block truncate text-xs">{[row.label, row.identity].filter(Boolean).join(' · ')}</span>
                  </span>
                  <span className="hidden w-24 shrink-0 sm:block">
                    <ReachLabel row={row} />
                  </span>
                  <GiveAccessButton label={row.label} onPick={(level) => onGive(row, level)} onCustomize={() => onCustomize(row)} />
                </li>
              ))}
            </ul>
          ) : q ? null : (
            <p className="text-muted-foreground text-sm">{t('noSpareAccounts', { agent: agentLabel })}</p>
          )}

          <div className="space-y-3">
            <div className="flex items-baseline gap-2">
              <h3 className="text-sm font-medium">{t('connectNew')}</h3>
              <span className="text-muted-foreground text-xs">{t('connectNewHint')}</span>
            </div>
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3" data-testid="connect-apps">
              {apps.map((connector) => (
                <button
                  key={connector.slug}
                  type="button"
                  onClick={() => onConnect(connector)}
                  className="hover:bg-muted/50 flex items-center gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors"
                >
                  <ConnectorLogo source={logoOf(connector.slug)} size="sm" />
                  <span className="truncate text-sm">{connector.name ?? connector.slug}</span>
                </button>
              ))}
              <button
                type="button"
                onClick={onBrowse}
                className="hover:bg-muted/50 text-muted-foreground flex items-center gap-3 rounded-lg border border-dashed px-3 py-2.5 text-left text-sm transition-colors"
                data-testid="browse-apps"
              >
                <PlusIcon className="size-4 shrink-0" />
                {t('browseApps')}
              </button>
            </div>
          </div>
        </ModalBody>
      </ModalContent>
    </Modal>
  );
}

/**
 * Connect a new account for the agent. In place (no sign-in page, or a
 * credential typed here), the new account is given at the level picked.
 * After a sign-in on the provider's page, the page returns with
 * `?grant=<slug>&level=<level>` and gives it then.
 */
function useConnectFlow(projectId: string, agentName: string, agentLabel: string, data: ReturnType<typeof useAgentConnections>) {
  const t = useTranslations('agentConnections');
  const queryClient = useQueryClient();
  const accountId = useProjectAccountId(projectId);
  const canManage = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE, { accountId }).allowed === true;
  const identities = useProjectAgentIdentities(projectId);
  const agentId = identities.data?.find((a) => a.agent_name === agentName)?.service_account_id ?? null;
  const connectors = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract('config'),
  });
  const [connecting, setConnecting] = useState<AdminConnector | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const [credential, setCredential] = useState<{ connector: AdminConnector; connectionId: string; owner: 'project' | 'me'; level: Preset } | null>(null);
  // An account being added: give it once the refetched list has it.
  const [waiting, setWaiting] = useState<{ slug: string; level: Preset; before: Set<string> } | null>(null);

  const search = useUiSearchParams();
  const router = useUiRouter();
  const pathname = useUiPathname();
  const grantSlug = search?.get('grant') ?? null;
  const grantLevel = (search?.get('level') === 'full' ? 'full' : 'read') as Preset;
  const handled = useRef<string | null>(null);

  const spareOf = (slug: string) => data.available.filter((row) => row.slug === slug);

  useEffect(() => {
    if (!waiting) return;
    const added = spareOf(waiting.slug).filter((row) => row.connectionId && !waiting.before.has(row.connectionId));
    if (added.length === 0) return;
    setWaiting(null);
    for (const row of added) {
      data.give.mutateAsync({ row, pick: waiting.level }).then(
        () => successToast(t('given', { account: row.label, agent: agentLabel })),
        (e: unknown) => errorToast((e as Error)?.message || t('saveFailed')),
      );
    }
    // Once per added account.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting, data.available]);

  // Back from a sign-in, or from Browse all apps: give the connector's spare account, or connect one.
  useEffect(() => {
    if (!grantSlug || data.isLoading || !connectors.isSuccess || handled.current === grantSlug) return;
    const connector = connectors.data.connectors.find((c) => c.slug === grantSlug);
    if (!connector) return;
    handled.current = grantSlug;
    const spare = spareOf(grantSlug);
    const holds = data.given.some((row) => row.slug === grantSlug);
    if (spare.length === 1 && !holds) {
      data.give.mutateAsync({ row: spare[0]!, pick: grantLevel }).then(
        () => successToast(t('given', { account: spare[0]!.label, agent: agentLabel })),
        (e: unknown) => errorToast((e as Error)?.message || t('saveFailed')),
      );
    } else if (spare.length === 0 && !holds) {
      setConnecting(connector);
    }
    const params = new URLSearchParams(search?.toString() ?? '');
    params.delete('grant');
    params.delete('level');
    const rest = params.toString();
    router.replace(rest ? `${pathname}?${rest}` : pathname);
    // Once per return.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [grantSlug, data.isLoading, connectors.isSuccess, data.available]);

  const startWaiting = (slug: string, level: Preset) => {
    setWaiting({ slug, level, before: new Set(spareOf(slug).map((row) => row.connectionId ?? '')) });
    void queryClient.invalidateQueries({ queryKey: ['connector-access', projectId] });
  };

  const hrefFor = (slug: string) => agentGrantHref(projectId, agentName, slug);
  const dialogs = (
    <>
      <ConnectAccountDialog
        projectId={projectId}
        connector={connecting}
        agentLabel={agentLabel}
        agentServiceAccountId={agentId}
        canShareWithEveryone={canManage}
        returnUrl={(level) => `${window.location.origin}${hrefFor(connecting?.slug ?? '')}&level=${level}`}
        onAdded={(level) => connecting && startWaiting(connecting.slug, level)}
        onCredential={(target, level) => connecting && setCredential({ connector: connecting, ...target, level })}
        onOpenChange={(open) => (open ? undefined : setConnecting(null))}
      />
      <SetCredentialModal
        projectId={projectId}
        connector={credential?.connector ?? null}
        connectionId={credential?.connectionId ?? null}
        owner={credential?.owner ?? 'me'}
        open={credential !== null}
        onOpenChange={(open) => (open ? undefined : setCredential(null))}
        onSaved={() => {
          if (credential) startWaiting(credential.connector.slug, credential.level);
          setCredential(null);
        }}
      />
      {browsing ? (
        <AddConnectorDialog
          projectId={projectId}
          open
          onOpenChange={setBrowsing}
          forAgent={{
            agent: agentLabel,
            agentName,
            href: hrefFor,
            // An app the workspace has: connect an account for the agent here.
            turnOn: (slug) => {
              setBrowsing(false);
              const connector = connectors.data?.connectors.find((c) => c.slug === slug);
              if (connector) setConnecting(connector);
            },
            isOn: (slug) => data.given.some((row) => row.slug === slug),
          }}
        />
      ) : null}
    </>
  );
  return { open: setConnecting, browse: () => setBrowsing(true), dialogs };
}

/**
 * Connector › Agents: every agent × account of this connector, in the same
 * rows as an agent's Connectors view. "Give an agent access" lists each agent
 * with each account it may still be given.
 */
export function ConnectorAgents({ projectId, slug, canEdit }: { projectId: string; slug: string; canEdit: boolean }) {
  const t = useTranslations('agentConnections');
  const queryClient = useQueryClient();
  const data = useConnectorAgents(projectId, slug);
  const [giving, setGiving] = useState(false);
  const [customizing, setCustomizing] = useState<Customizing | null>(null);
  const connectorName = data.connector?.name ?? slug;
  const builtIn = data.connector?.built_in ?? false;
  const fail = (e: unknown) => errorToast((e as Error)?.message || t('saveFailed'));
  const pick = (row: ConnectionRow, level: LevelPick, give: boolean) =>
    (give ? data.give : data.setLevel).mutateAsync({ row, pick: level }).then(
      () => successToast(give ? t('given', { account: row.label, agent: row.agent }) : t('levelSaved', { account: row.label })),
      fail,
    );
  const openCustomize = (row: ConnectionRow, give: boolean) =>
    setCustomizing({ row, giving: give, slug: row.slug, connectorName: row.connectorName, account: row.label, policySet: give ? null : row.policySet });
  const kortixHrefOf = (agent: string) => agentLocationHref(agentHref(projectId, agent), 'access', 'actions');

  return (
    <section className="space-y-4" data-testid="connector-agents">
      <header className="flex items-start justify-between gap-4">
        <p className="text-muted-foreground min-w-0 text-sm text-pretty">
          {builtIn ? t('connectorAgentsBuiltIn', { connector: connectorName }) : t('connectorAgentsDescription', { connector: connectorName })}
        </p>
        {canEdit && !builtIn ? (
          <Button variant="secondary" size="sm" onClick={() => setGiving(true)} data-testid="give-agent-access">
            <PlusIcon className="size-4 shrink-0" />
            {t('giveAgentAccess')}
          </Button>
        ) : null}
      </header>
      {data.isLoading ? (
        <div className="space-y-2">
          {[0, 1].map((i) => (
            <Skeleton key={i} className="h-14 rounded-lg" />
          ))}
        </div>
      ) : data.error ? (
        <ErrorState title={t('loadFailed')} />
      ) : data.given.length === 0 ? (
        <EmptyState title={t('noAgentsTitle', { connector: connectorName })} description={t('noAgentsDescription')} />
      ) : (
        <ul className="divide-y rounded-lg border">
          {data.given.map((row) => (
            <GivenRow
              key={row.key}
              projectId={projectId}
              row={row}
              leading={<AgentMark slug={row.agent} />}
              title={row.agent}
              secondary={secondaryOf(row, t('runsAs', { agent: row.agent }))}
              kortixHref={kortixHrefOf(row.agent)}
              canEdit={canEdit}
              onPick={(level) => void pick(row, level, false)}
              onCustomize={() => openCustomize(row, false)}
              onDefault={() => data.makeDefault.mutateAsync(row).catch(fail)}
              onRemove={() => data.remove.mutateAsync(row).then(() => successToast(t('removed', { account: row.label })), fail)}
            />
          ))}
        </ul>
      )}

      {giving ? (
        <Modal open onOpenChange={setGiving}>
          <ModalContent className="lg:max-w-2xl">
            <ModalHeader>
              <ModalTitle>{t('giveAgentTitle', { connector: connectorName })}</ModalTitle>
              <ModalDescription>{t('giveAgentDescription')}</ModalDescription>
            </ModalHeader>
            <ModalBody className="max-h-[65vh] overflow-y-auto">
              {data.available.length === 0 ? (
                <p className="text-muted-foreground text-sm">{t('giveAgentNone', { connector: connectorName })}</p>
              ) : (
                <ul className="divide-y rounded-lg border" data-testid="agents-to-give">
                  {data.available.map((row) => (
                    <li key={row.key} className="flex items-center gap-3 px-4 py-3">
                      <AgentMark slug={row.agent} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{row.agent}</span>
                        <span className="text-muted-foreground block truncate text-xs">{secondaryOf(row, '')}</span>
                      </span>
                      <span className="hidden w-24 shrink-0 sm:block">
                        <ReachLabel row={row} />
                      </span>
                      <GiveAccessButton label={`${row.agent} · ${row.label}`} onPick={(level) => void pick(row, level, true)} onCustomize={() => openCustomize(row, true)} />
                    </li>
                  ))}
                </ul>
              )}
            </ModalBody>
          </ModalContent>
        </Modal>
      ) : null}

      <CustomizeToolsDialog
        projectId={projectId}
        agentLabel={customizing?.row.agent ?? ''}
        target={customizing}
        loadSet={data.loadSet}
        onApply={(allowed) =>
          (customizing!.giving ? data.give : data.setLevel)
            .mutateAsync({ row: customizing!.row, pick: { custom: allowed } })
            .then(() => {
              void queryClient.invalidateQueries({ queryKey: ['connector-policies', projectId] });
              successToast(t('levelSaved', { account: customizing!.row.label }));
            }, fail)
        }
        onOpenChange={(open) => (open ? undefined : setCustomizing(null))}
      />
    </section>
  );
}
