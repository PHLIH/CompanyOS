'use client';

/**
 * Customize…: the tools an agent may run on one account without asking. A
 * tool that is off asks a person each time. Tools the workspace blocks, and
 * Kortix actions that always need a person, are shown locked.
 *
 * The tools come in two groups, Read-only and Additional actions. Kortix
 * has its own page (the role, and Allow, Ask or Block by topic), so it never
 * opens here.
 */

import { listConnectors, type ConnectorAction } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { CaretDownIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import Loading from '../../primitives/loading';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '../../primitives/modal';
import { Skeleton } from '../../primitives/skeleton';
import { Switch } from '../../primitives/switch';
import { humanizeToolName } from '../connectors/tools/tool-groups';
import { allowedTools } from './access-level';
import type { useAgentConnections } from './use-agent-connections';

interface Group {
  key: string;
  title: string;
  actions: ConnectorAction[];
}

export interface CustomizeTarget {
  slug: string;
  connectorName: string;
  account: string;
  /** The set whose picks open checked: the row's current set, or none for a new account. */
  policySet: string | null;
}

export function CustomizeToolsDialog({
  projectId,
  agentLabel,
  target,
  loadSet,
  onApply,
  onOpenChange,
}: {
  projectId: string;
  agentLabel: string;
  target: CustomizeTarget | null;
  loadSet: ReturnType<typeof useAgentConnections>['loadSet'];
  /** Saves the picks; the dialog closes when it resolves. */
  onApply: (allowed: string[]) => Promise<unknown>;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('agentConnections');
  const open = target !== null;

  const connectors = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract('config'),
    enabled: open,
  });
  const actions = useMemo(
    () => connectors.data?.connectors.find((c) => c.slug === target?.slug)?.actions ?? [],
    [connectors.data, target?.slug],
  );
  const current = useQuery({
    queryKey: ['connector-policies', projectId, target?.slug, target?.policySet ?? 'base', 'customize'],
    queryFn: () => loadSet(target!.slug, target!.policySet),
    enabled: open && target?.policySet != null,
  });
  // The base rules decide which tools the workspace locks, for a new account too.
  const base = useQuery({
    queryKey: ['connector-policies', projectId, target?.slug, 'base', 'customize'],
    queryFn: () => loadSet(target!.slug, null),
    enabled: open,
  });

  const locked = useMemo(() => {
    const out = new Map<string, 'blocked' | 'always_asks'>();
    for (const e of base.data?.effective ?? []) {
      if (e.always_asks) out.set(e.path, 'always_asks');
      else if (e.source === 'project' && e.action === 'block') out.set(e.path, 'blocked');
    }
    return out;
  }, [base.data]);

  const titleOf = (action: ConnectorAction) => humanizeToolName(action.name || action.path);

  const groups: Group[] = useMemo(() => {
    const read = actions.filter((a) => (a.likely_risk ?? a.risk) === 'read');
    const rest = actions.filter((a) => (a.likely_risk ?? a.risk) !== 'read');
    return [
      { key: 'read', title: t('groupReadOnly'), actions: read },
      { key: 'rest', title: t('groupAdditional'), actions: rest },
    ].filter((g) => g.actions.length > 0);
  }, [actions, t]);

  // The picks: seeded once per opening from the current set, else Read access.
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const [seededFor, setSeededFor] = useState<string | null>(null);
  const seedKey = open ? `${target!.slug}:${target!.account ?? ''}:${target!.policySet ?? ''}` : null;
  const ready = open && actions.length > 0 && (target?.policySet == null || current.isSuccess || current.isError);
  if (seedKey !== seededFor) {
    setSeededFor(seedKey);
    setPicked(null);
  }
  if (ready && picked === null) {
    const fromSet = current.data ? allowedTools(current.data.policies) : null;
    const seed =
      fromSet === 'all'
        ? new Set(actions.map((a) => a.path))
        : fromSet ?? new Set(actions.filter((a) => (a.likely_risk ?? a.risk) === 'read').map((a) => a.path));
    setPicked(seed);
  }

  const [saving, setSaving] = useState(false);
  const free = (a: ConnectorAction) => !locked.has(a.path);
  const toggle = (paths: string[], on: boolean) =>
    setPicked((prev) => {
      const next = new Set(prev ?? []);
      for (const p of paths) {
        if (on) next.add(p);
        else next.delete(p);
      }
      return next;
    });

  // An account named after its connector is named once.
  const title = !target
    ? ''
    : target.account === target.connectorName
      ? t('customizeTitleOne', { agent: agentLabel, connector: target.connectorName })
      : t('customizeTitle', { agent: agentLabel, account: target.account, connector: target.connectorName });

  return (
    <Modal open={open} onOpenChange={(next) => (!saving ? onOpenChange(next) : undefined)}>
      <ModalContent className="lg:max-w-4xl">
        <ModalHeader>
          <ModalTitle className="text-pretty">{title}</ModalTitle>
          <ModalDescription>{t('customizeDescription')}</ModalDescription>
        </ModalHeader>
        <ModalBody className="max-h-[65vh] overflow-y-auto">
          {!picked ? (
            <div className="grid gap-4 lg:grid-cols-2">
              {[0, 1].map((i) => (
                <Skeleton key={i} className="h-64 rounded-lg" />
              ))}
            </div>
          ) : (
            <div className="grid items-start gap-4 lg:grid-cols-2" data-testid="customize-tools">
              {groups.map((group) => (
                <ToolGroup
                  key={group.key}
                  group={group}
                  picked={picked}
                  locked={locked}
                  titleOf={titleOf}
                  onToggle={toggle}
                  free={free}
                />
              ))}
            </div>
          )}
        </ModalBody>
        <ModalFooter>
          <Button variant="outline-ghost" onClick={() => onOpenChange(false)} disabled={saving}>
            {t('cancel')}
          </Button>
          <Button
            disabled={!picked || saving}
            onClick={async () => {
              setSaving(true);
              try {
                await onApply([...(picked ?? [])].filter((p) => !locked.has(p)));
                onOpenChange(false);
              } finally {
                setSaving(false);
              }
            }}
          >
            {saving ? <Loading className="size-4 shrink-0" /> : null}
            {t('usePermissions')}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}

function ToolGroup({
  group,
  picked,
  locked,
  titleOf,
  onToggle,
  free,
}: {
  group: Group;
  picked: Set<string>;
  locked: Map<string, 'blocked' | 'always_asks'>;
  titleOf: (action: ConnectorAction) => string;
  onToggle: (paths: string[], on: boolean) => void;
  free: (action: ConnectorAction) => boolean;
}) {
  const t = useTranslations('agentConnections');
  const [open, setOpen] = useState(true);
  const settable = group.actions.filter(free);
  const on = settable.filter((a) => picked.has(a.path)).length;
  return (
    <section className="overflow-hidden rounded-lg border" data-testid={`tool-group-${group.key}`}>
      <div className="bg-muted/50 flex items-center gap-3 px-4 py-2.5">
        <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="truncate text-sm font-medium">{group.title}</span>
          <span className="text-muted-foreground ml-auto shrink-0 text-xs tabular-nums">
            {t('allowedOf', { on, total: settable.length })}
          </span>
          <CaretDownIcon className={`text-muted-foreground size-3.5 shrink-0 transition-transform ${open ? '' : '-rotate-90'}`} />
        </button>
        <Switch
          aria-label={t('allowAllIn', { group: group.title })}
          checked={settable.length > 0 && on === settable.length}
          disabled={settable.length === 0}
          onCheckedChange={(next) => onToggle(settable.map((a) => a.path), next)}
        />
      </div>
      {open ? (
        <ul className="divide-y">
          {group.actions.map((action) => {
            const lock = locked.get(action.path);
            return (
              <li key={action.path} className="flex items-center gap-3 px-4 py-2">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">{titleOf(action)}</span>
                  {lock ? (
                    <span className="text-muted-foreground block text-xs">{t(lock === 'blocked' ? 'lockedBlocked' : 'lockedAlwaysAsks')}</span>
                  ) : null}
                </span>
                <Switch
                  aria-label={titleOf(action)}
                  checked={!lock && picked.has(action.path)}
                  disabled={Boolean(lock)}
                  onCheckedChange={(next) => onToggle([action.path], next)}
                />
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
