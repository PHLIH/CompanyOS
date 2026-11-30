'use client';

/**
 * Add connector opened from an agent's page: every way in comes back to that
 * page with the new connector turned on for the agent (`?grant=<slug>`),
 * instead of ending on the connector's own page.
 */

import { createContext, useContext } from 'react';

import { agentHref } from '../../internal/lib/capability-tab-routes';
import { agentLocationHref } from '../agents/agent-tabs';

export interface AddForAgent {
  /** The agent's display name. */
  agent: string;
  /** Its name in kortix.yaml: which agent a new account is shared with. */
  agentName: string;
  /** The agent's Connectors page, with this connector to turn on: where a sign-in returns. */
  href: (slug: string) => string;
  /** Turn the connector on in place, on the page that opened the dialog. */
  turnOn: (slug: string) => void;
  /** The agent has this connector on (unsaved edits included). */
  isOn: (slug: string) => boolean;
}

export const AddForAgentContext = createContext<AddForAgent | null>(null);

export function useAddForAgent(): AddForAgent | null {
  return useContext(AddForAgentContext);
}

/** An agent's Connectors page with one connector to turn on. */
export function agentGrantHref(projectId: string, agent: string, slug: string): string {
  return `${agentLocationHref(agentHref(projectId, agent), 'access', 'connectors')}&grant=${encodeURIComponent(slug)}`;
}
