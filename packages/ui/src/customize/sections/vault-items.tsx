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
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { UiLink as Link } from '../../providers/ui-provider';
import { connectorHref } from '../connectors/connector-routes';

import { useTranslations } from '../../i18n';
import { Badge } from '../../primitives/badge';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import { Field, FieldGroup, FieldLabel } from '../../primitives/field';
import Hint from '../../primitives/hint';
import { InlineMeta } from '../../primitives/inline-meta';
import { Input } from '../../primitives/input';
import { Label } from '../../primitives/label';
import Loading from '../../primitives/loading';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '../../primitives/modal';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { Skeleton } from '../../primitives/skeleton';
import { Textarea } from '../../primitives/textarea';
import { errorToast, infoToast, successToast } from '../../primitives/toast';

/** One item as Kortix Vault's `list_items` names it: never a secret. */
interface VaultItemView {
  id: string;
  label: string;
  issuer: string | null;
  login: string | null;
  has_password: boolean;
  has_note: boolean;
  secret_fields: string[];
  key: { type: string } | null;
  recovery_codes_left: number;
  /** A person handed it over and no agent changed it since: people may edit it. */
  added_by_person?: boolean;
}

interface LoginDraft {
  site: string;
  /** The name of a note with no site. */
  name: string;
  login: string;
  password: string;
  note: string;
}

/** Kortix Vault's connector slug, and the Agent Authenticator slug it had before 2026-12-02. */
export const isKortixVault = (slug: string) => /^kortix[_-](?:vault|agent[_-]authenticator)$/.test(slug);

const EMPTY_DRAFT: LoginDraft = { site: '', name: '', login: '', password: '', note: '' };

/** A site field holding a URL or a domain goes in as `url`; anything else names the site. */
const siteArgs = (site: string) => (/^[a-z][a-z0-9+.-]*:\/\/|^[\w-]+(\.[\w-]+)+(\/|$)/i.test(site) ? { url: site } : { issuer: site });

/**
 * The agents' vaults of Kortix Vault, for a person with connector
 * administration: pick an agent, see its items (names only), hand it a login
 * or a note, change what people handed over, remove any item. The calls go
 * through the connector gateway as the person (`agent` names the vault): a
 * person never reads a secret back, and never changes an agent's own login.
 */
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

  const [addOpen, setAddOpen] = useState(false);
  const [draft, setDraft] = useState<LoginDraft>(EMPTY_DRAFT);
  /** The item the dialog edits; null while it adds a new one. */
  const [editing, setEditing] = useState<VaultItemView | null>(null);
  const [removeTarget, setRemoveTarget] = useState<VaultItemView | null>(null);
  const openDialog = (item: VaultItemView | null) => {
    setEditing(item);
    // A password or note is never read back: editing starts with them empty, and empty keeps them.
    setDraft(item ? { ...EMPTY_DRAFT, site: item.issuer ?? '', name: item.issuer ? '' : item.label, login: item.login ?? '' } : EMPTY_DRAFT);
    setAddOpen(true);
  };
  const closeDialog = () => {
    setAddOpen(false);
    // Typed secrets do not stay in memory after the dialog closes.
    setDraft(EMPTY_DRAFT);
    setEditing(null);
  };

  const failed = (held: string) => (error: unknown) => {
    if (error instanceof ConnectorApprovalPendingError) return infoToast(held);
    errorToast(error instanceof Error ? error.message : String(error));
  };

  const save = useMutation({
    mutationFn: (input: LoginDraft) => {
      const site = input.site.trim();
      const name = input.name.trim();
      return runConnector<{ result: 'added' | 'updated' }>(projectId, slug, 'save_item', {
        agent,
        ...(editing ? { id: editing.id } : {}),
        ...(site && site !== editing?.issuer ? siteArgs(site) : {}),
        ...(name ? { label: name } : {}),
        ...(input.login.trim() && input.login.trim() !== editing?.login ? { login: input.login.trim() } : {}),
        ...(input.password ? { password: input.password } : {}),
        ...(input.note.trim() ? { secure_note: input.note } : {}),
      });
    },
    onSuccess: (output) => {
      successToast(t(output?.result === 'updated' ? 'vaultUpdated' : 'vaultSaved', { agent: agent ?? '' }));
      closeDialog();
      void queryClient.invalidateQueries({ queryKey: itemsKey });
    },
    onError: failed(t('vaultPendingApproval')),
  });

  const remove = useMutation({
    mutationFn: (item: VaultItemView) => runConnector(projectId, slug, 'remove_item', { agent, id: item.id }),
    onSuccess: (_output, item) => {
      successToast(t('vaultRemoved', { label: item.label }));
      setRemoveTarget(null);
      void queryClient.invalidateQueries({ queryKey: itemsKey });
    },
    onError: failed(t('vaultRemovePendingApproval')),
  });

  // A login names its site; a note with no site needs a name.
  const canSave = !save.isPending && (editing !== null || draft.site.trim() !== '' || (draft.name.trim() !== '' && draft.note.trim() !== ''));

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
                {a.agent}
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
                  {item.has_password ? <span>{t('vaultHasPassword')}</span> : null}
                  {item.key ? <span>{t('vaultHas2fa')}</span> : null}
                  {item.has_note ? <span>{t('vaultHasNote')}</span> : null}
                  {item.added_by_person ? <span>{t('vaultAddedByPerson')}</span> : null}
                </InlineMeta>
              </div>
              {item.recovery_codes_left > 0 ? (
                <Badge variant="secondary" size="xs">
                  {t('vaultRecoveryCodes', { count: item.recovery_codes_left })}
                </Badge>
              ) : null}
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

      <Modal open={addOpen} onOpenChange={(open) => !open && !save.isPending && closeDialog()}>
        <ModalContent className="lg:max-w-md">
          <ModalHeader>
            <ModalTitle>{editing ? t('vaultEditTitle', { label: editing.label }) : t('vaultAddTitle', { agent: agent ?? '' })}</ModalTitle>
            <ModalDescription>{editing ? t('vaultEditDescription') : t('vaultAddDescription')}</ModalDescription>
          </ModalHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (canSave) save.mutate(draft);
            }}
            autoComplete="off"
          >
            <ModalBody>
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="vault-site">{t('vaultSite')}</FieldLabel>
                  <Input id="vault-site" value={draft.site} placeholder={t('vaultSitePlaceholder')} onChange={(e) => setDraft({ ...draft, site: e.target.value })} autoFocus />
                </Field>
                {draft.site.trim() ? null : (
                  <Field>
                    <FieldLabel htmlFor="vault-name">{t('vaultName')}</FieldLabel>
                    <Input id="vault-name" value={draft.name} placeholder={t('vaultNamePlaceholder')} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
                  </Field>
                )}
                <Field>
                  <FieldLabel htmlFor="vault-login">{t('vaultLogin')}</FieldLabel>
                  <Input id="vault-login" value={draft.login} placeholder={t('vaultLoginPlaceholder')} onChange={(e) => setDraft({ ...draft, login: e.target.value })} />
                </Field>
                <Field>
                  <FieldLabel htmlFor="vault-password">{t('vaultPassword')}</FieldLabel>
                  <Input
                    id="vault-password"
                    type="password"
                    autoComplete="new-password"
                    value={draft.password}
                    placeholder={editing?.has_password ? t('vaultKeepPassword') : undefined}
                    onChange={(e) => setDraft({ ...draft, password: e.target.value })}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="vault-note">{t('vaultNote')}</FieldLabel>
                  <Textarea
                    id="vault-note"
                    rows={3}
                    value={draft.note}
                    placeholder={editing?.has_note ? t('vaultKeepNote') : undefined}
                    onChange={(e) => setDraft({ ...draft, note: e.target.value })}
                  />
                </Field>
              </FieldGroup>
            </ModalBody>
            <ModalFooter className="sm:justify-between">
              <Button type="button" variant="outline-ghost" onClick={closeDialog} disabled={save.isPending}>
                {t('vaultCancel')}
              </Button>
              <Button type="submit" disabled={!canSave}>
                {save.isPending ? <Loading className="size-4 shrink-0" /> : null}
                {t('vaultSave')}
              </Button>
            </ModalFooter>
          </form>
        </ModalContent>
      </Modal>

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
