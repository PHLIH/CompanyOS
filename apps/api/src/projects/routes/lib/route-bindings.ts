import type { Context, TypedResponse } from 'hono';
import { PROJECT_ACTIONS } from '../../../iam';
import { assertAgentScope } from '../../../iam/agent-scope';
import { callerKortixSessionId } from '../../../middleware/caller-session';
import { isUuid } from '../../../shared/validate';
import type { ProjectAccessAction } from '../../access';
import {
  assertProjectCapability,
  loadProjectForUser,
  loadVisibleSession,
  sessionIsTombstoned,
} from '../../lib/access';

type LoadedProject = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;
type VisibleSession = NonNullable<Awaited<ReturnType<typeof loadVisibleSession>>>;

/**
 * The gate's typed error response: exactly what `c.json({ error }, status)` returns, so a
 * `createRoute` handler returns it directly — the routes declare these codes' envelopes
 * (`errors(…, 403, 404, …)`), and `{ error: string }` fits the all-optional `ErrorEnvelope`.
 */
type LifecycleGateErrorResponse = Response &
  (TypedResponse<{ error: string }, 403, 'json'> | TypedResponse<{ error: string }, 404, 'json'>);
type RunnableGateErrorResponse = Response & TypedResponse<{ error: string }, 404, 'json'>;

/** The shared UUID and project-load sleeve; route-specific gates stay at their original sites. */
export async function resolveSessionBinding(
  c: Context,
  projectId: string,
  sessionId: string,
  claim: ProjectAccessAction,
): Promise<
  | { kind: 'error'; response: Response }
  | { kind: 'ok'; loaded: NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>> }
> {
  if (!isUuid(sessionId))
    return { kind: 'error', response: c.json({ error: 'Invalid session id' }, 400) };
  const loaded = await loadProjectForUser(c, projectId, claim);
  if (!loaded) return { kind: 'error', response: c.json({ error: 'Not found' }, 404) };
  return { kind: 'ok', loaded };
}

/**
 * The 403 for a run or lifecycle call on a session the caller may only read:
 * a trigger run it reads as a trigger reader, the session that spawned its
 * own, a session it may message (`peerRead`: a message respects the
 * receiver's inbound setting, a direct prompt would not), or a session My
 * Kortix reads for its person. Those reads are read-only, so start, restart,
 * recover and prompt refuse them (`/start` wakes a session it may message). The refusal
 * was a 404 "Not found" while `kortix sessions info` showed the session.
 * Null when the caller cannot read the session either: that stays 404.
 */
export async function readOnlySessionResponse(
  c: Context,
  loaded: LoadedProject,
  sessionId: string,
  action: string,
): Promise<(Response & TypedResponse<{ error: string; code: string }, 403, 'json'>) | null> {
  const readable = await loadVisibleSession(loaded, sessionId, c.get('sessionId') ?? null, callerKortixSessionId(c), {
    spawnAncestorRead: true,
    peerRead: true,
    triggerReaderRead: true,
    personRead: true,
  });
  if (!readable || sessionIsTombstoned(readable.row)) return null;
  return c.json(
    {
      error: `You can read this session, but you cannot ${action} it. Its owner or an account owner or admin can.`,
      code: 'session_read_only',
    },
    403,
  );
}

/** The owner/manager gate of restart, recover, stop, delete and restore; each route words its own 403. */
export async function loadLifecycleSession(
  c: Context,
  loaded: LoadedProject,
  sessionId: string,
  refusal: string,
  options: { rejectTombstoned: boolean; action?: string },
): Promise<
  | { kind: 'error'; response: LifecycleGateErrorResponse }
  | { kind: 'ok'; visible: VisibleSession }
> {
  const visible = await loadVisibleSession(loaded, sessionId, c.get('sessionId') ?? null, callerKortixSessionId(c));
  if (!visible) {
    const readOnly = options.action ? await readOnlySessionResponse(c, loaded, sessionId, options.action) : null;
    return { kind: 'error', response: readOnly ?? c.json({ error: 'Not found' }, 404) };
  }
  if (options.rejectTombstoned && sessionIsTombstoned(visible.row))
    return { kind: 'error', response: c.json({ error: 'Not found' }, 404) };
  if (!visible.canManageLifecycle)
    return { kind: 'error', response: c.json({ error: refusal }, 403) };
  return { kind: 'ok', visible };
}

/** The gate of the queued-prompt routes (DELETE, PATCH, retry, hold): floor 'session', session-start, visible and not tombstoned. */
export async function loadRunnableSession(
  c: Context,
  projectId: string,
  sessionId: string,
): Promise<
  | { kind: 'error'; response: RunnableGateErrorResponse }
  | { kind: 'ok'; loaded: LoadedProject; visible: VisibleSession }
> {
  const loaded = await loadProjectForUser(c, projectId, 'session');
  if (!loaded) return { kind: 'error', response: c.json({ error: 'Not found' }, 404) };
  assertAgentScope(c, PROJECT_ACTIONS.PROJECT_SESSION_START);
  await assertProjectCapability(
    c,
    loaded.userId,
    loaded.row.accountId,
    projectId,
    PROJECT_ACTIONS.PROJECT_SESSION_START,
  );
  const visible = await loadVisibleSession(loaded, sessionId, callerKortixSessionId(c), callerKortixSessionId(c));
  if (!visible || sessionIsTombstoned(visible.row))
    return { kind: 'error', response: c.json({ error: 'Not found' }, 404) };
  return { kind: 'ok', loaded, visible };
}
