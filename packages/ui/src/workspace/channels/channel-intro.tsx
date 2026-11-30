'use client';

import { HashIcon, LockSimpleIcon, RobotIcon, UserPlusIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { AgentMark } from '../../internal/components/agent-mark';

/**
 * The top of a conversation's history (Buzz 0.X intro): the channel's tile
 * and name, one sentence about where you are, and for a channel the two
 * first steps, Add agent and Add people.
 */
export function ChannelIntro({
  kind,
  name,
  description,
  isPrivate,
  agentName,
  onAddAgent,
  onAddPeople,
}: {
  kind: 'channel' | 'dm' | 'direct';
  name: string;
  description?: string | null;
  isPrivate?: boolean;
  /** An agent DM: the agent's face and name. */
  agentName?: string | null;
  onAddAgent?: () => void;
  onAddPeople?: () => void;
}) {
  const t = useTranslations('channels.intro');
  const Glyph = isPrivate ? LockSimpleIcon : HashIcon;
  return (
    <section className="flex flex-col gap-3 px-5 pt-10 pb-4">
      {kind === 'dm' && agentName ? (
        <AgentMark slug={agentName} size={42} tile={56} label={name} className="rounded-xl" />
      ) : kind === 'channel' ? (
        <span className="bg-card flex size-14 items-center justify-center rounded-xl border">
          <Glyph className="text-muted-foreground size-7" />
        </span>
      ) : null}
      <div className="flex flex-col gap-1">
        <h2 className="text-foreground text-xl font-medium">{kind === 'channel' ? `${isPrivate ? '' : '#'}${name}` : name}</h2>
        <p className="text-muted-foreground text-sm">
          {kind === 'channel'
            ? t(isPrivate ? 'privateChannelStart' : 'channelStart', { name })
            : kind === 'dm'
              ? t('agentDmStart', { name })
              : t('directStart', { name })}
          {description ? ` ${description}` : ''}
        </p>
      </div>
      {kind === 'channel' && (onAddAgent || onAddPeople) ? (
        <div className="flex flex-wrap gap-2 pt-1">
          {onAddAgent ? <IntroCard icon={<RobotIcon className="size-5" />} title={t('addAgent')} hint={t('addAgentHint')} onClick={onAddAgent} /> : null}
          {onAddPeople ? <IntroCard icon={<UserPlusIcon className="size-5" />} title={t('addPeople')} hint={t('addPeopleHint')} onClick={onAddPeople} /> : null}
        </div>
      ) : null}
    </section>
  );
}

function IntroCard({ icon, title, hint, onClick }: { icon: ReactNode; title: string; hint: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="bg-card hover:bg-hover flex w-48 flex-col items-start gap-6 rounded-lg border p-3 text-left transition-colors duration-fast"
    >
      <span className="text-muted-foreground">{icon}</span>
      <span className="flex flex-col gap-0.5">
        <span className="text-foreground text-sm font-medium">{title}</span>
        <span className="text-muted-foreground text-xs">{hint}</span>
      </span>
    </button>
  );
}
