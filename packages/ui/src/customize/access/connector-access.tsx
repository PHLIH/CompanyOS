'use client';

/**
 * Who works through which connector, as which account, under which rules.
 * One list in two places, read from the same cells:
 *
 *   Agent › Connectors        one block per connector the agent holds
 *   Connector › Agents        one block per agent that holds the connector
 *
 * Each block names the connector (or agent), then one line per account:
 * "Runs as Sales team · Rules: Read only". Clicking a block opens the panel
 * that edits exactly that: the accounts, a rule set per account, the default.
 * Saving writes `agent_connector_access` at once (`setAgentConnectorAccess`).
 */

import type { AccessConnector, AgentConnectorAccessCell } from '@kortix/sdk';
import { listConnectors } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { PlusIcon, XIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState, type ReactNode } from 'react';

import { isBuiltInConnector, KORTIX_CONNECTOR_SLUG } from '@kortix/shared/built-in-connectors';

import { useTranslations as useI18nTranslations } from '../../i18n';
import { ConnectorLogo } from '../../internal/connector-logo/connector-logo';
import { installedConnectorLogoSource } from '../../internal/connector-logo/connector-logo-source';
import { AgentMark } from '../../internal/components/agent-mark';
import { UiLink as Link } from '../../providers/ui-provider';
import { Badge } from '../../primitives/badge';
import { Button } from '../../primitives/button';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import Loading from '../../primitives/loading';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '../../primitives/modal';
import { RadioGroup, RadioGroupItem } from '../../primitives/radio-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../../primitives/sheet';
import { Skeleton } from '../../primitives/skeleton';
import { errorToast, successToast } from '../../primitives/toast';
import { humanizeToolName as ruleSetLabel } from '../connectors/tools/tool-groups';
import { addableAccounts, draftFromCell, draftToInput, withDefault, type AccessDraftRow } from './connector-access-draft';
import { connectorHref } from '../connectors/connector-routes';
import { ConnectorsPage } from '../connectors/connectors-page';
import { useAgentAccess } from '../connectors/use-agent-access';
import { useAgentConnectorAccess, useConnectorAccess, useSaveConnectorAccess } from './use-connector-access';

const BASE = '__base';

type Target = { agent: string; connector: AccessConnector; cell: AgentConnectorAccessCell };

/** Agent › Connectors: every connector this agent holds, and Give access. */
export function AgentConnectorAccessList({
  projectId,
  agentName,
  canEdit,
  kortixSwitch,
}: {
  projectId: string;
  agentName: string;
  /** Default: `project.agent.write` and `project.connector.write`. */
  canEdit?: boolean;
  /** The Kortix block's switch: `kortix_permissions`, a kortix.yaml setting the agent page saves. */
  kortixSwitch?: ReactNode;
}) {
  const t = useI18nTranslations('agentAccess');
  const access = useAgentAccess(projectId);
  const editable = canEdit ?? access.canEdit;
  const query = useAgentConnectorAccess(projectId, agentName);
  const logos = useConnectorLogos(projectId);
  const [target, setTarget] = useState<Target | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const rows = (query.data?.connectors ?? []).filter((c) => c.granted);
  // Every other connector of the workspace stays in view: where to give one
  // next, or which still needs an account first.
  const others = (query.data?.connectors ?? []).filter((c) => !c.granted && !c.built_in);

  return (
    <section className="space-y-6" data-testid="agent-connector-access">
      <div className="space-y-3">
        <header className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <h2 className="text-foreground text-sm font-medium">{t('agentTitle')}</h2>
            <p className="text-muted-foreground text-xs text-pretty">{t('agentDescription')}</p>
          </div>
          {editable ? (
            <Button variant="secondary" size="sm" className="shrink-0 gap-1.5" onClick={() => setBrowsing(true)}>
              <PlusIcon className="size-4 shrink-0" />
              {t('addApp')}
            </Button>
          ) : null}
        </header>
        <AccessBlocks
          state={query}
          empty={t('agentEmpty')}
          blocks={rows.map((connector) => ({
            key: connector.slug,
            leading: <ConnectorLogo source={logos(connector.slug)} size="sm" />,
            title: connector.name,
            connector,
            cell: connector,
            onOpen: editable ? () => setTarget({ agent: agentName, connector, cell: connector }) : undefined,
            trailing: connector.slug === KORTIX_CONNECTOR_SLUG ? kortixSwitch : undefined,
          }))}
        />
      </div>

      {others.length > 0 ? (
        <div className="space-y-2" data-testid="agent-connector-others">
          <h3 className="text-muted-foreground px-1 text-xs font-medium">
            {t('othersTitle')} · {others.length}
          </h3>
          <ul className="bg-popover divide-border divide-y overflow-hidden rounded-md border">
            {others.map((connector) => {
              const accounts = connector.available_accounts.length;
              return (
                <li key={connector.slug} className="flex items-center gap-3 px-4 py-2.5">
                  <ConnectorLogo source={logos(connector.slug)} size="sm" />
                  <div className="min-w-0 flex-1">
                    <p className="text-foreground truncate text-sm">{connector.name}</p>
                    <p className="text-muted-foreground text-xs">
                      {accounts > 0 ? t('accountCount', { count: accounts }) : t('noAccountYet')}
                    </p>
                  </div>
                  {editable ? (
                    accounts > 0 ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        className="shrink-0"
                        onClick={() => setTarget({ agent: agentName, connector, cell: connector })}
                      >
                        {t('giveAccess')}
                      </Button>
                    ) : (
                      <Button asChild variant="secondary" size="sm" className="shrink-0">
                        <Link href={connectorHref(projectId, connector.slug, { tab: 'accounts', addAccount: true })}>
                          {t('addAccountFirst')}
                        </Link>
                      </Button>
                    )
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      <AccessPanel projectId={projectId} target={target} onClose={() => setTarget(null)} />
      <Sheet open={browsing} onOpenChange={setBrowsing}>
        <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-3xl">
          <SheetHeader>
            <SheetTitle>{t('addAppTitle')}</SheetTitle>
            <SheetDescription>{t('addAppDescription', { agent: agentName })}</SheetDescription>
          </SheetHeader>
          {browsing ? <ConnectorsPage projectId={projectId} catalogOnly /> : null}
        </SheetContent>
      </Sheet>
    </section>
  );
}

/** Connector › Agents: every agent that holds this connector, and Give access. */
export function ConnectorAgentAccessList({ projectId, slug, canEdit }: { projectId: string; slug: string; canEdit: boolean }) {
  const t = useI18nTranslations('agentAccess');
  const query = useConnectorAccess(projectId, slug);
  const [target, setTarget] = useState<Target | null>(null);
  const [giving, setGiving] = useState(false);
  const data = query.data;
  const holders = (data?.agents ?? []).filter((a) => a.granted);
  const others = (data?.agents ?? []).filter((a) => !a.granted);

  return (
    <section className="space-y-3" data-testid="connector-agent-access">
      <header className="flex items-start justify-between gap-4">
        <p className="text-muted-foreground text-xs text-pretty">{data?.built_in ? t('builtInDescription') : t('connectorDescription')}</p>
        {canEdit && data && !data.built_in && others.length > 0 && data.available_accounts.length > 0 ? (
          <Button size="sm" className="shrink-0 gap-1.5" onClick={() => setGiving(true)}>
            <PlusIcon className="size-4 shrink-0" />
            {t('giveAccess')}
          </Button>
        ) : null}
      </header>
      <AccessBlocks
        state={query}
        empty={t('connectorEmpty')}
        blocks={
          data
            ? holders.map((row) => ({
                key: row.agent,
                leading: <AgentMark slug={row.agent} />,
                title: row.agent,
                connector: data,
                cell: row,
                onOpen: canEdit ? () => setTarget({ agent: row.agent, connector: data, cell: row }) : undefined,
              }))
            : []
        }
      />
      <AccessPanel projectId={projectId} target={target} onClose={() => setTarget(null)} />
      {data ? (
        <PickDialog
          open={giving}
          onOpenChange={setGiving}
          title={t('giveConnectorTitle', { connector: data.name })}
          label={t('pickAgent')}
          options={others.map((a) => ({ value: a.agent, label: a.agent }))}
          onPick={(agent) => {
            const row = others.find((a) => a.agent === agent);
            if (row) setTarget({ agent, connector: data, cell: row });
          }}
        />
      ) : null}
    </section>
  );
}

function useConnectorLogos(projectId: string) {
  const connectors = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract('config'),
  });
  const bySlug = useMemo(() => new Map((connectors.data?.connectors ?? []).map((c) => [c.slug, c])), [connectors.data]);
  return (slug: string) => {
    const connector = bySlug.get(slug);
    return connector ? installedConnectorLogoSource(connector) : { slug };
  };
}

interface Block {
  key: string;
  leading: ReactNode;
  title: string;
  connector: AccessConnector;
  cell: AgentConnectorAccessCell;
  onOpen?: () => void;
  /** A control beside the block, outside its button. */
  trailing?: ReactNode;
}

function AccessBlocks({
  state,
  blocks,
  empty,
}: {
  state: { isPending: boolean; isError: boolean; error: unknown; refetch: () => unknown };
  blocks: Block[];
  empty: string;
}) {
  const t = useI18nTranslations('agentAccess');
  if (state.isPending) {
    return (
      <div className="space-y-2">
        {[0, 1, 2].map((row) => (
          <Skeleton key={row} className="h-16 rounded-md" />
        ))}
      </div>
    );
  }
  if (state.isError) {
    return (
      <ErrorState
        size="sm"
        title={t('loadFailed')}
        description={state.error instanceof Error ? state.error.message : undefined}
        action={
          <Button variant="outline" size="sm" onClick={() => void state.refetch()}>
            {t('retry')}
          </Button>
        }
      />
    );
  }
  if (blocks.length === 0) return <EmptyState size="sm" title={empty} />;
  return (
    <ul className="bg-popover divide-border divide-y overflow-hidden rounded-md border">
      {blocks.map((block) => (
        <li key={block.key}>
          <AccessBlock block={block} />
        </li>
      ))}
    </ul>
  );
}

/** One connector (or agent): its name, then one line per account and its rules. */
function AccessBlock({ block }: { block: Block }) {
  const t = useI18nTranslations('agentAccess');
  const { connector, cell } = block;
  const rules = (set: string | null) => (set ? ruleSetLabel(set) : t('baseRules'));
  const lines: Array<{ key: string; runsAs: string; rules: string; isDefault: boolean }> = connector.built_in
    ? [{ key: 'self', runsAs: t('runsAsCaller'), rules: rules(cell.policy_set), isDefault: false }]
    : cell.accounts.map((account) => ({
        key: account.connection_id,
        runsAs: account.label,
        rules: rules(account.policy_set),
        isDefault: account.default && cell.accounts.length > 1,
      }));
  const problem = cell.problem ? t(`problem_${cell.problem}`) : null;
  const body = (
    <div className="flex min-w-0 items-start gap-3 px-4 py-3">
      <div className="mt-0.5 shrink-0">{block.leading}</div>
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-foreground truncate text-sm font-medium">{block.title}</span>
          {connector.built_in ? <span className="text-muted-foreground text-xs">{t('builtIn')}</span> : null}
          {cell.source === 'manifest' ? <span className="text-muted-foreground text-xs">{t('fromManifest')}</span> : null}
          {problem ? (
            <Badge variant="warning" size="xs">
              {problem}
            </Badge>
          ) : null}
        </div>
        {lines.length > 0 ? (
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs" data-testid="access-lines">
            {lines.map((line) => (
              <div key={line.key} className="contents">
                <dt className="text-muted-foreground">
                  {t('runsAs')} <span className="text-foreground">{line.runsAs}</span>
                  {line.isDefault ? <span className="text-muted-foreground"> · {t('default')}</span> : null}
                </dt>
                <dd className="text-muted-foreground truncate">
                  {t('rules')} <span className="text-foreground">{line.rules}</span>
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
      </div>
    </div>
  );
  const main = block.onOpen ? (
    <button
      type="button"
      onClick={block.onOpen}
      className="hover:bg-hover focus-visible:ring-ring block min-w-0 flex-1 text-left outline-none focus-visible:ring-1"
    >
      {body}
    </button>
  ) : (
    <div className="min-w-0 flex-1">{body}</div>
  );
  return block.trailing ? (
    <div className="flex items-center">
      {main}
      <div className="shrink-0 px-4">{block.trailing}</div>
    </div>
  ) : (
    main
  );
}

/** Edit one agent × connector: the accounts, a rule set per account, the default. */
function AccessPanel({ projectId, target, onClose }: { projectId: string; target: Target | null; onClose: () => void }) {
  const t = useI18nTranslations('agentAccess');
  const save = useSaveConnectorAccess(projectId);
  const projectConnectors = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract('config'),
  });
  const [draft, setDraft] = useState<AccessDraftRow[] | null>(null);
  const [lastKey, setLastKey] = useState<string | null>(null);
  const key = target ? `${target.agent}/${target.connector.slug}` : null;
  if (key !== lastKey) {
    setLastKey(key);
    setDraft(target ? draftFromCell(target.connector, target.cell) : null);
  }
  const rows = draft ?? [];
  const connector = target?.connector;
  const addable = connector ? addableAccounts(connector, rows) : [];
  const setRow = (index: number, patch: Partial<AccessDraftRow>) =>
    setDraft(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));

  const submit = (accounts: AccessDraftRow[]) => {
    if (!target) return;
    const slug = target.connector.slug;
    save.mutate(
      {
        agent: target.agent,
        slug,
        accounts: draftToInput(accounts),
        ...(accounts.length === 0
          ? { remove: { allSlugs: (projectConnectors.data?.connectors ?? []).map((c) => c.slug).filter((other) => !isBuiltInConnector(other)) } }
          : {}),
      },
      {
        onSuccess: () => {
          successToast(accounts.length ? t('saved', { agent: target.agent, connector: target.connector.name }) : t('removed', { agent: target.agent, connector: target.connector.name }));
          onClose();
        },
        onError: (error) => errorToast((error as Error).message || t('saveFailed')),
      },
    );
  };

  return (
    <Modal open={target !== null} onOpenChange={(open) => (!open && !save.isPending ? onClose() : undefined)}>
      <ModalContent className="sm:max-w-xl">
        <ModalHeader>
          <ModalTitle>{target ? t('panelTitle', { agent: target.agent, connector: target.connector.name }) : ''}</ModalTitle>
          <ModalDescription>{connector?.built_in ? t('panelBuiltIn') : t('panelDescription')}</ModalDescription>
        </ModalHeader>
        <ModalBody className="space-y-3">
          {target?.cell.source === 'manifest' ? <p className="text-muted-foreground text-xs text-pretty">{t('panelFromManifest')}</p> : null}
          {connector && !connector.built_in && rows.length === 0 && addable.length === 0 ? (
            <p className="text-muted-foreground text-sm">{t('noAccounts')}</p>
          ) : null}
          <RadioGroup
            value={rows.find((row) => row.default)?.connection_id ?? ''}
            onValueChange={(id) => setDraft(withDefault(rows, id))}
            className="gap-0"
          >
            <ul className="divide-border divide-y rounded-md border" data-testid="access-panel-rows">
              {rows.map((row, index) => (
                <li key={row.connection_id ?? 'self'} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
                  {connector?.built_in ? (
                    <span className="text-foreground min-w-0 flex-1 text-sm">{t('runsAsCaller')}</span>
                  ) : (
                    <label className="flex min-w-0 flex-1 items-center gap-2 text-sm">
                      {rows.length > 1 ? <RadioGroupItem value={row.connection_id ?? ''} aria-label={t('makeDefault', { account: row.label })} /> : null}
                      <span className="text-foreground truncate">{row.label}</span>
                      {row.default && rows.length > 1 ? <span className="text-muted-foreground text-xs">{t('default')}</span> : null}
                    </label>
                  )}
                  <Select value={row.policy_set ?? BASE} onValueChange={(value) => setRow(index, { policy_set: value === BASE ? null : value })}>
                    <SelectTrigger size="sm" className="w-40 shrink-0" aria-label={t('rulesFor', { account: row.label || t('runsAsCaller') })}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="end">
                      <SelectItem value={BASE}>{t('baseRules')}</SelectItem>
                      {(connector?.policy_sets ?? []).map((set) => (
                        <SelectItem key={set} value={set}>
                          {ruleSetLabel(set)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {!connector?.built_in ? (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t('removeAccount', { account: row.label })}
                      onClick={() => {
                        const next = rows.filter((_, i) => i !== index);
                        setDraft(row.default && next[0] ? withDefault(next, next[0].connection_id) : next);
                      }}
                    >
                      <XIcon className="size-3.5" />
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          </RadioGroup>
          {addable.length > 0 ? (
            <Select
              value=""
              onValueChange={(id) => {
                const account = addable.find((a) => a.connection_id === id);
                if (!account) return;
                setDraft([...rows, { connection_id: account.connection_id, label: account.label, policy_set: null, default: rows.length === 0 }]);
              }}
            >
              <SelectTrigger size="sm" className="w-full" aria-label={t('addAccount')}>
                <span className="text-muted-foreground flex items-center gap-1.5">
                  <PlusIcon className="size-3.5" />
                  {t('addAccount')}
                </span>
              </SelectTrigger>
              <SelectContent>
                {addable.map((account) => (
                  <SelectItem key={account.connection_id} value={account.connection_id}>
                    {account.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
        </ModalBody>
        <ModalFooter className="sm:justify-between">
          {target?.cell.granted && !connector?.built_in ? (
            <Button variant="outline-ghost" size="sm" className="text-destructive" disabled={save.isPending} onClick={() => submit([])}>
              {t('removeAccess')}
            </Button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button variant="outline-ghost" size="sm" disabled={save.isPending} onClick={onClose}>
              {t('cancel')}
            </Button>
            <Button size="sm" className="gap-1.5" disabled={save.isPending || (!connector?.built_in && rows.length === 0)} onClick={() => submit(rows)}>
              {save.isPending ? <Loading className="size-4 shrink-0" /> : null}
              {t('save')}
            </Button>
          </div>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}

/** Step one of Give access: pick the connector (or the agent). */
function PickDialog({
  open,
  onOpenChange,
  title,
  label,
  options,
  onPick,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  label: string;
  options: Array<{ value: string; label: string }>;
  onPick: (value: string) => void;
}) {
  return (
    <Modal open={open} onOpenChange={onOpenChange}>
      <ModalContent className="sm:max-w-md">
        <ModalHeader>
          <ModalTitle>{title}</ModalTitle>
        </ModalHeader>
        <ModalBody>
          <Select
            value=""
            onValueChange={(value) => {
              onOpenChange(false);
              onPick(value);
            }}
          >
            <SelectTrigger size="md" className="w-full" aria-label={label}>
              <SelectValue placeholder={label} />
            </SelectTrigger>
            <SelectContent>
              {options.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </ModalBody>
      </ModalContent>
    </Modal>
  );
}
