'use client';

/**
 * Who works through which connector, as which account, under which rules.
 * One table in two places, read from the same cells:
 *
 *   Agent › Connectors        a row per connector of the workspace
 *   Connector › Agents        a row per agent
 *
 * Every row edits in place: a switch for access, the accounts it runs as
 * (several, one default), the rules for each. Nothing saves on a click: the
 * page's Save bar writes every changed row at once (`useAccessEditor`).
 */

import { PlusIcon, XIcon } from '@phosphor-icons/react';
import { listConnectors, type AdminConnector } from '@kortix/sdk';
import { contract, qk, useProjectAccountId } from '@kortix/sdk/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';

import { KORTIX_CONNECTOR_SLUG } from '@kortix/shared/built-in-connectors';

import { useTranslations as useI18nTranslations } from '../../i18n';
import { AgentMark } from '../../internal/components/agent-mark';
import { ConnectorLogo } from '../../internal/connector-logo/connector-logo';
import { useSaveShortcut } from '../../internal/hooks/use-save-shortcut';
import { UiLink as Link, useUiPathname, useUiRouter, useUiSearchParams } from '../../providers/ui-provider';
import { Badge } from '../../primitives/badge';
import { Button } from '../../primitives/button';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import { RadioGroup, RadioGroupItem } from '../../primitives/radio-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { Skeleton } from '../../primitives/skeleton';
import { Switch } from '../../primitives/switch';
import { errorToast } from '../../primitives/toast';
import { agentHref } from '../../internal/lib/capability-tab-routes';
import { useProjectAgentIdentities } from '../../access/access/agent-principals';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { SaveBar } from '../agents/agent-page-chrome';
import { AddAccountDialog } from '../sections/add-account-dialog';
import { agentGrantHref } from '../connectors/add-for-agent';
import { agentLocationHref } from '../agents/agent-tabs';
import { useAgentAccess } from '../connectors/use-agent-access';
import { connectorHref } from '../connectors/connector-routes';
import { AddConnectorDialog } from '../connectors/connectors-page';
import { agentRuleSetName } from '../connectors/detail/connector-tools';
import { humanizeToolName as ruleSetLabel } from '../connectors/tools/tool-groups';
import { useConnectorLogos } from './use-connector-logos';
import { addableAccounts, turnOn, withDefault, type AccessDraftRow } from './connector-access-draft';
import { useAccessEditor, type AccessEditor, type AccessEntry } from './use-access-editor';
import { useAgentConnectorAccess, useConnectorAccess } from './use-connector-access';

const BASE = '__base';
const NEW_ACCOUNT = '__new';

// The table owns the tracks and every row is a subgrid, so the columns line
// up across rows (the same layout as the workspace's connector table).
const TRACKS = 'grid grid-cols-[minmax(0,1.15fr)_minmax(0,1.35fr)_minmax(0,1fr)_auto] gap-x-4';
const ROW = 'col-span-full grid grid-cols-subgrid items-start px-4';
const LINE = 'flex min-h-8 min-w-0 items-center gap-2';

/** The agent page's connector access: the rows, and their unsaved edits for the page's Save bar. */
export function useAgentConnectorEditor(projectId: string, agentName: string) {
  const query = useAgentConnectorAccess(projectId, agentName);
  const entries = useMemo<AccessEntry[]>(
    () => (query.data?.connectors ?? []).map((connector) => ({ key: connector.slug, agent: agentName, connector, cell: connector })),
    [query.data, agentName],
  );
  const editor = useAccessEditor(projectId, entries);
  return { query, entries, editor };
}

/** Agent › Connectors: every connector of the workspace, on or off for this agent. */
export function AgentConnectorAccessList({
  projectId,
  agentName,
  agentLabel = agentName,
  access,
  canEdit,
  kortixSwitch,
  grantHref,
  kortixHref,
}: {
  projectId: string;
  agentName: string;
  /** The agent's display name. */
  agentLabel?: string;
  access: ReturnType<typeof useAgentConnectorEditor>;
  /** Default: `project.agent.write` and `project.connector.write`. */
  canEdit?: boolean;
  /** The Kortix row's switch: `kortix_permissions`, a kortix.yaml setting the agent page saves. */
  kortixSwitch?: ReactNode;
  /** This page with a connector to turn on: where Add connector comes back to. */
  grantHref: (slug: string) => string;
  /** The agent's own Kortix view: its role and its rules on Kortix. */
  kortixHref?: string;
}) {
  const t = useI18nTranslations('agentAccess');
  const tTable = useI18nTranslations('connectorTable');
  const agentAccess = useAgentAccess(projectId);
  const editable = canEdit ?? agentAccess.canEdit;
  const logos = useConnectorLogos(projectId);
  const [adding, setAdding] = useState(false);
  const { query, entries, editor } = access;
  const queryClient = useQueryClient();
  const [pending, setPending] = useState<string | null>(null);
  useGrant(entries, editor, query.isSuccess, pending, () => setPending(null));
  // Add connector turns a connector on here: the dialog closes, the list
  // reloads with the new connector, and its row turns on, unsaved.
  const turnOnHere = useCallback(
    (slug: string) => {
      setAdding(false);
      setPending(slug);
      void queryClient.invalidateQueries({ queryKey: ['connector-access', projectId] });
    },
    [queryClient, projectId],
  );

  return (
    <section className="space-y-3" data-testid="agent-connector-access">
      <header className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <h2 className="text-foreground text-sm font-medium">{t('agentTitle')}</h2>
          <p className="text-muted-foreground text-xs text-pretty">{t('agentDescription', { agent: agentLabel })}</p>
        </div>
        {editable ? (
          <Button variant="secondary" size="sm" className="shrink-0 gap-1.5" onClick={() => setAdding(true)}>
            <PlusIcon className="size-4 shrink-0" />
            {tTable('addConnector')}
          </Button>
        ) : null}
      </header>
      <AccessTable
        projectId={projectId}
        state={query}
        editor={editor}
        editable={editable}
        firstColumn={t('columnConnector')}
        empty={t('agentEmpty')}
        rows={entries.map((entry) => ({
          entry,
          leading: <ConnectorLogo source={logos(entry.connector.slug)} size="sm" />,
          title: entry.connector.name,
          href: connectorHref(projectId, entry.connector.slug),
          runsAsSelf: agentLabel,
          access: entry.connector.slug === KORTIX_CONNECTOR_SLUG ? kortixSwitch : undefined,
          rulesHref: entry.connector.slug === KORTIX_CONNECTOR_SLUG ? kortixHref : undefined,
        }))}
      />
      {adding ? <AddConnectorDialog projectId={projectId} open onOpenChange={setAdding} forAgent={{ agent: agentLabel, agentName, href: grantHref, turnOn: turnOnHere, isOn: (slug) => isOn(entries, editor, slug) }} /> : null}
    </section>
  );
}

/** Connector › Agents: every agent, on or off for this connector, with its own Save bar. */
export function ConnectorAgentAccessList({ projectId, slug, canEdit }: { projectId: string; slug: string; canEdit: boolean }) {
  const t = useI18nTranslations('agentAccess');
  const query = useConnectorAccess(projectId, slug);
  const data = query.data;
  const entries = useMemo<AccessEntry[]>(
    () => (data ? data.agents.map((row) => ({ key: row.agent, agent: row.agent, connector: data, cell: row })) : []),
    [data],
  );
  const editor = useAccessEditor(projectId, entries);
  const save = useCallback(() => {
    void editor.save().catch((error: Error) => errorToast(error.message || t('saveFailed')));
  }, [editor, t]);
  useSaveShortcut(editor.isDirty, save);

  return (
    <section className="space-y-3" data-testid="connector-agent-access">
      <p className="text-muted-foreground text-xs text-pretty">{data?.built_in ? t('builtInDescription') : t('connectorDescription')}</p>
      <AccessTable
        projectId={projectId}
        state={query}
        editor={editor}
        editable={canEdit}
        firstColumn={t('columnAgent')}
        empty={t('noAgents')}
        rows={entries.map((entry) => ({
          entry,
          leading: <AgentMark slug={entry.agent} />,
          title: entry.agent,
          href: agentLocationHref(agentHref(projectId, entry.agent), 'access', 'connectors'),
          runsAsSelf: entry.agent,
        }))}
      />
      <SaveBar
        dirty={editor.isDirty}
        pending={editor.pending}
        changed={new Intl.ListFormat(undefined, { type: 'conjunction' }).format(editor.changed)}
        onDiscard={editor.discard}
        onSave={save}
      />
    </section>
  );
}

/**
 * Turn a connector on, unsaved: the one Add connector just added in place
 * (`pending`), or `?grant=<slug>` when a sign-in came back to this page. Waits
 * until the list has the connector, then clears the request.
 */
function useGrant(entries: readonly AccessEntry[], editor: AccessEditor, loaded: boolean, pending: string | null, clearPending: () => void) {
  const search = useUiSearchParams();
  const router = useUiRouter();
  const pathname = useUiPathname();
  const fromUrl = search?.get('grant') ?? null;
  const slug = pending ?? fromUrl;
  useEffect(() => {
    if (!slug || !loaded) return;
    const entry = entries.find((e) => e.key === slug);
    // A connector added a moment ago: wait for the refetched list.
    if (!entry && pending) return;
    if (entry && !entry.cell.granted) {
      const rows = turnOn(entry.connector, entry.cell);
      if (rows.length > 0) editor.set(entry, rows);
    }
    if (pending) clearPending();
    if (fromUrl) {
      const params = new URLSearchParams(search?.toString() ?? '');
      params.delete('grant');
      const rest = params.toString();
      router.replace(rest ? `${pathname}?${rest}` : pathname);
    }
    // Once per request: the effect clears it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, loaded, entries]);
}

function isOn(entries: readonly AccessEntry[], editor: AccessEditor, slug: string): boolean {
  const entry = entries.find((e) => e.key === slug);
  return entry !== undefined && editor.rowsOf(entry) !== null;
}

/**
 * The row's one add control, a +: it lists the connector's accounts the row
 * does not hold and "New account…", or opens New account when there is no
 * other account to pick.
 */
function AddAccountControl({
  connector,
  addable,
  onPick,
  onNewAccount,
}: {
  connector: AccessEntry['connector'];
  addable: AccessEntry['connector']['available_accounts'];
  onPick: (account: AccessEntry['connector']['available_accounts'][number]) => void;
  onNewAccount?: () => void;
}) {
  const t = useI18nTranslations('agentAccess');
  const label = t('addAccountTo', { connector: connector.name });
  if (addable.length === 0) {
    return onNewAccount ? (
      <Button variant="ghost" size="icon-xs" className="text-muted-foreground" aria-label={label} title={label} onClick={onNewAccount}>
        <PlusIcon className="size-3.5" />
      </Button>
    ) : null;
  }
  return (
    <Select
      value=""
      onValueChange={(id) => {
        if (id === NEW_ACCOUNT) return onNewAccount?.();
        const account = addable.find((a) => a.connection_id === id);
        if (account) onPick(account);
      }}
    >
      <SelectTrigger
        variant="transparent"
        arrow={false}
        className="text-muted-foreground hover:text-foreground size-6 justify-center rounded-sm p-0"
        aria-label={label}
        title={label}
      >
        <PlusIcon className="size-3.5" />
      </SelectTrigger>
      <SelectContent align="end">
        {addable.map((account) => (
          <SelectItem key={account.connection_id} value={account.connection_id}>
            {account.label}
          </SelectItem>
        ))}
        {onNewAccount ? <SelectItem value={NEW_ACCOUNT}>{t('newAccount')}</SelectItem> : null}
      </SelectContent>
    </Select>
  );
}

interface TableRow {
  entry: AccessEntry;
  leading: ReactNode;
  title: string;
  href?: string;
  /** Who a built-in connector's calls run as: the agent. */
  runsAsSelf: string;
  /** Replaces the access switch (the Kortix row's own switch). */
  access?: ReactNode;
  /** Where its rules are edited, when not the connector's Rules tab. */
  rulesHref?: string;
}

function AccessTable({
  projectId,
  state,
  editor,
  editable,
  firstColumn,
  empty,
  rows,
}: {
  projectId: string;
  state: { isPending: boolean; isError: boolean; error: unknown; refetch: () => unknown };
  editor: AccessEditor;
  editable: boolean;
  firstColumn: string;
  empty: string;
  rows: TableRow[];
}) {
  const t = useI18nTranslations('agentAccess');
  const newAccount = useNewAccount(projectId, rows.map((row) => row.entry), editor);
  if (state.isPending) {
    return (
      <div className="space-y-2">
        {[0, 1, 2].map((row) => (
          <Skeleton key={row} className="h-12 rounded-md" />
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
  if (rows.length === 0) return <EmptyState size="sm" title={empty} />;
  return (
    <div className={`${TRACKS} bg-popover overflow-hidden rounded-md border`} role="table" aria-label={t('agentTitle')} data-testid="access-table">
      <div role="row" className={`${ROW} text-muted-foreground border-b py-2 text-xs`}>
        <span role="columnheader">{firstColumn}</span>
        <span role="columnheader">{t('runsAs')}</span>
        <span role="columnheader">{t('rules')}</span>
        <span role="columnheader" className="text-right">
          {t('columnAccess')}
        </span>
      </div>
      {rows.map((row) => (
        <AccessRow
          key={row.entry.key}
          projectId={projectId}
          row={row}
          editor={editor}
          editable={editable}
          onNewAccount={newAccount.available ? () => newAccount.open(row.entry) : undefined}
        />
      ))}
      {newAccount.dialog}
    </div>
  );
}

/**
 * New account, from a row: the Add account dialog opens here, its audience
 * preset to the row's agent. Once the account exists the row holds it,
 * unsaved; a sign-in on the provider's page returns with `?grant=`.
 */
function useNewAccount(projectId: string, entries: readonly AccessEntry[], editor: AccessEditor) {
  const queryClient = useQueryClient();
  const accountId = useProjectAccountId(projectId);
  const canManage = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE, { accountId }).allowed === true;
  const connectors = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract('config'),
  });
  const identities = useProjectAgentIdentities(projectId);
  const [target, setTarget] = useState<{ entry: AccessEntry; connector: AdminConnector; before: Set<string> } | null>(null);
  const [waiting, setWaiting] = useState<{ key: string; before: Set<string> } | null>(null);

  // The account was added: hold it on the row once the refetched list has it.
  useEffect(() => {
    if (!waiting) return;
    const entry = entries.find((e) => e.key === waiting.key);
    if (!entry) return;
    const added = entry.connector.available_accounts.filter((a) => !waiting.before.has(a.connection_id));
    if (added.length === 0) return;
    const rows = editor.rowsOf(entry) ?? [];
    editor.set(entry, [
      ...rows,
      ...added.map((a, i) => ({ connection_id: a.connection_id, label: a.label, policy_set: null, default: rows.length === 0 && i === 0 })),
    ]);
    setWaiting(null);
    // Once per added account: the effect clears `waiting`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting, entries]);

  const open = (entry: AccessEntry) => {
    const connector = connectors.data?.connectors.find((c) => c.slug === entry.connector.slug);
    if (connector) setTarget({ entry, connector, before: new Set(entry.connector.available_accounts.map((a) => a.connection_id)) });
  };
  const agentId = target ? identities.data?.find((a) => a.agent_name === target.entry.agent)?.service_account_id : undefined;
  const dialog = target ? (
    <AddAccountDialog
      projectId={projectId}
      connector={target.connector}
      displayName={target.connector.name ?? target.connector.slug}
      open
      onOpenChange={(next) => (next ? undefined : setTarget(null))}
      canManageConnections={canManage}
      // For this agent: shared with it alone, never with the whole workspace by default.
      initial={agentId && canManage ? { audience: 'members', picked: { memberIds: [], groupIds: [], agentIds: [agentId] } } : undefined}
      returnUrl={`${window.location.origin}${agentGrantHref(projectId, target.entry.agent, target.entry.connector.slug)}`}
      onAdded={() => {
        setWaiting({ key: target.entry.key, before: target.before });
        void queryClient.invalidateQueries({ queryKey: ['connector-access', projectId] });
      }}
    />
  ) : null;
  return { available: connectors.isSuccess, open, dialog };
}

function AccessRow({
  projectId,
  row,
  editor,
  editable,
  onNewAccount,
}: {
  projectId: string;
  row: TableRow;
  editor: AccessEditor;
  editable: boolean;
  /** Opens Add account for this row, in place. */
  onNewAccount?: () => void;
}) {
  const t = useI18nTranslations('agentAccess');
  const { entry } = row;
  const { connector, cell } = entry;
  const rows = editor.rowsOf(entry);
  const on = rows !== null;
  const changed = editor.changed.includes(entry.key);
  const set = (next: AccessDraftRow[] | null) => editor.set(entry, next);
  const setRow = (index: number, patch: Partial<AccessDraftRow>) => set((rows ?? []).map((r, i) => (i === index ? { ...r, ...patch } : r)));
  const addable = on ? addableAccounts(connector, rows) : [];
  const several = (rows?.length ?? 0) > 1;
  const noAccount = !connector.built_in && connector.available_accounts.length === 0;
  const problem = !changed && on && cell.problem ? t(`problem_${cell.problem}`) : null;
  const name = row.title;

  return (
    <div
      role="row"
      data-testid={`access-row-${entry.key}`}
      className={`${ROW} border-b py-2 text-sm last:border-b-0 ${on ? '' : 'text-muted-foreground'}`}
    >
      <span role="cell" className={LINE}>
        <span className="shrink-0">{row.leading}</span>
        {row.href ? (
          <Link href={row.href} className={`truncate font-medium hover:underline ${on ? 'text-foreground' : ''}`}>
            {name}
          </Link>
        ) : (
          <span className={`truncate font-medium ${on ? 'text-foreground' : ''}`}>{name}</span>
        )}
        {connector.built_in ? <span className="text-muted-foreground shrink-0 text-xs">{t('builtIn')}</span> : null}
        {problem ? (
          <Badge variant="warning" size="xs" className="shrink-0">
            {problem}
          </Badge>
        ) : null}
      </span>

      {/* Runs as: the agent itself on a built-in connector, else one line per account. */}
      <span role="cell" className="min-w-0">
        {connector.built_in ? (
          <span className={LINE}>
            <span className="text-foreground truncate">{row.runsAsSelf}</span>
            <span className="text-muted-foreground shrink-0 text-xs">{t('itself')}</span>
          </span>
        ) : !on ? (
          <span className={`${LINE} text-xs`}>
            {noAccount ? (
              <>
                <span>{t('noAccountYet')}</span>
                {editable && onNewAccount ? (
                  <button type="button" onClick={onNewAccount} className="text-foreground shrink-0 underline-offset-2 hover:underline">
                    {t('addAccountFirst')}
                  </button>
                ) : null}
              </>
            ) : (
              <span>{t('accountCount', { count: connector.available_accounts.length })}</span>
            )}
          </span>
        ) : (
          <RadioGroup value={rows.find((r) => r.default)?.connection_id ?? ''} onValueChange={(id) => set(withDefault(rows, id))} className="gap-0">
            {rows.map((account, index) => (
              <span key={account.connection_id ?? index} className={LINE}>
                {several ? (
                  <RadioGroupItem
                    value={account.connection_id ?? ''}
                    disabled={!editable}
                    aria-label={t('makeDefault', { account: account.label })}
                  />
                ) : null}
                <span className="text-foreground truncate">{account.label}</span>
                {several && account.default ? <span className="text-muted-foreground shrink-0 text-xs">{t('default')}</span> : null}
                <span className="ml-auto flex shrink-0 items-center gap-0.5">
                  {editable && index === rows.length - 1 ? (
                    <AddAccountControl
                      connector={connector}
                      addable={addable}
                      onPick={(account) =>
                        set([...rows, { connection_id: account.connection_id, label: account.label, policy_set: null, default: rows.length === 0 }])
                      }
                      onNewAccount={onNewAccount}
                    />
                  ) : null}
                  {several && editable ? (
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      className="text-muted-foreground"
                      aria-label={t('removeAccount', { account: account.label })}
                      onClick={() => {
                        const next = rows.filter((_, i) => i !== index);
                        set(account.default && next[0] ? withDefault(next, next[0].connection_id) : next);
                      }}
                    >
                      <XIcon className="size-3.5" />
                    </Button>
                  ) : null}
                </span>
              </span>
            ))}
            {editable && rows.length === 0 ? (
              <span className={LINE}>
                <AddAccountControl
                  connector={connector}
                  addable={addable}
                  onPick={(account) => set([{ connection_id: account.connection_id, label: account.label, policy_set: null, default: true }])}
                  onNewAccount={onNewAccount}
                />
              </span>
            ) : null}
          </RadioGroup>
        )}
      </span>

      {/* Rules: one per account line. A connector with no rule set has one choice: its default rules, a link to them. */}
      <span role="cell" className="min-w-0">
        {on
          ? rows.map((account, index) => (
              <span key={account.connection_id ?? index} className={LINE}>
                {/* Kortix's rules live on the agent's Kortix view: a link there, never a picker of set names. */}
                {connector.policy_sets.length === 0 || !editable || row.rulesHref ? (
                  <Link
                    href={row.rulesHref ?? connectorHref(projectId, connector.slug, { tab: 'rules' })}
                    className="text-foreground truncate underline-offset-2 hover:underline"
                  >
                    {account.policy_set === agentRuleSetName(entry.agent)
                      ? t('ownRules')
                      : account.policy_set
                        ? ruleSetLabel(account.policy_set)
                        : t('baseRules')}
                  </Link>
                ) : (
                  <Select value={account.policy_set ?? BASE} onValueChange={(value) => setRow(index, { policy_set: value === BASE ? null : value })}>
                    <SelectTrigger size="sm" className="w-full max-w-44" aria-label={t('rulesFor', { account: account.label || row.runsAsSelf })}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="start">
                      <SelectItem value={BASE}>{t('baseRules')}</SelectItem>
                      {connector.policy_sets.map((set) => (
                        <SelectItem key={set} value={set}>
                          {ruleSetLabel(set)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </span>
            ))
          : null}
      </span>

      <span role="cell" className={`${LINE} justify-end`}>
        {row.access !== undefined ? (
          row.access
        ) : connector.built_in ? (
          <span className="text-muted-foreground text-xs">{t('alwaysOn')}</span>
        ) : (
          <Switch
            aria-label={t('accessTo', { name })}
            checked={on}
            disabled={!editable || (!on && noAccount)}
            onCheckedChange={(next) => set(next ? turnOn(connector, cell) : null)}
          />
        )}
      </span>
    </div>
  );
}

