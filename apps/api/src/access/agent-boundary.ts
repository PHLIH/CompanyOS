/**
 * The agent boundary, on the access model: which agents a calling agent may
 * configure by relation (`can_edit` on `agent:<workspace>/<name>`: itself, an
 * `editor` or `owner` grant, or `editor` on every agent), and which of them
 * the person it acts for may not (delegation: that write asks a person).
 *
 * The rules of `iam/kortix-rules.ts` `decideAgentBoundary` read the result:
 * a relation allows unless a rule for that agent tightens it; no relation
 * asks unless a rule blocks.
 */
import type { SubjectRef } from '@kortix/access';
import { accountTokens } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { PROJECT_ACTIONS, authorize, type Actor } from '../iam';
import { actorForUser } from '../iam/actor';
import { db } from '../shared/db';
import { agentObjectId, checkRelation, loadRelationRows } from './relations';

/**
 * The person an agent credential acts for: the person who started the
 * session (`on_behalf_of_user_id`), or for a key that acts as the agent, the
 * person who created it. Null for anything else (a scheduled run that names
 * no person): delegation then adds nothing. A token's `user_id` is never it:
 * for a key it is the agent's service account.
 */
export async function personBehindToken(tokenId: string | null | undefined): Promise<string | null> {
  if (!tokenId) return null;
  const [row] = await db
    .select({
      onBehalfOf: accountTokens.onBehalfOfUserId,
      createdBy: accountTokens.createdBy,
      sessionId: accountTokens.sessionId,
      userId: accountTokens.userId,
      serviceAccountId: accountTokens.serviceAccountId,
    })
    .from(accountTokens)
    .where(eq(accountTokens.tokenId, tokenId))
    .limit(1);
  if (!row) return null;
  if (row.onBehalfOf) return row.onBehalfOf;
  // A session token is minted for the person who started it; a key, by the person who created it.
  if (row.sessionId) return row.userId && row.userId !== row.serviceAccountId ? row.userId : null;
  return row.createdBy ?? null;
}

/** `personBehindToken` for a request's actor: a person acts for themselves. */
export async function personBehindActor(actor: Actor): Promise<string | null> {
  if (actor.credential.kind === 'agent_session') {
    return actor.credential.onBehalfOfUserId ?? (await personBehindToken(actor.credential.tokenId));
  }
  return actor.userId ?? null;
}

export interface AgentBoundaryRelations {
  /** Targets the calling agent may edit by relation. */
  related: ReadonlySet<string>;
  /** Targets the person it acts for may not edit: a write there asks. */
  personLacks: ReadonlySet<string>;
}

export async function agentBoundaryRelations(input: {
  workspaceId: string;
  accountId: string;
  caller: string;
  targets: readonly string[];
  /** The person the agent acts for (the session's launcher, a key's creator), when known. */
  onBehalfOfUserId: string | null;
}): Promise<AgentBoundaryRelations> {
  const targets = [...new Set(input.targets)].filter((t) => t !== '*');
  const rows = await loadRelationRows(input.workspaceId);
  const agent: SubjectRef = { type: 'agent', id: agentObjectId(input.workspaceId, input.caller) };
  const related = new Set<string>();
  for (const target of targets) {
    const r = await checkRelation({
      workspaceId: input.workspaceId,
      accountId: input.accountId,
      subject: agent,
      permission: 'can_edit',
      resource: { type: 'agent', id: agentObjectId(input.workspaceId, target) },
      rows,
    });
    if (r.allowed) related.add(target);
  }
  const personLacks = new Set<string>();
  if (input.onBehalfOfUserId) {
    const person: Actor = actorForUser(input.onBehalfOfUserId, input.accountId);
    // A person who edits every agent by role is a workspace admin for this check.
    const admin = (await authorize(person, PROJECT_ACTIONS.PROJECT_AGENT_WRITE, { type: 'project', id: input.workspaceId })).allowed;
    const subject: SubjectRef = { type: 'user', id: input.onBehalfOfUserId };
    for (const target of targets) {
      if (admin) continue;
      const r = await checkRelation({
        workspaceId: input.workspaceId,
        accountId: input.accountId,
        subject,
        permission: 'can_edit',
        resource: { type: 'agent', id: agentObjectId(input.workspaceId, target) },
        rows,
      });
      if (!r.allowed) personLacks.add(target);
    }
  }
  return { related, personLacks };
}
