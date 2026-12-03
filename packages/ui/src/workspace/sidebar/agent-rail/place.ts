import { MY_KORTIX_AGENT_NAME } from '@kortix/shared';

import {
  ACCESS_VIEWS,
  AGENT_TABS,
  RUNTIME_VIEWS,
  agentLocationHref,
  railKeyOf,
  resolveAgentLocation,
  type AgentRailKey,
  type AgentTab,
} from '../../../customize/agents/agent-tabs';
import type { AgentConfigSectionKey } from '../../../customize/sections/view/agent-editor';

/**
 * Where the agent rail (`agent_rail`) is: the project (its shared pages and
 * all of Customize) or one agent (its sessions and its own Customize pages).
 */
export type RailPlace = { kind: 'project' } | { kind: 'agent'; name: string };

export const PROJECT_PLACE: RailPlace = { kind: 'project' };
export const MY_KORTIX_PLACE: RailPlace = { kind: 'agent', name: MY_KORTIX_AGENT_NAME };

export function samePlace(a: RailPlace | null | undefined, b: RailPlace | null | undefined): boolean {
  if (!a || !b) return a === b;
  return a.kind === b.kind && (a.kind === 'project' || a.name === (b as { name: string }).name);
}

/** Project pages: shared things and settings, not one agent's. */
const PROJECT_SEGMENTS = new Set([
  'admin',
  'sessions',
  'review',
  'drive',
  'files',
  'apps',
  'artifacts',
  'goals',
  'calendar',
  'memory',
  'members',
  'spaces',
  'space',
  'customize',
]);

/**
 * The place a route belongs to, when the route alone decides it:
 * - an agent's own page (`/admin/agents/<name>`) or its direct messages
 *   (`/dm/<name>`) is that agent;
 * - a session (`/sessions/<id>`) is the session's agent, which the caller
 *   reads: `'session'`;
 * - every other project page (Customize, Review, Drive, Apps, Goals, the
 *   sessions list) is the project;
 * - the project home and an unknown page decide nothing: `null`.
 */
export function routePlace(pathname: string | null | undefined, projectId: string): RailPlace | 'session' | null {
  if (!pathname) return null;
  const marker = `/workspaces/${projectId}/`;
  const at = pathname.indexOf(marker);
  if (at < 0) return null;
  const rest = pathname.slice(at + marker.length).split(/[?#]/)[0]!.split('/').filter(Boolean);
  const [first, second, third] = rest;
  if (!first) return null;
  if (first === 'admin' && second === 'agents' && third) return { kind: 'agent', name: safeDecode(third) };
  if (first === 'dm' && second) return { kind: 'agent', name: safeDecode(second) };
  if (first === 'sessions' && second) return 'session';
  if (PROJECT_SEGMENTS.has(first)) return PROJECT_PLACE;
  return null;
}

/**
 * The place the panel shows. In order: the place the person just picked on
 * the rail, while they are still on the page they picked it on; the route's
 * place (a session's is its agent, once known); the last place; My Kortix.
 */
export function resolvePlace(input: {
  routed: RailPlace | 'session' | null;
  sessionAgent: string | null | undefined;
  chosen: RailPlace | null;
  last: RailPlace | null | undefined;
}): RailPlace {
  if (input.chosen) return input.chosen;
  if (input.routed === 'session') {
    return input.sessionAgent ? { kind: 'agent', name: input.sessionAgent } : (input.last ?? MY_KORTIX_PLACE);
  }
  return input.routed ?? input.last ?? MY_KORTIX_PLACE;
}

/** One row of an agent's Customize fold: an existing tab or view of its page. */
export interface AgentCustomizeRow {
  id: AgentCustomizeRowId;
  tab: AgentTab | 'people';
  view?: AgentConfigSectionKey;
  /** The agent page's rail rows this row stands for: it is current on any of them. */
  covers: readonly AgentRailKey[];
}

export type AgentCustomizeRowId =
  | 'instructions'
  | 'triggers'
  | 'connectors'
  | 'skills'
  | 'files'
  | 'apps'
  | 'subagents'
  | 'people'
  | 'runtime'
  | 'advanced';

/**
 * The agent's Customize fold, in the order a person sets an agent up. Every
 * row opens a tab of the agent page that already exists; the page keeps its
 * own full rail, so the pages without a row here (Commands, Extensions,
 * Secrets, Permissions, Tools, Workspace) stay one click away under Advanced
 * and Connectors.
 */
export const AGENT_CUSTOMIZE_ROWS: readonly AgentCustomizeRow[] = [
  { id: 'instructions', tab: 'overview', covers: ['overview'] },
  { id: 'triggers', tab: 'triggers', covers: ['triggers'] },
  { id: 'connectors', tab: 'access', view: 'connectors', covers: ['connectors', 'secrets', 'actions'] },
  { id: 'skills', tab: 'access', view: 'skills', covers: ['skills'] },
  { id: 'files', tab: 'access', view: 'drives', covers: ['drives'] },
  { id: 'apps', tab: 'access', view: 'apps', covers: ['apps'] },
  { id: 'subagents', tab: 'access', view: 'subagents', covers: ['subagents'] },
  { id: 'people', tab: 'people', covers: [] },
  { id: 'runtime', tab: 'runtime', view: 'model', covers: ['model', 'workspace'] },
  { id: 'advanced', tab: 'basics', covers: ['basics', 'commands', 'extensions', 'tools'] },
];

/** The href of one fold row, on the agent page at `agentPath` (`agentHref`). */
export function agentCustomizeRowHref(agentPath: string, row: AgentCustomizeRow): string {
  // People is a retired tab: its link opens the agent page's Share dialog.
  if (row.tab === 'people') return `${agentPath}?tab=people`;
  return agentLocationHref(agentPath, row.tab, row.view ?? null);
}

/** The fold row that is current on the agent page at `search`, or null. */
export function currentAgentCustomizeRow(search: string | URLSearchParams | null | undefined): AgentCustomizeRowId | null {
  const params = typeof search === 'string' || !search ? new URLSearchParams(search ?? '') : search;
  const location = resolveAgentLocation(
    { tab: params.get('tab'), view: params.get('view'), section: params.get('section') },
    AGENT_TABS,
    [...ACCESS_VIEWS, ...RUNTIME_VIEWS] as AgentConfigSectionKey[],
  );
  if (location.open === 'share') return 'people';
  const key = railKeyOf(location);
  return AGENT_CUSTOMIZE_ROWS.find((row) => row.covers.includes(key))?.id ?? null;
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}
