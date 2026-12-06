'use client';

/**
 * Header chip for the person's own computer in their private session
 * (`useSessionComputer`, the daemon's `GET /kortix/computer`).
 *
 * - Linked: the computer's name with an online dot. The popover says what the
 *   computer allows and that its own paths (`/Users/…`) work here.
 * - Not linked, nothing in the way: a muted glyph. The link opens on demand;
 *   "Connect now" asks for it at once.
 * - Unavailable: the glyph, and the popover names the reason and its one fix.
 * - Hidden while the daemon has not answered, and for a daemon older than the
 *   computer link (it answers 404).
 *
 * The header mounts it only for a session that is private to the viewer: a
 * shared session, a trigger run or a channel run never reaches a computer.
 */

import { LaptopIcon } from '@phosphor-icons/react';
import type { SessionComputerStatus, SessionComputerUnavailableReason } from '@kortix/sdk';
import { useSessionComputer } from '@kortix/sdk/react';
import { useState } from 'react';

import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import Loading from '../../primitives/loading';
import { Popover, PopoverContent, PopoverTrigger } from '../../primitives/popover';
import { errorToast } from '../../primitives/toast';
import { useLocale, useTranslations } from '../../i18n';
import { useSettingsPanelStore } from '../../internal/stores/settings-panel-store';
import { ComputerConnectModal, ComputerStateDot } from '../../internal/tunnel/computer-connect';
import { cn } from '../../lib/utils';

export type SessionComputerChipState = 'hidden' | 'linked' | 'idle' | 'unavailable';

/** What the chip shows for a status. */
export function sessionComputerChipState(
  status: SessionComputerStatus | null | undefined,
): SessionComputerChipState {
  if (!status) return 'hidden';
  if (status.linked) return 'linked';
  return status.unavailable ? 'unavailable' : 'idle';
}

/** The one fix for a reason: open a dialog, ask for the link again, or nothing to do. */
export type SessionComputerFix = 'connect' | 'files' | 'access' | 'retry' | null;

export function sessionComputerFix(reason: SessionComputerUnavailableReason): SessionComputerFix {
  switch (reason) {
    case 'no_computer':
      return 'connect';
    case 'no_file_access':
      return 'files';
    case 'access_off':
      return 'access';
    case 'computer_offline':
      return 'retry';
    default:
      // `not_private`: open it in a private session. `agent_outdated`: update Kortix on the computer.
      return null;
  }
}

/** What the computer allows, as the labels the popover lists. */
function allowedLabels(allows: SessionComputerStatus['allows']) {
  return [
    allows.files ? (allows.write ? 'files' : 'filesReadOnly') : null,
    allows.clipboard ? 'clipboard' : null,
    allows.open ? 'links' : null,
    allows.notify ? 'notifications' : null,
  ].filter((label): label is string => label !== null);
}

/**
 * The popover's body: one status and at most one action. Pure on its props, so
 * a test renders each state from a fixture.
 */
export function SessionComputerDetails({
  status,
  onFix,
  pending = false,
}: {
  status: SessionComputerStatus;
  onFix: (fix: Exclude<SessionComputerFix, null>) => void;
  pending?: boolean;
}) {
  const t = useTranslations('computers.session');
  const locale = useLocale();
  const state = sessionComputerChipState(status);
  const name = status.computer?.name;

  if (state === 'linked') {
    const labels = allowedLabels(status.allows).map((label) => t(`allows.${label}`));
    const list = labels.length > 0 ? new Intl.ListFormat(locale, { type: 'conjunction' }).format(labels) : null;
    const home = status.computer?.home;
    return (
      <div className="space-y-2 text-xs">
        <p className="text-foreground flex items-center gap-2 text-sm font-medium">
          <ComputerStateDot state="online" />
          <span className="min-w-0 truncate">{name}</span>
        </p>
        <p className="text-muted-foreground text-pretty">
          {list ? t('linkedAllows', { list }) : t('linkedNothing')}
        </p>
        {status.allows.files && home ? (
          <p className="text-muted-foreground text-pretty">
            {t.rich('paths', {
              example: () => <code className="text-foreground font-mono">{`${home.replace(/\/+$/, '')}/…`}</code>,
            })}
          </p>
        ) : null}
        {status.mount.state === 'failed' ? (
          <p className="text-muted-foreground text-pretty">{t('mountFailed')}</p>
        ) : null}
      </div>
    );
  }

  const reason = status.unavailable?.reason;
  const fix: SessionComputerFix = reason ? sessionComputerFix(reason) : 'retry';
  return (
    <div className="space-y-3 text-xs">
      <div className="space-y-1">
        <p className="text-foreground text-sm font-medium">{t('title')}</p>
        <p className="text-muted-foreground text-pretty">
          {reason ? t(`reason.${reason}`) : t('idle')}
        </p>
      </div>
      {fix ? (
        <Button size="sm" variant="outline" disabled={pending} onClick={() => onFix(fix)}>
          {pending ? <Loading /> : null}
          {t(`fix.${reason ? fix : 'linkNow'}`)}
        </Button>
      ) : null}
    </div>
  );
}

export function SessionComputerIndicator({
  projectId,
  sessionId,
}: {
  projectId: string;
  sessionId: string;
}) {
  const t = useTranslations('computers.session');
  const computer = useSessionComputer(projectId, sessionId);
  const [open, setOpen] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);
  const state = sessionComputerChipState(computer.status);
  if (state === 'hidden' || !computer.status) return null;

  const fix = (next: Exclude<SessionComputerFix, null>) => {
    if (next === 'connect') {
      setOpen(false);
      setConnectOpen(true);
    } else if (next === 'files' || next === 'access') {
      setOpen(false);
      useSettingsPanelStore.getState().openSettings('computer');
    } else {
      computer.link().catch(() => errorToast(t('linkFailed')));
    }
  };
  const label = state === 'linked' ? t('chipLinked', { name: computer.status.computer?.name ?? '' }) : t('title');

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <Hint side="bottom" sideOffset={4} label={label}>
          <PopoverTrigger asChild>
            {state === 'linked' ? (
              <Button
                variant="ghost"
                size="xs"
                aria-label={label}
                data-testid="session-computer-chip"
                className="max-w-40"
              >
                <ComputerStateDot state="online" />
                <span className="min-w-0 truncate max-md:hidden">{computer.status.computer?.name}</span>
              </Button>
            ) : (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={label}
                data-testid="session-computer-chip"
                className={cn(state === 'idle' ? 'text-muted-foreground' : 'text-foreground')}
              >
                <LaptopIcon className="size-4" />
              </Button>
            )}
          </PopoverTrigger>
        </Hint>
        <PopoverContent align="end" sideOffset={8}>
          <SessionComputerDetails status={computer.status} onFix={fix} pending={computer.isLinking} />
        </PopoverContent>
      </Popover>
      <ComputerConnectModal
        projectId={projectId}
        open={connectOpen}
        onOpenChange={setConnectOpen}
        // The reason on screen is the last answer: a computer that just
        // connected links at once instead of at the next need.
        onConnected={() => void computer.link().catch(() => undefined)}
      />
    </>
  );
}
