'use client';

import { isMyKortixAgentName, MY_KORTIX_DISPLAY_NAME } from '@kortix/shared';
import { getProject, primaryAgents, type ProjectConfigSummary } from '@kortix/sdk';
import { contract, qk, useProjectConfig } from '@kortix/sdk/react';
import { GitPullRequestIcon, MagnifyingGlassIcon, PlusIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useMemo, type ReactNode } from 'react';

import { useTranslations } from '../../../i18n';
import { SidebarGlyph as PanelLeft } from '../../../icons/sidebar-toggle';
import { AgentMark, agentDisplayName } from '../../../internal/components/agent-mark';
import { useReviewNeedsYouCount } from '../../../internal/hooks/use-review-session-summary';
import { useOpenNewAgent } from '../../../internal/layout/project-capability-nav';
import { useCapabilityAccess } from '../../../internal/layout/project-settings-nav';
import { reviewHref } from '../../../internal/lib/capability-tab-routes';
import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';
import { useProjectCan } from '../../../internal/lib/use-project-can';
import { cn } from '../../../lib/utils';
import { Button } from '../../../primitives/button';
import Hint from '../../../primitives/hint';
import { Kbd, KbdGroup } from '../../../primitives/kbd';
import { KortixLogo } from '../../../primitives/kortix-logo';
import { useSidebar } from '../../../primitives/sidebar';
import { useUiPathname } from '../../../providers/ui-provider';
import { RailButton } from '../project-rail';
import { PROJECT_PLACE, samePlace, type RailPlace } from './place';

const isMac = typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/.test(navigator.platform);
const modSymbol = isMac ? '⌘' : 'Ctrl';

type ConfigAgent = ProjectConfigSummary['agents'][number];

/**
 * The agents on the rail: My Kortix first, then the `primary: true` agents
 * and the project default, in kortix.yaml order. Every other agent is one
 * search away in the composer.
 */
export function railAgents(config: Pick<ProjectConfigSummary, 'agents' | 'default_agent'> | undefined): ConfigAgent[] {
  if (!config) return [];
  const shown = primaryAgents(config.agents ?? [], { include: [config.default_agent] });
  const mine = shown.filter((agent) => isMyKortixAgentName(agent.name));
  return [...mine, ...shown.filter((agent) => !isMyKortixAgentName(agent.name))];
}

/**
 * The agent rail (`agent_rail`, desktop): the places of a project. Top: the
 * project (shared pages and Customize), then My Kortix and the primary agents,
 * then New agent. Bottom: Search, Review with its count, Help and the panel
 * toggle. A click picks the place the panel shows; an agent also opens its
 * new-session composer. Collapsed, a hover peeks the panel on that place.
 */
export function AgentRail({
  projectId,
  place,
  onPick,
  onOpenSearch,
  help,
  onPeek,
}: {
  projectId: string;
  place: RailPlace;
  /** A click: the panel shows `next`; an agent also opens its composer. */
  onPick: (next: RailPlace) => void;
  /** Collapsed panel: a hover shows the panel on this place. */
  onPeek: (next: RailPlace) => void;
  onOpenSearch?: () => void;
  help?: ReactNode;
}) {
  const t = useTranslations('sidebar');
  const tRail = useTranslations('sidebar.agentRail');
  const tTabs = useTranslations('agentEditor.tabs');
  const { state, toggleSidebar, peekEnter, peekLeave } = useSidebar();
  const collapsed = state === 'collapsed';
  const pathname = useUiPathname();
  const config = useProjectConfig(projectId);
  const agents = useMemo(() => railAgents(config), [config]);
  const { data: project } = useQuery({
    queryKey: qk.project.summary(projectId),
    queryFn: () => getProject(projectId),
    ...contract('config'),
  });
  const projectName = project?.name ?? '';

  const access = useCapabilityAccess(projectId);
  const reviewPage = access.settled && access.tabs.includes('review') ? reviewHref(projectId) : null;
  const reviewCount = useReviewNeedsYouCount(projectId);
  const openNewAgent = useOpenNewAgent();
  const canCreate = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_AGENT_WRITE).allowed === true;

  const hover = (next: RailPlace) =>
    collapsed
      ? {
          onPointerEnter: () => {
            onPeek(next);
            peekEnter();
          },
          onPointerLeave: peekLeave,
        }
      : {};

  return (
    <nav aria-label={tRail('navigation')} className="flex h-full w-full flex-col items-center gap-1 py-2">
      {/* The desktop app's window controls sit in the top-left band (0 on the web): the rail starts below it. */}
      <div aria-hidden className="h-(--kx-titlebar-inset) shrink-0" />
      <PlaceButton
        label={projectName ? tRail('projectHint', { name: projectName }) : tRail('project')}
        current={samePlace(place, PROJECT_PLACE)}
        onClick={() => onPick(PROJECT_PLACE)}
        {...hover(PROJECT_PLACE)}
      >
        <span className="bg-primary text-primary-foreground flex size-7 items-center justify-center rounded-md text-xs font-medium">
          {(projectName.trim()[0] ?? '·').toUpperCase()}
        </span>
      </PlaceButton>
      <div aria-hidden className="bg-sidebar-border my-1 h-px w-6 shrink-0" />
      {agents.map((agent) => {
        const next: RailPlace = { kind: 'agent', name: agent.name };
        const mine = isMyKortixAgentName(agent.name);
        const label = mine ? MY_KORTIX_DISPLAY_NAME : agentDisplayName(agent.name, agent.title);
        return (
          <PlaceButton
            key={agent.name}
            label={label}
            current={samePlace(place, next)}
            onClick={() => onPick(next)}
            {...hover(next)}
          >
            {mine ? (
              <span className="bg-sidebar-accent text-foreground flex size-7 items-center justify-center rounded-md">
                <KortixLogo variant="icon" size={14} />
              </span>
            ) : (
              <AgentMark slug={agent.name} size={21} tile={28} />
            )}
          </PlaceButton>
        );
      })}
      {openNewAgent && canCreate && access.settled && access.tabs.includes('agent') ? (
        <RailButton label={tTabs('newAgent')} onClick={openNewAgent}>
          <PlusIcon />
        </RailButton>
      ) : null}

      <div className="mt-auto flex flex-col items-center gap-1">
        {onOpenSearch ? (
          <RailButton
            label={
              <span className="flex items-center gap-1.5">
                {t('search')}
                <KbdGroup>
                  <Kbd className="font-mono">{modSymbol}</Kbd>
                  <Kbd className="font-mono">K</Kbd>
                </KbdGroup>
              </span>
            }
            ariaLabel={t('search')}
            onClick={onOpenSearch}
          >
            <MagnifyingGlassIcon />
          </RailButton>
        ) : null}
        {reviewPage ? (
          <span className="relative flex">
            <RailButton
              label={reviewCount > 0 ? tRail('reviewCount', { count: reviewCount }) : t('spaces.review')}
              href={reviewPage}
              current={!!pathname?.startsWith(reviewPage.split('?')[0]!)}
            >
              <GitPullRequestIcon />
            </RailButton>
            {/* Something waits on the person: a dot on the corner; the count is in the hint and the name. */}
            {reviewCount > 0 ? (
              <span aria-hidden className="bg-kortix-yellow ring-sidebar pointer-events-none absolute top-1 right-1 size-2 rounded-full ring-2" />
            ) : null}
          </span>
        ) : null}
        {/* The help menu brings its own trigger: sized here to match the rail. */}
        {help ? <div className="[&_button]:size-8 [&_button]:rounded-md [&_svg]:size-4.5!">{help}</div> : null}
        <RailButton
          label={
            <span className="flex items-center gap-1.5">
              {collapsed ? t('pin') : t('collapse')}
              <KbdGroup>
                <Kbd className="font-mono">{modSymbol}</Kbd>
                <Kbd className="font-mono">B</Kbd>
              </KbdGroup>
            </span>
          }
          ariaLabel={collapsed ? t('pin') : t('collapse')}
          onClick={toggleSidebar}
        >
          <PanelLeft className="cn-rtl-flip" />
        </RailButton>
      </div>
    </nav>
  );
}

/**
 * One place on the rail: its tile on a `size-9` button, its name in a hint on
 * the right. The current place has the accent ring; hover only lightens.
 */
function PlaceButton({
  label,
  current,
  onClick,
  onPointerEnter,
  onPointerLeave,
  children,
}: {
  label: string;
  current: boolean;
  onClick: () => void;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
  children: ReactNode;
}) {
  return (
    <Hint side="right" alignOffset={0} label={label}>
      <Button
        type="button"
        variant="ghost"
        aria-label={label}
        aria-current={current ? 'page' : undefined}
        onClick={onClick}
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
        className={cn(
          'size-9 shrink-0 rounded-lg p-0 opacity-80 hover:opacity-100',
          current && 'bg-sidebar-accent opacity-100',
        )}
      >
        {children}
      </Button>
    </Hint>
  );
}
