/**
 * The channel or DM a trigger was set to post its runs to
 * (`project_trigger_runtime.space_id`), before channels v2. A run is never
 * filed into a space now: a create stores no space and ignores `space_id`, and
 * a PATCH may only clear a stored one (`space_id: null`). The stored space
 * still decides who may edit a legacy DM or private-channel trigger and a DM
 * trigger's sharing.
 */
import type { TriggerSessionAccess } from '@kortix/api-contract';
import { projectSpaces, projectTriggerRuntime } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../../shared/db';
import {
  PRIVATE_TRIGGER_SESSION_ACCESS,
  parseTriggerSessionAccess,
  validateTriggerSessionAccessPrincipals,
} from '../trigger-session-access';
import { canSeeSpace, spaceAccessFor } from '../../shared/space-access';

type SpaceRow = typeof projectSpaces.$inferSelect;

export type TriggerSpaceError = {
  status: 400 | 403 | 404;
  body: { error: string; code?: string };
};

/** The caller of a trigger write: `loadProjectForUser`'s result, and `callerKortixSessionId` as `bound`. */
type TriggerCaller = { userId: string; bound: string | null; row: { accountId: string; metadata: unknown } };

/** A channel trigger with no explicit policy: its threads are project-visible, like any channel thread. */
export const PROJECT_TRIGGER_SESSION_ACCESS: TriggerSessionAccess = { mode: 'project', memberIds: [], groupIds: [] };

/**
 * A DM trigger's policy, whatever the caller asked for. Its runs are attributed
 * to the agent's service account, so `private` would hide them from the DM's
 * own member: the thread is shared with that one member instead.
 */
function dmTriggerSessionAccess(space: SpaceRow): TriggerSessionAccess {
  return { mode: 'members', memberIds: [space.dmUserId!], groupIds: [] };
}

/** The space stored on a trigger, archived or not; null when it has none. */
export async function loadTriggerSpace(projectId: string, slug: string): Promise<SpaceRow | null> {
  const [row] = await db
    .select({ space: projectSpaces })
    .from(projectTriggerRuntime)
    .innerJoin(projectSpaces, eq(projectSpaces.spaceId, projectTriggerRuntime.spaceId))
    .where(and(eq(projectTriggerRuntime.projectId, projectId), eq(projectTriggerRuntime.slug, slug)))
    .limit(1);
  return row?.space ?? null;
}

/**
 * A PATCH's space and sharing, from the stored space, the space the body asks
 * for (undefined: none named) and the sharing it saves (null: none). Naming the
 * stored space is no move. A move applies to later runs only; into a channel
 * with no sharing saved, they become project-visible. A DM trigger's runs stay
 * shared with the DM's member only. Only a sharing save outside a DM with no
 * move re-shares earlier threads (`propagate`).
 */
export function decideTriggerSpacePatch(
  stored: SpaceRow | null,
  requested: SpaceRow | null | undefined,
  access: TriggerSessionAccess | null,
): { nextSpace: SpaceRow | null | undefined; space: SpaceRow | null; access: TriggerSessionAccess | null; propagate: boolean } {
  const nextSpace = requested !== undefined && (requested?.spaceId ?? null) !== (stored?.spaceId ?? null) ? requested : undefined;
  const space = nextSpace !== undefined ? nextSpace : stored;
  const propagate = access !== null && nextSpace === undefined && space?.kind !== 'dm';
  if (space?.kind === 'dm' && (access || nextSpace !== undefined)) access = dmTriggerSessionAccess(space);
  else if (nextSpace?.kind === 'channel' && !access) access = PROJECT_TRIGGER_SESSION_ACCESS;
  return { nextSpace, space, access, propagate };
}

/**
 * A DM is one member with one agent: a trigger that posts to it runs that
 * agent, as a DM thread does (`project-sessions.ts` forces `agent_name`).
 */
export function dmAgentMismatch(
  space: { kind: 'channel' | 'dm' | 'direct'; dmAgentName: string | null } | null,
  agent: string,
): { error: string; code: 'agent_mismatch' } | null {
  if (space?.kind !== 'dm' || !space.dmAgentName || agent === space.dmAgentName) return null;
  return {
    error: `A trigger that posts to a DM runs the DM's agent. Set agent to "${space.dmAgentName}".`,
    code: 'agent_mismatch',
  };
}

/** Check a sharing's members and groups belong to the account (400 when not). */
async function checkPrincipals(accountId: string, access: TriggerSessionAccess): Promise<{ error: TriggerSpaceError } | null> {
  const invalid = await validateTriggerSessionAccessPrincipals(accountId, access);
  return invalid ? { error: { status: 400, body: { error: invalid } } } : null;
}

/**
 * A create's sharing when the body names none: a DM's member only (always, see
 * `dmTriggerSessionAccess`), project-visible in a channel, private without a space.
 * Undefined: the body's own `session_access` decides.
 */
export function defaultTriggerCreateAccess(space: SpaceRow | null, sessionAccess: unknown): TriggerSessionAccess | undefined {
  if (space?.kind === 'dm') return dmTriggerSessionAccess(space);
  if (sessionAccess !== undefined) return undefined;
  return space ? PROJECT_TRIGGER_SESSION_ACCESS : PRIVATE_TRIGGER_SESSION_ACCESS;
}

/**
 * A create body's sharing. `space_id` is ignored and no space is stored: a run
 * is never filed into a channel.
 */
export async function resolveTriggerSpaceCreate(
  caller: TriggerCaller,
  body: Record<string, unknown>,
): Promise<{ access: TriggerSessionAccess } | { error: TriggerSpaceError }> {
  let access = defaultTriggerCreateAccess(null, body.session_access);
  if (!access) {
    const parsed = parseTriggerSessionAccess(body.session_access);
    if (!parsed.ok) return { error: { status: 400, body: { error: parsed.error } } };
    access = parsed.access;
  }
  return (await checkPrincipals(caller.row.accountId, access)) ?? { access };
}

/**
 * `decideTriggerSpacePatch` for a PATCH body, with its `session_access` parsed
 * and checked. `space_id: null` clears a stored space; any other `space_id` is
 * ignored (no run is filed into a channel). The stored space is still read, so
 * a sharing write on a legacy DM trigger stays DM-only. Another member's DM trigger: anyone else may only move it out or
 * switch it on or off (403). `agentSpace` is the space whose DM agent the PATCH
 * must run: set only when it sets the agent or moves the trigger, so a manifest
 * edit that changed the agent never blocks switching the trigger off (its runs
 * go to the default channel).
 */
export async function resolveTriggerSpacePatch(
  projectId: string,
  slug: string,
  caller: TriggerCaller,
  body: Record<string, unknown>,
): Promise<(ReturnType<typeof decideTriggerSpacePatch> & { agentSpace: SpaceRow | null }) | { error: TriggerSpaceError }> {
  const { userId } = caller;
  const parsed = body.session_access === undefined ? null : parseTriggerSessionAccess(body.session_access);
  if (parsed && !parsed.ok) return { error: { status: 400, body: { error: parsed.error } } };
  const requested: SpaceRow | null | undefined = 'space_id' in body && body.space_id === null ? null : undefined;
  const stored = await loadTriggerSpace(projectId, slug);
  const onlyMovesOrToggles = !Object.keys(body).some((key) => key !== 'space_id' && key !== 'enabled');
  if (stored?.kind === 'dm' && stored.dmUserId !== userId && !onlyMovesOrToggles) {
    return {
      error: { status: 403, body: { error: 'Only the member a DM belongs to can edit a trigger that posts to it.', code: 'space_forbidden' } },
    };
  }
  // A trigger posting to a private channel the caller is not in: they may only move it out or switch it.
  if (stored && !onlyMovesOrToggles && !canSeeSpace(stored, await spaceAccessFor(projectId, userId, caller.bound))) {
    return {
      error: { status: 403, body: { error: 'Only the channel’s members can edit a trigger that posts to it.', code: 'space_forbidden' } },
    };
  }
  const decision = decideTriggerSpacePatch(stored, requested, parsed?.ok ? parsed.access : null);
  const invalid = decision.access ? await checkPrincipals(caller.row.accountId, decision.access) : null;
  if (invalid) return invalid;
  const checksAgent = decision.nextSpace !== undefined || 'agent' in body;
  return { ...decision, agentSpace: checksAgent ? decision.space : null };
}

export async function setTriggerSpace(projectId: string, slug: string, spaceId: string | null): Promise<void> {
  await db
    .update(projectTriggerRuntime)
    .set({ spaceId, updatedAt: new Date() })
    .where(and(eq(projectTriggerRuntime.projectId, projectId), eq(projectTriggerRuntime.slug, slug)));
}

