import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { PROJECT_ACTIONS } from '../../iam';
import { isProjectSessionPrincipal } from '../../iam/agent-scope';
import { accessChanged, addedAccess } from './config-access';
import { assertProjectCapability } from './http-project-access';

/**
 * A config write that changes `agents.<name>.access`: an agent never does
 * (`access_change_needs_person`), and a person needs, for each relation it
 * adds, to manage its target (its owner or a workspace admin).
 */
export async function assertMayChangeDeclaredAccess(
  c: Context,
  loaded: { userId: string; row: { accountId: string } },
  projectId: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): Promise<void> {
  if (!accessChanged(before, after, projectId)) return;
  if (isProjectSessionPrincipal(c) || c.get('authType') === 'service_account') {
    throw new HTTPException(403, {
      message: 'An agent may not change what agents may access (agents.<name>.access). A person makes that change.',
      res: new Response(
        JSON.stringify({ error: 'An agent may not change what agents may access (agents.<name>.access). A person makes that change.', code: 'access_change_needs_person' }),
        { status: 403, headers: { 'content-type': 'application/json' } },
      ),
    });
  }
  for (const added of addedAccess(before, after, projectId)) {
    const resource = added.objectType === 'workspace' || added.objectId === '*' ? undefined : { type: added.objectType, id: added.objectId };
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE, resource);
  }
}
