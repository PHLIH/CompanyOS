'use client';

import { ApiError, type ProjectSpace } from '@kortix/sdk';
import { qk, useOpenProjectDm, useProjectSpaceMembers, useProjectSpaces, useUpdateProjectSpace } from '@kortix/sdk/react';
import { isMyKortixAgentName } from '@kortix/shared';
import { CaretDownIcon, HashIcon, LockSimpleIcon } from '@phosphor-icons/react';
import { useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { SidebarToggle } from '../../internal/layout/sidebar-toggle';
import { ProjectScope } from '../../internal/project-scope';
import { cn } from '../../lib/utils';
import { uiRoutes } from '../../lib/routes';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import Hint from '../../primitives/hint';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '../../primitives/resizable';
import { useOptionalSidebar } from '../../primitives/sidebar';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../primitives/tabs';
import { errorToast, successToast } from '../../primitives/toast';
import { UiLink as Link, useUiPathname, useUiRouter, useUiSearchParams } from '../../providers/ui-provider';
import { ActivityPanel } from '../channels/activity-panel';
import { ChannelConversation, DeleteMessageDialog, useComposerCandidates, useMessageActions } from '../channels/channel-conversation';
import { ChannelIntro } from '../channels/channel-intro';
import { useConversation, useThread } from '../channels/channels-data';
import { MentionResolverContext } from '../channels/message-text';
import { directName } from '../channels/model/conversation';
import type { ChannelAuthor, MessageView } from '../channels/model/types';
import { ThreadPanel } from '../channels/thread-panel';
import { useChannelDirectory } from '../channels/use-directory';
import { useLocale } from '../../i18n';
import { CreateChannelDialog } from './create-channel-dialog';
import { SpaceDetailsDialog, type SpaceDetailsTab } from './space-details-dialog';
import { SpaceDetailsPanel } from './space-details-panel';
import { CurrentSpaceContext, parseProfileParam, type Principal, ProfileContext, ProfilePanel, profileParam } from './principal-card';
import { SpaceAvatar } from './space-avatar';
import { spaceDisplayName } from './space-identity';
import { JoinChannelButton } from './space-members';
import { SpaceRosterButton } from './space-roster';
import { agentLabel } from './space-timeline';
import { CHAT_TAB, openTabId } from './space-tab-list';
import { AddTabMenu, type SpaceFile, StoredTabPanel, StoredTabTrigger, useSpaceTabs } from './space-tabs';
import { usePersonalSpaceName } from './use-personal-space-name';

/** The search and filter keys of the stored tabs (Links). */
const TAB_FILTER_PARAMS = ['q', 'status', 'by', 'agent', 'active', 'pinned', 'added'] as const;

/** A channel by slug, the caller's DM with one agent, or a DM between people by its id. */
export type SpaceTarget = { kind: 'channel'; slug: string } | { kind: 'dm'; agentName: string } | { kind: 'direct'; spaceId: string };

export interface SpaceViewProps {
  projectId: string;
  target: SpaceTarget;
  /** Runs first on every send. Throw to refuse it: the composer keeps the draft (apps/web checks billing here). */
  beforeSend?: () => Promise<void>;
  /** A folder tab: the host's Drive folder view. Absent: a folder tab shows its empty state. */
  renderFolder?: (folder: SpaceFolder) => ReactNode;
  /** A file tab: the host's Drive file view. Absent: a file tab shows its empty state. */
  renderFile?: (file: SpaceFile) => ReactNode;
  /** `/chat`: the person's DM with My Kortix. */
  chat?: boolean;
  /** Replaces the composer (a paused agent shows its Resume bar). Absent: the composer. */
  composer?: ReactNode;
  /** Extra buttons at the right of the header. A function gets the details panel's state. */
  headerActions?: ReactNode | ((details: { open: boolean; toggle: () => void }) => ReactNode);
  /** Replaces the details panel's sections, under its name (an agent's settings tabs). */
  detailsBody?: (space: ProjectSpace) => ReactNode;
}

/** What a host's folder view draws for a space. `place` is "#general" or the DM's agent. */
export type { SpaceFile };

export interface SpaceFolder {
  space: ProjectSpace;
  tab: 'files' | 'memory';
  place: string;
  /** A folder tab: the Drive folder path it shows, instead of the space's own folder. */
  path?: string;
  /** A folder tab whose folder is gone: what to show instead (its "Remove tab"). */
  missing?: ReactNode;
}

/** The open thread: its root message id. */
const THREAD_PARAM = 'thread';
/** A message to scroll to and wash. */
const MESSAGE_PARAM = 'message';
/** "View activity": the agent session shown beside the conversation. */
const ACTIVITY_PARAM = 'activity';
/** The Profile panel of a person (`person:<user id>`) or an agent (`agent:<name>`). */
const PROFILE_PARAM = 'profile';
/** The details panel: `1` open, `add` open with "Add members", `people` at People. */
const DETAILS_PARAM = 'details';
/** The open tab. Absent on the conversation. */
const TAB_PARAM = 'tab';
/** Set by the archive action and by the create dialog's "already exists" link: the archived channel's id. */
const ARCHIVED_PARAM = 'archived';
/** `1` when the viewer may not unarchive that channel. */
const ARCHIVED_LOCKED_PARAM = 'locked';
/** How often an open space re-reads its tabs, which an agent may change. */
const SPACE_TABS_POLL_MS = 10_000;

/**
 * A channel or a DM (flag `channels`): the header, the tab row (the
 * conversation, then the space's own tabs), and on the right one panel at a
 * time: a thread, an agent's activity, a profile, or the details.
 */
export function SpaceView(props: SpaceViewProps) {
  return (
    <ProjectScope projectId={props.projectId}>
      {/* Out of flow, the view takes exactly the frame's box, so the composer stays above the fold. */}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <div className="absolute inset-0 flex flex-col">
          <SpaceViewBody {...props} />
        </div>
      </div>
    </ProjectScope>
  );
}

function SpaceViewBody({ projectId, target, beforeSend, renderFolder, renderFile, composer, headerActions, detailsBody }: SpaceViewProps) {
  const t = useTranslations('spaces.view');
  const tc = useTranslations('channels.conversation');
  const router = useUiRouter();
  const pathname = useUiPathname();
  const searchParams = useUiSearchParams();
  const spaces = useProjectSpaces(projectId);
  const queryClient = useQueryClient();
  // An agent edits a space's tabs from its session: read them again while the page is open.
  useEffect(() => {
    const timer = setInterval(() => void queryClient.invalidateQueries({ queryKey: qk.project.spaces(projectId) }), SPACE_TABS_POLL_MS);
    return () => clearInterval(timer);
  }, [projectId, queryClient]);
  const openDm = useOpenProjectDm(projectId);

  const channel =
    target.kind === 'channel' ? spaces.data?.find((space) => space.kind === 'channel' && space.slug === target.slug) : undefined;
  const direct = target.kind === 'direct' ? spaces.data?.find((space) => space.space_id === target.spaceId) : undefined;
  const listedDm = target.kind === 'dm' ? spaces.data?.find((space) => space.kind === 'dm' && space.dm_agent_name === target.agentName) : undefined;
  const openedDm = target.kind === 'dm' && openDm.data?.dm_agent_name === target.agentName ? openDm.data : undefined;
  const space = channel ?? direct ?? listedDm ?? openedDm;

  // A DM the caller never opened does not exist yet: create it once.
  const dmAgent = target.kind === 'dm' ? target.agentName : null;
  const requestedDm = useRef<string | null>(null);
  const { mutate: openDmMutate } = openDm;
  useEffect(() => {
    if (!dmAgent || !spaces.data || listedDm || requestedDm.current === dmAgent) return;
    requestedDm.current = dmAgent;
    openDmMutate(dmAgent);
  }, [dmAgent, spaces.data, listedDm, openDmMutate]);

  const directory = useChannelDirectory(projectId);
  const conversation = useConversation(projectId, space?.space_id, beforeSend);
  const threadId = searchParams.get(THREAD_PARAM);
  const focusId = searchParams.get(MESSAGE_PARAM);
  const activityId = threadId ? null : searchParams.get(ACTIVITY_PARAM);
  const tab = openTabId(space?.tabs ?? [], searchParams.get(TAB_PARAM));

  const setParams = useCallback(
    (change: (params: URLSearchParams) => void, mode: 'push' | 'replace' = 'replace') => {
      const params = new URLSearchParams(searchParams);
      change(params);
      const query = params.toString();
      router[mode](query ? `${pathname}?${query}` : pathname, { scroll: false });
    },
    [pathname, router, searchParams],
  );
  const openRight = useCallback(
    (key: string, value: string) =>
      setParams((params) => {
        for (const other of [THREAD_PARAM, ACTIVITY_PARAM, PROFILE_PARAM, DETAILS_PARAM, MESSAGE_PARAM]) params.delete(other);
        params.set(key, value);
      }, threadId || activityId ? 'replace' : 'push'),
    [setParams, threadId, activityId],
  );
  const closeParam = useCallback((key: string) => setParams((params) => { params.delete(key); if (key === THREAD_PARAM) params.delete(MESSAGE_PARAM); }), [setParams]);
  const openThread = useCallback((message: MessageView) => openRight(THREAD_PARAM, message.threadRootId ?? message.id), [openRight]);
  const viewActivity = useCallback((sessionId: string) => openRight(ACTIVITY_PARAM, sessionId), [openRight]);
  const setTab = useCallback(
    (next: string) =>
      setParams((params) => {
        for (const key of TAB_FILTER_PARAMS) params.delete(key);
        if (next === CHAT_TAB) params.delete(TAB_PARAM);
        else params.set(TAB_PARAM, next);
      }, 'push'),
    [setParams],
  );

  const personalName = usePersonalSpaceName();
  const title = space
    ? target.kind === 'direct'
      ? (directName(conversation.participants.filter((id) => id !== directory.viewerId).map((id) => directory.personName(id) ?? directory.someone)) ?? tc('notesToSelf'))
      : spaceDisplayName(space, personalName)
    : target.kind === 'channel'
      ? target.slug
      : target.kind === 'dm'
        ? isMyKortixAgentName(target.agentName)
          ? personalName
          : agentLabel(target.agentName)
        : '';
  const [details, setDetails] = useState<SpaceDetailsTab | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const detailsParam = searchParams.get(DETAILS_PARAM);
  const profile = threadId || activityId ? null : parseProfileParam(searchParams.get(PROFILE_PARAM));
  const detailsOpen = !!detailsParam && !threadId && !activityId && !profile;
  const openProfile = useCallback((principal: Principal) => {
    const value = profileParam(principal);
    if (value) openRight(PROFILE_PARAM, value);
  }, [openRight]);
  const openAuthor = useCallback(
    (author: ChannelAuthor) => {
      if (author.kind === 'person') openProfile({ kind: 'person', userId: author.id, name: author.name, avatarUrl: author.avatarUrl ?? null });
      else if (author.kind === 'agent') openProfile({ kind: 'agent', name: author.id });
    },
    [openProfile],
  );
  const openDetails = useCallback((mode: '1' | 'add' | 'people' = '1') => openRight(DETAILS_PARAM, mode), [openRight]);
  // Esc closes the open right panel, unless a field, a menu or a dialog takes it.
  const closeRightPanel = threadId
    ? () => closeParam(THREAD_PARAM)
    : activityId
      ? () => closeParam(ACTIVITY_PARAM)
      : profile
        ? () => closeParam(PROFILE_PARAM)
        : detailsOpen
          ? () => closeParam(DETAILS_PARAM)
          : null;
  useEffect(() => {
    if (!closeRightPanel) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const element = event.target as HTMLElement | null;
      if (element?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"]')) return;
      if (document.querySelector('[role="dialog"][data-state="open"], [role="menu"][data-state="open"]')) return;
      event.preventDefault();
      closeRightPanel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [closeRightPanel]);

  const header = (
    <SpaceHeader
      projectId={projectId}
      target={target}
      title={title}
      space={space}
      details={details}
      setDetails={setDetails}
      detailsOpen={detailsOpen}
      onToggleDetails={() => (detailsOpen ? closeParam(DETAILS_PARAM) : openDetails())}
      renameOpen={renameOpen}
      setRenameOpen={setRenameOpen}
      onViewAllMembers={() => openDetails('people')}
      actions={
        typeof headerActions === 'function'
          ? headerActions({ open: detailsOpen, toggle: () => (detailsOpen ? closeParam(DETAILS_PARAM) : openDetails()) })
          : headerActions
      }
    />
  );

  if (!space) {
    let body = null;
    if (spaces.isError && !spaces.data) {
      body = (
        <ErrorState
          size="sm"
          title={t('loadError')}
          action={
            <Button variant="outline" size="sm" onClick={() => spaces.refetch()}>
              {t('retry')}
            </Button>
          }
        />
      );
    } else if (target.kind === 'dm' && openDm.isError) {
      body = (
        <ErrorState
          size="sm"
          title={t('dmFailed')}
          action={
            <Button variant="outline" size="sm" onClick={() => openDm.mutate(target.agentName)} disabled={openDm.isPending}>
              {t('retry')}
            </Button>
          }
        />
      );
    } else if (target.kind !== 'dm' && spaces.data) {
      const archivedId = searchParams.get(ARCHIVED_PARAM);
      const fallback = spaces.data.find((candidate) => candidate.is_default);
      body =
        archivedId && target.kind === 'channel' ? (
          <ArchivedChannel projectId={projectId} slug={target.slug} spaceId={archivedId} canEdit={searchParams.get(ARCHIVED_LOCKED_PARAM) !== '1'} />
        ) : (
          <EmptyState
            size="sm"
            title={t('notFound')}
            description={t('notFoundHint')}
            action={
              fallback?.slug ? (
                <Button asChild variant="outline" size="sm">
                  <Link href={uiRoutes().channel(projectId, fallback.slug)}>{t('openDefault', { name: fallback.slug })}</Link>
                </Button>
              ) : null
            }
          />
        );
    }
    return (
      <div className="bg-background flex min-h-0 flex-1 flex-col overflow-hidden">
        {header}
        <div className="flex min-h-0 flex-1 items-center justify-center px-5 py-8">{body}</div>
      </div>
    );
  }

  const place = space.kind === 'channel' ? `#${space.slug}` : title;
  const rightOpen = !!(threadId || activityId || profile || detailsOpen);
  const activityRun = activityId ? conversation.runs.find((run) => run.sessionId === activityId) : undefined;
  const activityMessage = activityId ? conversation.messages.find((message) => message.sessionId === activityId) : undefined;
  const activityAgent = activityRun?.agentName ?? (activityMessage?.author.kind === 'agent' ? activityMessage.author.id : null);
  return (
    <ProfileContext.Provider value={openProfile}>
      <CurrentSpaceContext.Provider value={space}>
        <ResizablePanelGroup direction="horizontal" autoSaveId="kortix:space-thread-split" className="bg-background min-h-0 flex-1 overflow-hidden">
          <ResizablePanel id="space-timeline" order={1} minSize={35} defaultSize={60} className={cn('flex min-w-0 flex-col', rightOpen && 'max-xl:hidden')}>
            {header}
            <SpaceTabs
              projectId={projectId}
              space={space}
              place={place}
              title={title}
              tab={tab}
              setTab={setTab}
              conversation={conversation}
              directory={directory}
              threadId={threadId}
              focusId={focusId}
              onOpenThread={openThread}
              onViewActivity={viewActivity}
              onOpenAuthor={openAuthor}
              onOpenMembers={() => openDetails('add')}
              renderFolder={renderFolder}
              renderFile={renderFile}
              composer={composer}
            />
          </ResizablePanel>
          {rightOpen ? <ResizableHandle className="w-0 border-l after:absolute after:inset-y-0 after:-left-1.5 after:w-3 max-xl:hidden" /> : null}
          {threadId ? (
            <ResizablePanel id="space-thread" order={2} minSize={25} maxSize={65} defaultSize={40} className="flex min-w-0 flex-col">
              <SpaceThread
                key={threadId}
                projectId={projectId}
                space={space}
                place={place}
                rootId={threadId}
                focusId={focusId}
                conversation={conversation}
                directory={directory}
                onClose={() => closeParam(THREAD_PARAM)}
                onViewActivity={viewActivity}
                onOpenAuthor={openAuthor}
              />
            </ResizablePanel>
          ) : activityId ? (
            <ResizablePanel id="space-activity" order={2} minSize={25} maxSize={65} defaultSize={40} className="flex min-w-0 flex-col">
              <ActivityPanel
                key={activityId}
                projectId={projectId}
                sessionId={activityId}
                agentName={activityAgent}
                agentLabel={activityAgent ? directory.agentName(activityAgent) : null}
                place={place}
                onClose={() => closeParam(ACTIVITY_PARAM)}
              />
            </ResizablePanel>
          ) : profile ? (
            <ResizablePanel id="space-profile" order={2} minSize={25} maxSize={50} defaultSize={30} className="flex min-w-0 flex-col">
              <ProfilePanel key={profileParam(profile)} projectId={projectId} principal={profile} onClose={() => closeParam(PROFILE_PARAM)} />
            </ResizablePanel>
          ) : detailsOpen ? (
            <ResizablePanel id="space-details" order={2} minSize={25} maxSize={50} defaultSize={30} className="flex min-w-0 flex-col">
              <SpaceDetailsPanel
                key={space.space_id}
                projectId={projectId}
                space={space}
                name={title}
                onClose={() => closeParam(DETAILS_PARAM)}
                onRename={space.kind === 'channel' ? () => setRenameOpen(true) : undefined}
                onOpenSettings={space.kind === 'channel' ? () => setDetails('about') : undefined}
                addOnOpen={detailsParam === 'add'}
                body={detailsBody?.(space)}
              />
            </ResizablePanel>
          ) : null}
        </ResizablePanelGroup>
      </CurrentSpaceContext.Provider>
    </ProfileContext.Provider>
  );
}

/**
 * The tab row and its panels: the conversation, then the space's stored tabs
 * in order (`space-tabs.tsx`), then "+" for a person who may edit them.
 */
function SpaceTabs({
  projectId,
  space,
  place,
  title,
  tab,
  setTab,
  conversation,
  directory,
  threadId,
  focusId,
  onOpenThread,
  onViewActivity,
  onOpenAuthor,
  onOpenMembers,
  renderFolder,
  renderFile,
  composer,
}: {
  projectId: string;
  space: ProjectSpace;
  place: string;
  title: string;
  tab: string;
  setTab: (tab: string) => void;
  conversation: ReturnType<typeof useConversation>;
  directory: ReturnType<typeof useChannelDirectory>;
  threadId: string | null;
  focusId: string | null;
  onOpenThread: (message: MessageView) => void;
  onViewActivity: (sessionId: string) => void;
  onOpenAuthor: (author: ChannelAuthor) => void;
  onOpenMembers: () => void;
  renderFolder?: (folder: SpaceFolder) => ReactNode;
  renderFile?: (file: SpaceFile) => ReactNode;
  composer?: ReactNode;
}) {
  const tc = useTranslations('channels.conversation');
  const state = useSpaceTabs(projectId, space);
  const members = useProjectSpaceMembers(projectId, space.kind === 'channel' && !space.is_default ? space.space_id : undefined);
  const memberIds = useMemo(
    () => (space.kind === 'channel' && !space.is_default ? (members.data?.members.map((member) => member.user_id) ?? null) : space.kind === 'direct' ? conversation.participants : null),
    [space, members.data, conversation.participants],
  );
  const agentMembers = useMemo(() => (space.kind === 'dm' && space.dm_agent_name ? [space.dm_agent_name] : (space.agents ?? [])), [space]);
  const candidates = useComposerCandidates(directory, memberIds, agentMembers);
  const update = useUpdateProjectSpace(projectId);
  const [deleting, setDeleting] = useState<MessageView | null>(null);
  const isPrivate = space.visibility === 'private';
  const placeholder =
    space.kind === 'channel' ? tc(isPrivate ? 'placeholderPrivate' : 'placeholderChannel', { name: space.slug ?? space.name }) : tc('placeholderDm', { name: title });
  const intro = (
    <ChannelIntro
      kind={space.kind === 'dm' ? 'dm' : space.kind === 'channel' ? 'channel' : 'direct'}
      name={space.kind === 'channel' ? (space.slug ?? space.name) : title}
      description={space.description}
      isPrivate={isPrivate}
      agentName={space.dm_agent_name}
      onAddAgent={space.kind === 'channel' ? onOpenMembers : undefined}
      onAddPeople={space.kind === 'channel' && !space.is_default ? onOpenMembers : undefined}
    />
  );
  return (
    <Tabs value={tab} onValueChange={setTab} className="min-h-0 flex-1 gap-0">
      <TabsList type="underline" size="sm" className="w-full shrink-0 justify-start gap-4 overflow-x-auto px-5">
        <TabsTrigger value={CHAT_TAB} className="w-fit flex-none">
          {tc('tab')}
        </TabsTrigger>
        {state.tabs.map((stored, index) => (
          <StoredTabTrigger key={stored.id} tab={stored} index={index} active={stored.id === tab} state={state} />
        ))}
        {state.canEdit ? (
          <AddTabMenu
            projectId={projectId}
            space={space}
            state={state}
            onAdded={setTab}
            triggerClassName="-ml-2 text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
          />
        ) : null}
      </TabsList>
      <TabsContent value={CHAT_TAB} className="flex min-h-0 flex-col">
        <ChannelConversation
          spaceId={space.space_id}
          conversation={conversation}
          directory={directory}
          candidates={candidates}
          placeholder={placeholder}
          threadId={threadId}
          focusId={focusId}
          onOpenThread={onOpenThread}
          onViewActivity={onViewActivity}
          onOpenAuthor={onOpenAuthor}
          intro={intro}
          onDelete={setDeleting}
          composerSlot={composer}
          readOnlyReason={space.archived_at ? tc('archived') : null}
          onInviteAgents={
            space.kind === 'channel'
              ? async (names) => {
                  const current = space.agents ?? [];
                  try {
                    await update.mutateAsync({ spaceId: space.space_id, input: { agents: [...current, ...names.filter((name) => !current.includes(name))] } });
                  } catch (error) {
                    errorToast(tc('inviteFailed'));
                    throw error;
                  }
                }
              : undefined
          }
        />
        <DeleteMessageDialog message={deleting} onClose={() => setDeleting(null)} onConfirm={(message) => conversation.remove(message.id)} />
      </TabsContent>
      {state.tabs.map((stored) => (
        <TabsContent key={stored.id} value={stored.id} className="flex min-h-0 flex-col overflow-y-auto">
          <StoredTabPanel projectId={projectId} space={space} tab={stored} place={place} state={state} renderFolder={renderFolder} renderFile={renderFile} />
        </TabsContent>
      ))}
    </Tabs>
  );
}

/** The thread panel of one root message, with its own reads and the conversation's writes. */
function SpaceThread({
  projectId,
  space,
  place,
  rootId,
  focusId,
  conversation,
  directory,
  onClose,
  onViewActivity,
  onOpenAuthor,
}: {
  projectId: string;
  space: ProjectSpace;
  place: string;
  rootId: string;
  focusId: string | null;
  conversation: ReturnType<typeof useConversation>;
  directory: ReturnType<typeof useChannelDirectory>;
  onClose: () => void;
  onViewActivity: (sessionId: string) => void;
  onOpenAuthor: (author: ChannelAuthor) => void;
}) {
  const locale = useLocale();
  const tc = useTranslations('channels.conversation');
  const thread = useThread(projectId, space.space_id, rootId);
  const members = useProjectSpaceMembers(projectId, space.kind === 'channel' && !space.is_default ? space.space_id : undefined);
  const memberIds = useMemo(() => (space.kind === 'channel' && !space.is_default ? (members.data?.members.map((member) => member.user_id) ?? null) : null), [space, members.data]);
  const agentMembers = useMemo(() => (space.kind === 'dm' && space.dm_agent_name ? [space.dm_agent_name] : (space.agents ?? [])), [space]);
  const candidates = useComposerCandidates(directory, memberIds, agentMembers);
  const [deleting, setDeleting] = useState<MessageView | null>(null);
  const actions = useMessageActions(conversation, { viewActivity: onViewActivity, openAuthor: onOpenAuthor, remove: setDeleting });
  const resolver = useMemo(() => ({ name: directory.name, viewerId: directory.viewerId }), [directory.name, directory.viewerId]);
  return (
    <MentionResolverContext.Provider value={resolver}>
      <ThreadPanel
        spaceId={space.space_id}
        place={place}
        root={thread.root}
        replies={thread.replies}
        isLoading={thread.isLoading}
        error={thread.error}
        onRetry={thread.retry}
        newAfterSeq={thread.lastReadSeq}
        viewerId={directory.viewerId}
        locale={locale}
        actions={actions}
        runs={conversation.runs}
        runControls={{ stop: conversation.stopRun, viewActivity: onViewActivity }}
        typing={thread.typing}
        candidates={candidates}
        name={directory.name}
        onSend={async (text, attachments, alsoInChannel) => {
          try {
            await conversation.send({ text, attachments, threadRootId: rootId, alsoInChannel });
          } catch (error) {
            errorToast(tc('sendFailed'));
            throw error;
          }
        }}
        onTyping={thread.typingPing}
        onSaveEdit={(id, text) => conversation.edit(id, text)}
        onRead={(seq) => conversation.markRead(seq, rootId)}
        onClose={onClose}
        canAlsoSend={space.kind === 'channel'}
        focusId={focusId}
      />
      <DeleteMessageDialog message={deleting} onClose={() => setDeleting(null)} onConfirm={(message) => conversation.remove(message.id)} />
    </MentionResolverContext.Provider>
  );
}

/**
 * The header row: the channel's `#` (a lock when private) and name, its
 * description on hover, a caret that opens the details; then its members and
 * agents. A DM shows its agent or its people. Same title-bar classes as
 * `ProjectPageHeader`, so it clears the desktop window controls the same way.
 */
function SpaceHeader({
  projectId,
  target,
  title,
  space,
  details,
  setDetails,
  detailsOpen,
  onToggleDetails,
  renameOpen,
  setRenameOpen,
  onViewAllMembers,
  actions,
}: {
  projectId: string;
  target: SpaceTarget;
  title: string;
  space: ProjectSpace | undefined;
  details: SpaceDetailsTab | null;
  setDetails: (tab: SpaceDetailsTab | null) => void;
  detailsOpen: boolean;
  onToggleDetails: () => void;
  renameOpen: boolean;
  setRenameOpen: (open: boolean) => void;
  onViewAllMembers: () => void;
  actions?: ReactNode;
}) {
  const t = useTranslations('spaces.view');
  const sidebar = useOptionalSidebar();
  const router = useUiRouter();
  const update = useUpdateProjectSpace(projectId);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const channel = target.kind === 'channel' && space ? space : null;
  const members = useProjectSpaceMembers(projectId, channel?.space_id);
  const roster = useMemo(() => {
    const people = (members.data?.members ?? []).map((member) => ({ id: member.user_id, name: member.name, email: null, avatarUrl: member.avatar_url, threads: 0 }));
    return { people, agents: space?.agents ?? [], agentThreads: {} as Record<string, number> };
  }, [space?.agents, members.data]);

  const archive = () => {
    if (!channel) return;
    update.mutate(
      { spaceId: channel.space_id, input: { archived: true } },
      {
        onSuccess: () => {
          setArchiveOpen(false);
          successToast(t('archived'));
          router.replace(`${uiRoutes().channel(projectId, channel.slug ?? title)}?${ARCHIVED_PARAM}=${encodeURIComponent(channel.space_id)}`);
        },
        onError: () => errorToast(t('archiveFailed')),
      },
    );
  };

  const Glyph = channel?.visibility === 'private' ? LockSimpleIcon : HashIcon;
  const nameButton = (
    <Button
      variant="ghost"
      size="sm"
      className="max-w-80 gap-1.5 px-1.5"
      aria-label={t('spaceDetails', { name: title })}
      aria-expanded={detailsOpen}
      disabled={!space}
      onClick={onToggleDetails}
    >
      {target.kind === 'channel' ? (
        <Glyph className="text-muted-foreground size-4 shrink-0" />
      ) : (
        <SpaceAvatar space={space ?? null} personal={target.kind === 'dm' && isMyKortixAgentName(target.agentName)} size="sm" label={title} projectId={projectId} />
      )}
      <span className="truncate text-sm font-medium">{title}</span>
      <CaretDownIcon weight="bold" className="text-muted-foreground size-3 shrink-0" />
    </Button>
  );

  return (
    <div className="kx-titlebar-row kx-capability-titlebar relative flex shrink-0 items-center gap-2 px-2" data-sidebar-collapsed={sidebar?.state === 'collapsed' || undefined}>
      <SidebarToggle />
      <div className="kx-titlebar-tabs flex h-12 min-w-0 flex-1 items-center gap-2">
        <h1 className="flex min-w-0 shrink-0">
          {channel?.description ? (
            <Hint label={channel.description} side="bottom">
              {nameButton}
            </Hint>
          ) : (
            nameButton
          )}
        </h1>
      </div>
      {channel && channel.is_member === false && channel.visibility !== 'private' ? <JoinChannelButton projectId={projectId} space={channel} /> : null}
      {actions}
      {channel && (roster.people.length > 0 || roster.agents.length > 0) ? <SpaceRosterButton projectId={projectId} roster={roster} onViewAll={onViewAllMembers} /> : null}
      {channel ? (
        <>
          <SpaceDetailsDialog
            space={channel}
            tab={details}
            onTabChange={setDetails}
            onOpenChange={(open) => setDetails(open ? 'about' : null)}
            onEdit={() => {
              setDetails(null);
              setRenameOpen(true);
            }}
            onArchive={() => {
              setDetails(null);
              setArchiveOpen(true);
            }}
          />
          <CreateChannelDialog projectId={projectId} open={renameOpen} onOpenChange={setRenameOpen} space={channel} />
          <ConfirmDialog
            open={archiveOpen}
            onOpenChange={setArchiveOpen}
            title={t('archiveTitle', { name: title })}
            description={t('archiveDescription')}
            confirmLabel={t('archive')}
            onConfirm={archive}
            isPending={update.isPending}
          />
        </>
      ) : null}
    </div>
  );
}

/**
 * `/c/<slug>` of an archived channel whose id the link carried. Its creator or a
 * project manager (`canEdit`) may bring it back; anyone else reads who can.
 */
function ArchivedChannel({ projectId, slug, spaceId, canEdit }: { projectId: string; slug: string; spaceId: string; canEdit: boolean }) {
  const t = useTranslations('spaces.view');
  const router = useUiRouter();
  const update = useUpdateProjectSpace(projectId);
  const unarchive = () =>
    update.mutate(
      { spaceId, input: { archived: false } },
      {
        onSuccess: (space) => {
          successToast(t('unarchived'));
          router.replace(uiRoutes().channel(projectId, space.slug ?? slug));
        },
        onError: (err) => errorToast(t(err instanceof ApiError && err.status === 403 ? 'archivedLocked' : 'unarchiveFailed')),
      },
    );
  if (!canEdit) return <EmptyState size="sm" title={t('archivedTitle', { name: slug })} description={t('archivedLocked')} />;
  return (
    <EmptyState
      size="sm"
      title={t('archivedTitle', { name: slug })}
      description={t('archivedHint')}
      action={
        <Button variant="outline" size="sm" onClick={unarchive} disabled={update.isPending} aria-busy={update.isPending || undefined}>
          {t('unarchive')}
        </Button>
      }
    />
  );
}
