/**
 * `agents.<name>.access` in kortix.yaml: what an agent may change beyond
 * itself, declared beside the rest of the agent and reviewed with it. Each
 * entry is a relation of the access model (apps/api/src/access/), read from
 * the config whenever relations are read, never copied into the database, so
 * the file and the decision cannot drift.
 *
 *   agents:
 *     worker:
 *       access:
 *         agents: { sales: edit, "*": use }   # agent name or "*" → use | edit
 *         skills: { lead-research: edit }     # skill folder slug or "*" → edit
 *         push_main: true                     # push straight to the default branch
 *
 * Adding one is a grant: a config write that adds it needs the resource's
 * owner or a workspace admin (`manifestChecks`), and an agent never changes it.
 */
/** One declared relation: `agent` holds `relation` on `objectType:objectId` (`*` = every one of the type; the workspace for `git_admin`). */
export interface DeclaredAccess {
  agent: string;
  objectType: 'agent' | 'skill' | 'workspace';
  objectId: string;
  relation: 'user' | 'editor' | 'git_admin';
}

const LEVEL: Readonly<Record<string, 'user' | 'editor'>> = { use: 'user', edit: 'editor' };

const table = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** The relations a manifest's `agents.<name>.access` blocks declare. Pure; an entry it does not understand is skipped (the schema reports it). */
export function declaredAccess(manifest: Record<string, unknown>, workspaceId: string): DeclaredAccess[] {
  const out: DeclaredAccess[] = [];
  for (const [agent, block] of Object.entries(table(manifest.agents))) {
    const access = table(table(block).access);
    for (const [target, level] of Object.entries(table(access.agents))) {
      const relation = typeof level === 'string' ? LEVEL[level] : undefined;
      if (relation && target !== agent) out.push({ agent, objectType: 'agent', objectId: target, relation });
    }
    for (const [skill, level] of Object.entries(table(access.skills))) {
      if (level === 'edit') out.push({ agent, objectType: 'skill', objectId: skill, relation: 'editor' });
    }
    if (access.push_main === true) out.push({ agent, objectType: 'workspace', objectId: workspaceId, relation: 'git_admin' });
  }
  return out;
}

/** Two declarations name the same relation. */
export const declaredKey = (d: DeclaredAccess) => `${d.agent}\0${d.objectType}\0${d.objectId}\0${d.relation}`;

/** The declarations `after` adds to `before`: each is a grant the writer must be allowed to make. */
export function addedAccess(before: Record<string, unknown>, after: Record<string, unknown>, workspaceId: string): DeclaredAccess[] {
  const had = new Set(declaredAccess(before, workspaceId).map(declaredKey));
  return declaredAccess(after, workspaceId).filter((d) => !had.has(declaredKey(d)));
}

/** Does the change add or remove any declaration? An agent changes none, its own included. */
export function accessChanged(before: Record<string, unknown>, after: Record<string, unknown>, workspaceId: string): boolean {
  const keys = (m: Record<string, unknown>) => declaredAccess(m, workspaceId).map(declaredKey).sort().join('\n');
  return keys(before) !== keys(after);
}
