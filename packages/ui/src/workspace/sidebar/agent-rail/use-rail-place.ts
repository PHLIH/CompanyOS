'use client';

import { useWorkspaceSession } from '@kortix/sdk/react';
import { useCallback, useEffect } from 'react';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

import { sessionIdFromPath } from '../../../lib/routes';
import { useUiPathname } from '../../../providers/ui-provider';
import { resolvePlace, routePlace, samePlace, type RailPlace } from './place';

interface RailPlaceState {
  /** The last place per project, so the project home opens where the person was. */
  last: Record<string, RailPlace>;
  /** A rail pick, held while the person stays on the page they picked it on. */
  chosen: { projectId: string; at: string; place: RailPlace } | null;
  setLast: (projectId: string, place: RailPlace) => void;
  choose: (projectId: string, at: string, place: RailPlace) => void;
}

const useRailPlaceStore = create<RailPlaceState>()(
  persist(
    (set) => ({
      last: {},
      chosen: null,
      setLast: (projectId, place) =>
        set((state) => (samePlace(state.last[projectId], place) ? state : { last: { ...state.last, [projectId]: place } })),
      choose: (projectId, at, place) => set((state) => ({ chosen: { projectId, at, place }, last: { ...state.last, [projectId]: place } })),
    }),
    {
      name: 'kortix.agent-rail-place',
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({ last: state.last }),
    },
  ),
);

/**
 * The place the agent rail (`agent_rail`) shows, and `choose` for a rail
 * click: the picked place holds until the route moves on, then the route's
 * place (a session's is its agent) takes over and becomes the last place.
 */
export function useRailPlace(projectId: string): { place: RailPlace; choose: (place: RailPlace) => void } {
  const pathname = useUiPathname() ?? '';
  const routed = routePlace(pathname, projectId);
  const sessionId = routed === 'session' ? sessionIdFromPath(pathname, projectId) : null;
  // The session row is already cached by the session page and the sidebar list.
  const { data: session } = useWorkspaceSession(projectId, sessionId ?? undefined, { enabled: !!sessionId });
  const last = useRailPlaceStore((s) => s.last[projectId]);
  const chosenEntry = useRailPlaceStore((s) => s.chosen);
  const chosen = chosenEntry && chosenEntry.projectId === projectId && chosenEntry.at === pathname ? chosenEntry.place : null;
  const place = resolvePlace({ routed, sessionAgent: session?.agent_name ?? null, chosen, last });

  const setLast = useRailPlaceStore((s) => s.setLast);
  useEffect(() => {
    setLast(projectId, place);
  }, [projectId, place, setLast]);

  const choosePlace = useRailPlaceStore((s) => s.choose);
  const choose = useCallback((next: RailPlace) => choosePlace(projectId, pathname, next), [choosePlace, projectId, pathname]);
  return { place, choose };
}
