'use client';

/**
 * The access an agent has to one account: the workspace's rules, Read access,
 * Full access, or its own rules (Customize…: Allow, Ask or Block per tool). To
 * give an account it is a split button ("+ Read access" and a menu); for a
 * given account it is a menu that names the current level.
 */

import { CaretDownIcon, CheckIcon, PlusIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { ButtonGroup } from '../../primitives/button-group';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../../primitives/dropdown-menu';
import { humanizeToolName } from '../connectors/tools/tool-groups';
import type { AccessLevel } from './access-level';

type Preset = Exclude<AccessLevel, 'custom'> | 'base';

function LevelItems({ value, onPick, onCustomize }: { value: AccessLevel | 'base' | null; onPick: (level: Preset) => void; onCustomize: () => void }) {
  const t = useTranslations('agentConnections');
  return (
    <>
      <DropdownMenuItem onSelect={() => onPick('base')}>
        <span className="flex-1">{t('workspaceRules')}</span>
        {value === 'base' ? <CheckIcon className="size-4 shrink-0" /> : null}
      </DropdownMenuItem>
      {(['read', 'full'] as const).map((level) => (
        <DropdownMenuItem key={level} onSelect={() => onPick(level)}>
          <span className="flex-1">{t(level === 'read' ? 'readAccess' : 'fullAccess')}</span>
          {value === level ? <CheckIcon className="size-4 shrink-0" /> : null}
        </DropdownMenuItem>
      ))}
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={onCustomize}>
        <span className="flex-1">{t('customize')}</span>
        {value === 'custom' ? <CheckIcon className="size-4 shrink-0" /> : null}
      </DropdownMenuItem>
    </>
  );
}

/** "+ Read access ▾": gives the account at once, or at the level picked. */
export function GiveAccessButton({
  label,
  onPick,
  onCustomize,
  disabled,
}: {
  /** The account, for the accessible name. */
  label: string;
  onPick: (level: Preset) => void;
  onCustomize: () => void;
  disabled?: boolean;
}) {
  const t = useTranslations('agentConnections');
  return (
    <ButtonGroup>
      <Button variant="outline" size="sm" disabled={disabled} onClick={() => onPick('read')} aria-label={t('giveReadAccess', { account: label })}>
        <PlusIcon className="size-3.5 shrink-0" />
        {t('readAccess')}
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="icon-sm" disabled={disabled} aria-label={t('moreLevels', { account: label })}>
            <CaretDownIcon className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-44">
          <LevelItems value={null} onPick={onPick} onCustomize={onCustomize} />
        </DropdownMenuContent>
      </DropdownMenu>
    </ButtonGroup>
  );
}

/** The level of a given account, as a menu that changes it. */
export function AccessLevelMenu({
  value,
  ruleSet,
  label,
  onPick,
  onCustomize,
  disabled,
}: {
  value: AccessLevel | null;
  /** A rule set that is not a level (named by hand in kortix.yaml): shown by its name. */
  ruleSet?: string | null;
  /** The account, for the accessible name. */
  label: string;
  onPick: (level: Preset) => void;
  onCustomize: () => void;
  disabled?: boolean;
}) {
  const t = useTranslations('agentConnections');
  const current =
    value === 'read'
      ? t('readAccess')
      : value === 'full'
        ? t('fullAccess')
        : value === 'custom'
          ? t('ownRules')
          : ruleSet
            ? humanizeToolName(ruleSet)
            : t('workspaceRules');
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" disabled={disabled} aria-label={t('accessFor', { account: label, level: current })} className="text-muted-foreground hover:text-foreground">
          {current}
          <CaretDownIcon className="size-3.5 shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        <LevelItems value={value ?? (ruleSet ? null : 'base')} onPick={onPick} onCustomize={onCustomize} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
