/**
 * Where the Events view lives: the Triggers page with `?view=events`, and
 * `&event=<id>` for one open event. Every link to an event (a run row, a
 * session started by an event, a cause or an effect) is built here.
 */

import { uiRoutes } from '../../../lib/routes';

/** The `?view=` value of the Events tab on the Triggers page. */
export const EVENTS_VIEW = 'events';

/** The Triggers page's Events tab, opened at one event when `eventId` is set. Null when the host has no admin route. */
export function workspaceEventHref(projectId: string, eventId?: string | null): string | null {
  const query = new URLSearchParams({ view: EVENTS_VIEW });
  if (eventId) query.set('event', eventId);
  return uiRoutes().admin(projectId, `triggers?${query.toString()}`);
}

/** The Events tab filtered to these type globs: where "no matching event yet" sends a person to look. */
export function workspaceEventsOfTypesHref(projectId: string, types: readonly string[]): string | null {
  const query = new URLSearchParams({ view: EVENTS_VIEW });
  if (types.length > 0) query.set('types', types.join(', '));
  return uiRoutes().admin(projectId, `triggers?${query.toString()}`);
}
