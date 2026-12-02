'use client';

/**
 * Connect {app} for an agent: one step from "I want Worker to use Gmail" to a
 * signed-in account the agent holds. The dialog picks the agent's access
 * level and who else may use the account, then signs in. A sign-in on the
 * provider's page returns to the agent's page with the level (`?grant=&level=`),
 * which gives the new account to the agent there.
 */

import { getProjectDetail, type AdminConnector } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { ArrowUpRightIcon, CaretDownIcon, CheckIcon, LockSimpleIcon, PlugsIcon, ShieldCheckIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { useUiViewer } from '../../providers/ui-provider';
import { ConnectorLogo } from '../../internal/connector-logo/connector-logo';
import { installedConnectorLogoSource } from '../../internal/connector-logo/connector-logo-source';
import { useAddAccount } from '../../internal/hooks/connectors/use-add-account';
import { Button } from '../../primitives/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../primitives/dropdown-menu';
import { KortixLogo } from '../../primitives/kortix-logo';
import Loading from '../../primitives/loading';
import { Modal, ModalBody, ModalContent, ModalTitle } from '../../primitives/modal';
import { RadioGroup, RadioGroupItem } from '../../primitives/radio-group';
import { isManagedConnectorProvider } from '../connectors/provider-label';
import type { AccessLevel } from './access-level';

type Preset = Exclude<AccessLevel, 'custom'>;
type Reach = 'agent' | 'everyone';

export function ConnectAccountDialog({
  projectId,
  connector,
  agentLabel,
  agentServiceAccountId,
  canShareWithEveryone,
  returnUrl,
  onAdded,
  onCredential,
  onOpenChange,
}: {
  projectId: string;
  connector: AdminConnector | null;
  agentLabel: string;
  /** The agent's service account: an account "for this agent" is shared with it alone. */
  agentServiceAccountId: string | null;
  canShareWithEveryone: boolean;
  /** Where the provider's sign-in returns, with the level picked here. */
  returnUrl: (level: Preset) => string;
  /** The account exists and needs nothing more: give it to the agent at `level`. */
  onAdded: (level: Preset) => void;
  /** It needs a credential typed in: the page opens credential entry. */
  onCredential: (target: { connectionId: string; owner: 'project' | 'me' }, level: Preset) => void;
  onOpenChange: (open: boolean) => void;
}) {
  if (!connector) return null;
  return (
    <Modal open onOpenChange={onOpenChange}>
      <ModalContent className="lg:max-w-md">
        <ConnectAccountBody
          projectId={projectId}
          connector={connector}
          agentLabel={agentLabel}
          agentServiceAccountId={agentServiceAccountId}
          canShareWithEveryone={canShareWithEveryone}
          returnUrl={returnUrl}
          onAdded={onAdded}
          onCredential={onCredential}
          onClose={() => onOpenChange(false)}
        />
      </ModalContent>
    </Modal>
  );
}

function ConnectAccountBody({
  projectId,
  connector,
  agentLabel,
  agentServiceAccountId,
  canShareWithEveryone,
  returnUrl,
  onAdded,
  onCredential,
  onClose,
}: {
  projectId: string;
  connector: AdminConnector;
  agentLabel: string;
  agentServiceAccountId: string | null;
  canShareWithEveryone: boolean;
  returnUrl: (level: Preset) => string;
  onAdded: (level: Preset) => void;
  onCredential: (target: { connectionId: string; owner: 'project' | 'me' }, level: Preset) => void;
  onClose: () => void;
}) {
  const t = useTranslations('agentConnections');
  const name = connector.name ?? connector.slug;
  const project = useQuery({ queryKey: qk.project.detail(projectId), queryFn: () => getProjectDetail(projectId), ...contract('config') });
  const workspace = project.data?.project?.name ?? '';
  const viewerId = useUiViewer()?.id ?? null;
  const [level, setLevel] = useState<Preset>('read');
  const [reach, setReach] = useState<Reach>(agentServiceAccountId ? 'agent' : 'everyone');
  const add = useAddAccount({
    projectId,
    connector,
    displayName: name,
    returnUrl: returnUrl(level),
    onAdded: () => {
      onClose();
      onAdded(level);
    },
    onCredential: (target) => {
      onClose();
      onCredential(target, level);
    },
  });
  const managed = isManagedConnectorProvider(connector.provider);
  // A managed app, and an MCP server that needs a credential, sign in on the
  // provider's page; one with no credential is ready at once (useAddAccount).
  const signsIn = managed || (connector.provider === 'mcp' && Boolean(connector.authSecret));

  return (
    <ModalBody className="flex flex-col items-center gap-5 pt-8 pb-6">
      <div className="flex items-center gap-3" aria-hidden>
        <KortixLogo size={32} variant="icon" />
        <span className="flex gap-1">
          {[0, 1, 2].map((i) => (
            <span key={i} className="bg-muted-foreground/40 size-1.5 rounded-full" />
          ))}
        </span>
        <ConnectorLogo source={installedConnectorLogoSource(connector)} size="md" />
      </div>
      <ModalTitle className="text-center text-xl">{t('connectTitle', { connector: name })}</ModalTitle>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="secondary" size="sm" className="rounded-full" data-testid="connect-level">
            {t(level === 'read' ? 'getsRead' : 'getsFull', { agent: agentLabel })}
            <CaretDownIcon className="size-3.5 shrink-0" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="center" className="min-w-48">
          {(['read', 'full'] as const).map((option) => (
            <DropdownMenuItem key={option} onSelect={() => setLevel(option)}>
              <span className="flex-1">{t(option === 'read' ? 'readAccess' : 'fullAccess')}</span>
              {level === option ? <CheckIcon className="size-4 shrink-0" /> : null}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>

      {agentServiceAccountId && canShareWithEveryone ? (
        <RadioGroup value={reach} onValueChange={(v) => setReach(v as Reach)} className="w-full gap-2" aria-label={t('whoMayUse')}>
          <p className="text-muted-foreground text-xs">{t('whoMayUse')}</p>
          <label className="flex items-center gap-2 text-sm">
            <RadioGroupItem value="agent" />
            {t('reachAgent', { agent: agentLabel })}
          </label>
          <label className="flex items-center gap-2 text-sm">
            <RadioGroupItem value="everyone" />
            {workspace ? t('reachEveryone', { workspace }) : t('reachEveryoneShort')}
          </label>
        </RadioGroup>
      ) : null}

      <ul className="w-full divide-y rounded-lg border">
        <Fact icon={<LockSimpleIcon className="size-4" />} title={t('factSecureTitle')} body={t('factSecureBody', { agent: agentLabel })} />
        <Fact icon={<ShieldCheckIcon className="size-4" />} title={t('factDecideTitle')} body={t('factDecideBody')} />
        <Fact icon={<PlugsIcon className="size-4" />} title={t('factDisconnectTitle')} body={t('factDisconnectBody')} />
      </ul>

      <Button
        className="w-full"
        disabled={add.pending}
        data-testid="connect-continue"
        onClick={() =>
          add.submit({
            label: add.proposedLabel(),
            audience: reach === 'agent' && agentServiceAccountId ? 'members' : canShareWithEveryone ? 'project' : 'private',
            // "Only {agent} and you": the person who connects it may use it too.
            picked: {
              memberIds: reach === 'agent' && viewerId ? [viewerId] : [],
              groupIds: [],
              ...(reach === 'agent' && agentServiceAccountId ? { agentIds: [agentServiceAccountId] } : {}),
            },
          })
        }
      >
        {add.pending ? <Loading className="size-4 shrink-0" /> : null}
        {t('continueTo', { connector: name })}
        {signsIn ? <ArrowUpRightIcon className="size-3.5 shrink-0" /> : null}
      </Button>
    </ModalBody>
  );
}

function Fact({ icon, title, body }: { icon: ReactNode; title: string; body: string }) {
  return (
    <li className="flex items-start gap-3 px-4 py-3">
      <span className="text-muted-foreground mt-0.5 shrink-0">{icon}</span>
      <span className="min-w-0">
        <span className="block text-sm font-medium">{title}</span>
        <span className="text-muted-foreground block text-xs text-pretty">{body}</span>
      </span>
    </li>
  );
}
