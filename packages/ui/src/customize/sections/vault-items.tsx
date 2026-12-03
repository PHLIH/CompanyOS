'use client';

import {
  InfoIcon,
  KeyIcon as Key,
  NotePencilIcon as Note,
  PencilSimpleIcon as Pencil,
  PlusIcon as Plus,
  TrashIcon as Trash,
} from '@phosphor-icons/react';
import { ApiError, ConnectorApprovalPendingError, listConnectorAgents, runConnector } from '@kortix/sdk';
import { isMyKortixAgentName } from '@kortix/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { UiLink as Link } from '../../providers/ui-provider';
import { connectorHref } from '../connectors/connector-routes';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import Hint from '../../primitives/hint';
import { InlineMeta } from '../../primitives/inline-meta';
import { Label } from '../../primitives/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { Skeleton } from '../../primitives/skeleton';
import { errorToast, infoToast, successToast } from '../../primitives/toast';
import { VaultItemDialog, type VaultItemView } from './vault-item-dialog';

/** Kortix Vault's connector slug, and the Agent Authenticator slug it had before 2026-12-02. */
export const isKortixVault = (slug: string) => /^kortix[_-](?:vault|agent[_-]authenticator)$/.test(slug);

/**
 * The agents' vaults of Kortix Vault, for a person with connector
 * administration: pick an agent, see its items (names only), hand it a login
 * or a note, change what people handed over, remove any item. The calls go
 * through the connector gateway as the person (`agent` names the vault): a
 * person never reads a secret back, and never changes an agent's own login.
 */
/** A saved sign-in address as a row shows it: the host, with a port when there is one. */
const hostLabel = (url: string) => url.replace(/^https?:\/\//, '');

export function VaultItemsSection({ projectId, slug, disabled }: { projectId: string; slug: string; disabled?: boolean }) {
  const t = useTranslations('connectorPages');
  const queryClient = useQueryClient();
  const agentsQuery = useQuery({
    queryKey: ['vault-agents', projectId, slug],
    queryFn: () => listConnectorAgents(projectId, slug),
    retry: (count, error) => !(error instanceof ApiError && error.status === 403) && count < 2,
  });
  const forbidden = agentsQuery.error instanceof ApiError && agentsQuery.error.status === 403;
  const agents = agentsQuery.data?.agents ?? [];
  const [picked, setAgent] = useState<string | null>(null);
  // Every agent may use the vault; until a person picks one, the first.
  const agent = picked ?? agents[0]?.agent ?? null;

  const itemsKey = ['vault-items', projectId, slug, agent];
  const itemsQuery = useQuery({
    queryKey: itemsKey,
    enabled: !!agent,
    queryFn: () => runConnector<{ owner: string; items: VaultItemView[] }>(projectId, slug, 'list_items', { agent }),
  });
  const items = itemsQuery.data?.items ?? [];

  /** The dialog: closed, adding (null) or changing an item. */
  const [dialog, setDialog] = useState<{ item: VaultItemView | null } | null>(null);
  const [removeTarget, setRemoveTarget] = useState<VaultItemView | null>(null);
  const openDialog = (item: VaultItemView | null) => setDialog({ item });

  const failed = (held: string) => (error: unknown) => {
    if (error instanceof ConnectorApprovalPendingError) return infoToast(held);
    errorToast(error instanceof Error ? error.message : String(error));
  };

  const remove = useMutation({
    mutationFn: (item: VaultItemView) => runConnector(projectId, slug, 'remove_item', { agent, id: item.id }),
    onSuccess: (_output, item) => {
      successToast(t('vaultRemoved', { label: item.label }));
      setRemoveTarget(null);
      void queryClient.invalidateQueries({ queryKey: itemsKey });
    },
    onError: failed(t('vaultRemovePendingApproval')),
  });


  return (
    <section className="space-y-3" data-testid="vault-items">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-1">
          <Label>{t('vaultTitle')}</Label>
          <Hint label={t('vaultDescription')}>
            <Button type="button" variant="ghost" size="icon-xs" className="text-muted-foreground" aria-label={t('vaultDescription')}>
              <InfoIcon className="size-4" />
            </Button>
          </Hint>
        </div>
        {forbidden ? null : (
          <Button size="sm" variant="outline" onClick={() => openDialog(null)} disabled={disabled || !agent}>
            <Plus className="size-4" />
            {t('vaultAddLogin')}
          </Button>
        )}
      </div>

      {agentsQuery.isLoading ? (
        <Skeleton className="h-9 w-56 rounded-md" />
      ) : forbidden ? (
        <EmptyState size="sm" icon={Key} title={t('vaultNeedsAdmin')} />
      ) : agentsQuery.isError ? (
        <ErrorState
          size="sm"
          title={t('vaultLoadFailed')}
          description={agentsQuery.error instanceof Error ? agentsQuery.error.message : String(agentsQuery.error)}
          action={<Button variant="outline" size="sm" onClick={() => void agentsQuery.refetch()}>{t('vaultRetry')}</Button>}
        />
      ) : agents.length === 0 ? (
        <EmptyState size="sm" icon={Key} title={t('vaultNoAgents')} />
      ) : (
        <Select value={agent ?? undefined} onValueChange={setAgent}>
          <SelectTrigger className="w-56" aria-label={t('vaultAgent')}>
            <SelectValue placeholder={t('vaultAgent')} />
          </SelectTrigger>
          <SelectContent>
            {agents.map((a) => (
              <SelectItem key={a.agent} value={a.agent}>
                {isMyKortixAgentName(a.agent) ? t('vaultMyKortix') : a.agent}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}

      {!agent || forbidden ? null : itemsQuery.isLoading ? (
        <div className="space-y-2">
          <Skeleton className="h-14 rounded-md" />
          <Skeleton className="h-14 rounded-md" />
        </div>
      ) : itemsQuery.isError ? (
        <ErrorState
          size="sm"
          title={t('vaultLoadFailed')}
          description={itemsQuery.error instanceof Error ? itemsQuery.error.message : String(itemsQuery.error)}
          action={<Button variant="outline" size="sm" onClick={() => void itemsQuery.refetch()}>{t('vaultRetry')}</Button>}
        />
      ) : items.length === 0 ? (
        <EmptyState size="sm" icon={Key} title={t('vaultEmpty', { agent })} />
      ) : (
        <ul className="bg-popover divide-border divide-y rounded-md border">
          {items.map((item) => (
            <li key={item.id} className="flex items-center gap-3 px-4 py-3">
              <div className="bg-muted text-muted-foreground flex size-8 shrink-0 items-center justify-center rounded-md">
                {item.has_password || item.key ? <Key className="size-4" /> : <Note className="size-4" />}
              </div>
              <div className="min-w-0 flex-1 space-y-0.5">
                <span className="block truncate text-sm font-medium">{item.label}</span>
                <InlineMeta>
                  {item.login ? <span className="truncate">{item.login}</span> : null}
                  {item.urls.length > 0 ? <span className="truncate">{item.urls.map(hostLabel).join(', ')}</span> : null}
                  {item.has_password ? <span>{t('vaultHasPassword')}</span> : null}
                  {item.key ? <span>{t(item.key.type === 'hotp' ? 'vaultHas2faCounter' : 'vaultHas2fa')}</span> : null}
                  {item.recovery_codes_left > 0 ? <span>{t('vaultRecoveryCodes', { count: item.recovery_codes_left })}</span> : null}
                  {item.has_note ? <span>{t('vaultHasNote')}</span> : null}
                  {item.secret_fields.length > 0 ? <span className="truncate">{item.secret_fields.join(', ')}</span> : null}
                  <span>{item.added_by_person ? t('vaultAddedByPerson') : t('vaultSavedByAgent', { agent: agent && isMyKortixAgentName(agent) ? t('vaultMyKortix') : agent ?? '' })}</span>
                </InlineMeta>
              </div>
              {item.added_by_person ? (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t('vaultEdit', { label: item.label })}
                  onClick={() => openDialog(item)}
                  disabled={disabled}
                >
                  <Pencil className="size-4" />
                </Button>
              ) : null}
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={t('vaultRemoveItem', { label: item.label })}
                onClick={() => setRemoveTarget(item)}
                disabled={disabled || remove.isPending}
              >
                <Trash className="size-4" />
              </Button>
            </li>
          ))}
        </ul>
      )}

      {agent && dialog ? (
        <VaultItemDialog
          projectId={projectId}
          slug={slug}
          agent={agent}
          item={dialog.item}
          open
          onOpenChange={(open) => !open && setDialog(null)}
          onSaved={() => void queryClient.invalidateQueries({ queryKey: itemsKey })}
        />
      ) : null}

      <ConfirmDialog
        open={removeTarget !== null}
        onOpenChange={(open) => !open && setRemoveTarget(null)}
        title={t('vaultRemoveTitle', { label: removeTarget?.label ?? '' })}
        description={t('vaultRemoveDescription', { agent: agent ?? '' })}
        confirmLabel={t('vaultRemove')}
        confirmVariant="destructive"
        onConfirm={() => removeTarget && remove.mutate(removeTarget)}
        isPending={remove.isPending}
      />
    </section>
  );
}

/**
 * One line on the Secrets page: website logins belong in Kortix Vault, and
 * where it is. Shown only once the workspace has the Vault.
 */
export function VaultPointer({ projectId, connectors }: { projectId: string; connectors?: ReadonlyArray<{ slug: string }> }) {
  const t = useTranslations('connectorPages');
  const vault = connectors?.find((c) => isKortixVault(c.slug));
  if (!vault) return null;
  return (
    <p className="text-muted-foreground text-xs" data-testid="vault-pointer">
      {t('vaultPointer')}{' '}
      <Link href={connectorHref(projectId, vault.slug)} className="text-foreground underline-offset-2 hover:underline">
        {t('vaultPointerLink')}
      </Link>
    </p>
  );
}
