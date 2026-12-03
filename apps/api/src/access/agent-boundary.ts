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
import { PROJECT_ACTIONS, authorize, type Actor } from '../iam';
import { actorForUser } from '../iam/actor';
import { agentObjectId, checkRelation, loadRelationRows } from './relations';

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
