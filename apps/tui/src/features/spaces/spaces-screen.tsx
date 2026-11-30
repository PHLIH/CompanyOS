/**
 * The Spaces screen: the project's channels and the caller's DMs (SPEC §5).
 *
 * This file is the data half. Spaces are `useProjectSpaces`. A channel stores
 * its own messages (channels v2) and no session is filed into a space, so an
 * open space lists no threads here: Enter on "new" opens the space in the web
 * app, and an agent posts with `kortix messages send`.
 *
 * Gated on the project's `chat` flag, as the web is.
 */

import type { ProjectSession, ProjectSpace } from '@kortix/sdk';
import { useFeatureFlag, useProjectSpaces } from '@kortix/sdk/react';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { openUrl } from '../../lib/open-url.ts';
import { theme } from '../../theme.ts';
import { Spinner, useScreenAction } from '../../ui/index.ts';
import type { ScreenProps } from '../../screens.tsx';
import { type SpaceRow, SpacesView, type ThreadRow } from './spaces-view.tsx';

export type SpacesScreenProps = Pick<
  ScreenProps,
  'projectId' | 'focused' | 'width' | 'height' | 'webBaseUrl' | 'onBack' | 'onOpenSession' | 'onToast'
> & {
  /** Test seam for opening a space's web page. Defaults to `lib/open-url.ts`. */
  openUrlImpl?: (url: string) => Promise<unknown>;
};

const CLOCK_TICK_MS = 30_000;

function errorText(error: unknown): string {
  const status = (error as { status?: unknown } | null)?.status;
  const message =
    error instanceof Error && error.message
      ? error.message
      : typeof error === 'string' && error
        ? error
        : 'Unknown error';
  return typeof status === 'number' ? `HTTP ${status}: ${message}` : message;
}

function epochMs(iso: string | null | undefined): number {
  if (!iso) return Number.NaN;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? Number.NaN : parsed;
}

export function spaceRow(space: ProjectSpace): SpaceRow {
  const dm = space.kind === 'dm';
  return {
    id: space.space_id,
    kind: space.kind,
    label: dm ? `@ ${space.dm_agent_name ?? space.name}` : `# ${space.slug ?? space.name}`,
    description: dm ? '' : (space.description ?? ''),
    badge: space.visibility === 'private' ? 'private' : '',
    updatedMs: epochMs(space.updated_at),
  };
}

/** A thread's title: the session name, else its first prompt, else a placeholder. */
export function threadTitle(session: ProjectSession): string {
  const named = session.custom_name || session.name;
  if (named) return named;
  const prompt = (session.first_prompt ?? '').split('\n')[0]?.trim();
  return prompt || 'Untitled thread';
}

export function threadRow(session: ProjectSession): ThreadRow {
  return {
    id: session.session_id,
    title: threadTitle(session),
    replies: session.reply_count ?? null,
    status: session.status,
    updatedMs: epochMs(session.updated_at),
  };
}

/** The web route of a space: `/c/<slug>` for a channel, `/dm/<agent>` for a DM. */
export function spaceWebUrl(
  webBaseUrl: string,
  projectId: string,
  space: Pick<ProjectSpace, 'kind' | 'slug' | 'dm_agent_name'>,
): string {
  const base = `${webBaseUrl.replace(/\/+$/, '')}/workspaces/${projectId}`;
  if (space.kind === 'dm') return `${base}/dm/${encodeURIComponent(space.dm_agent_name ?? '')}`;
  return `${base}/c/${encodeURIComponent(space.slug ?? '')}`;
}

export function SpacesScreen({
  projectId,
  focused,
  width,
  height,
  webBaseUrl,
  onBack,
  onOpenSession,
  onToast,
  openUrlImpl = openUrl,
}: SpacesScreenProps) {
  const [, setOpenSpaceId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const { busy, refresh } = useScreenAction(onToast);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const flag = useFeatureFlag(projectId, 'chat');
  const spacesQuery = useProjectSpaces(projectId, { enabled: flag.enabled });

  const spaces = useMemo(() => (spacesQuery.data ?? []).map(spaceRow), [spacesQuery.data]);
  const threads: ThreadRow[] = [];

  const raw = useMemo(
    () => new Map((spacesQuery.data ?? []).map((space) => [space.space_id, space])),
    [spacesQuery.data],
  );

  const openBrowser = useCallback(
    (row: SpaceRow) => {
      const space = raw.get(row.id);
      if (!projectId || !space) return;
      const url = spaceWebUrl(webBaseUrl, projectId, space);
      void openUrlImpl(url)
        .then(() => onToast(`Opened ${url}`))
        .catch((error: unknown) => onToast(errorText(error), 'error'));
    },
    [raw, projectId, webBaseUrl, openUrlImpl, onToast],
  );

  // A channel's messages live in the channel, not in sessions: a new message is written in the web app.
  const newThread = openBrowser;

  const onRefresh = useCallback(() => {
    refresh('refreshing…', () => spacesQuery.refetch());
  }, [refresh, spacesQuery.refetch]);

  if (!projectId) return <text fg={theme.faint}>No workspace open. Type /workspaces to pick one.</text>;
  if (flag.isLoading) return <Spinner label="checking Spaces" />;
  if (!flag.enabled) {
    return (
      <text fg={theme.faint}>
        Spaces are off: the workspace's Chat feature (chat) is not enabled.
      </text>
    );
  }

  return (
    <SpacesView
      spaces={spaces}
      threads={threads}
      focused={focused}
      width={width}
      height={height}
      now={now}
      loading={spacesQuery.isLoading}
      threadsLoading={false}
      errorMessage={spacesQuery.isError ? errorText(spacesQuery.error) : null}
      threadsError={null}
      busyMessage={busy}
      onOpenSpace={setOpenSpaceId}
      onOpenThread={onOpenSession}
      onNewThread={newThread}
      onOpenBrowser={openBrowser}
      onRefresh={onRefresh}
      onBack={onBack}
    />
  );
}
