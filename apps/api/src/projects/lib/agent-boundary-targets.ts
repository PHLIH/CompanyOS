/**
 * The agents a write configures, for the agent boundary
 * (`iam/kortix-rules.ts` `decideBoundary`): an agent changes its own
 * config freely and another agent's only as its settings allow
 * (`kortix.@self`, `kortix.@agents`, `kortix.@agents.<name>`).
 *
 * One entry per operation that configures an agent: its config and scope, a
 * secret granted to it, a trigger that runs it (created, moved, changed or
 * removed), a skill it holds (created or removed), the default agent, and
 * any file committed straight to the default branch (every agent). Using an
 * agent (firing a trigger, starting a session) is not configuring it and is
 * not listed. `null`: the operation names no agent.
 *
 * Every agent-config write the catalog exposes to agents must be listed here:
 * agent-boundary-targets.test.ts fails on one that is not.
 *
 * The heavy readers load on first use: the agent gate imports this module.
 */
import type { ProjectRow } from './serializers';

type Args = Record<string, unknown>;
type Resolver = (args: Args, project: () => Promise<ProjectRow | null>) => Promise<string[]>;

const named = (value: unknown): string[] => (typeof value === 'string' && value.trim() ? [value.trim()] : []);

/** `agent` as a trigger names it; absent or `default` is the workspace's default agent. */
async function triggerAgent(value: unknown, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  const agent = typeof value === 'string' && value.trim() ? value.trim() : 'default';
  if (agent !== 'default') return [agent];
  const row = await project();
  if (!row) return [];
  const { resolveHandlerAgent } = await import('./handler-agent');
  return [await resolveHandlerAgent(row, 'default')];
}

/**
 * The agent a kortix.yaml trigger runs, read from the manifest. A trigger it
 * cannot find may be any agent's: every agent (`*`), so an unresolved target
 * fails closed (the route answers 404 for a missing one anyway).
 */
async function manifestTriggerAgent(slug: unknown, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  if (typeof slug !== 'string') return ['*'];
  const row = await project();
  if (!row) return ['*'];
  const [{ readManifest, extractTriggers }, { withProjectGitAuth }] = await Promise.all([import('../triggers'), import('./git')]);
  const manifest = await readManifest(await withProjectGitAuth(row));
  const spec = manifest ? extractTriggers(manifest).specs.find((s) => s.slug === slug) : undefined;
  return spec ? triggerAgent(spec.agent, project) : ['*'];
}

/** The agent a session runs, or `*` when the session is not this workspace's. */
async function sessionAgent(sessionId: unknown, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  const row = await project();
  if (typeof sessionId !== 'string' || !row) return ['*'];
  const [{ db }, { projectSessions }, { and, eq }] = await Promise.all([import('../../shared/db'), import('@kortix/db'), import('drizzle-orm')]);
  const [session] = await db
    .select({ agentName: projectSessions.agentName })
    .from(projectSessions)
    .where(and(eq(projectSessions.sessionId, sessionId), eq(projectSessions.projectId, row.projectId)))
    .limit(1);
  return session ? triggerAgent(session.agentName, project) : ['*'];
}

/**
 * The agent a runtime trigger's `target` runs: `{ agent }`, the agent of
 * `{ session_id }`, none for `{ app }` (an App route, no agent). Any other
 * shape: every agent.
 */
export async function runtimeTargetAgent(target: unknown, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return ['*'];
  const t = target as Record<string, unknown>;
  if (typeof t.app === 'string' && t.agent === undefined && t.session_id === undefined) return [];
  if (typeof t.agent === 'string' && t.session_id === undefined) return triggerAgent(t.agent, project);
  if (typeof t.session_id === 'string' && t.agent === undefined) return sessionAgent(t.session_id, project);
  return ['*'];
}

/** The agent a runtime trigger runs, read from its row; `*` when it is not found. */
async function runtimeTriggerAgent(id: unknown, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  if (typeof id !== 'string') return ['*'];
  const row = await project();
  if (!row) return ['*'];
  const { loadRuntimeTrigger, triggerTargetOf } = await import('./runtime-triggers');
  const trigger = await loadRuntimeTrigger(row.projectId, id);
  const spec = trigger?.scheduleSpec as Parameters<typeof triggerTargetOf>[0] | null | undefined;
  if (!spec) return ['*'];
  const target = triggerTargetOf(spec);
  if (target.kind === 'app') return [];
  if (target.kind === 'session') return sessionAgent(target.session_id, project);
  return triggerAgent(target.agent, project);
}

/** The default branch's manifest, or null. */
async function defaultManifest(project: () => Promise<ProjectRow | null>): Promise<Record<string, unknown> | null> {
  const row = await project();
  if (!row) return null;
  const [{ readManifest }, { withProjectGitAuth }] = await Promise.all([import('../triggers'), import('./git')]);
  return (await readManifest(await withProjectGitAuth(row)))?.raw ?? null;
}

function agentBlocks(raw: Record<string, unknown> | null): [string, Record<string, unknown>][] {
  const agents = raw?.agents;
  if (!agents || typeof agents !== 'object' || Array.isArray(agents)) return [];
  return Object.entries(agents as Record<string, unknown>).map(([name, block]) => [name, block && typeof block === 'object' ? (block as Record<string, unknown>) : {}]);
}

/** Does a `skills` grant hold `skill`? `*`/`all`, `{ exclude }` without it, or a list naming it. Absent: none. */
export function holdsSkill(grant: unknown, skill: string): boolean {
  if (typeof grant === 'string') return ['*', 'all'].includes(grant.trim().toLowerCase());
  if (Array.isArray(grant)) return grant.some((item) => typeof item === 'string' && (item.trim() === '*' || item.trim() === skill));
  if (grant && typeof grant === 'object' && Array.isArray((grant as { exclude?: unknown }).exclude)) {
    return !((grant as { exclude: unknown[] }).exclude).includes(skill);
  }
  return false;
}

/** The agents that hold a skill: a change to it changes each of them. */
async function skillHolders(skill: string, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  if (!skill) return [];
  return agentBlocks(await defaultManifest(project)).filter(([, block]) => holdsSkill(block.skills, skill)).map(([name]) => name);
}

/** A skill folder's name: its last segment (`.agents/skills/report` → `report`). */
export const skillOfFolder = (folder: unknown): string =>
  typeof folder === 'string' ? (folder.replace(/\/+$/, '').split('/').pop() ?? '') : '';

/**
 * A commit straight to the default branch is live at once, and a file there
 * can configure any agent: the manifest (at any path a workspace sets), a
 * prompt, a skill, a tool module that runs in each agent that uses it. So an
 * agent's commit there configures every agent (`*`), whatever the path. Its
 * own branch reaches the default branch through a change request, whose merge
 * names each agent it changes (change-request-policy.ts).
 */
async function fileTargets(args: Args, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  const row = await project();
  if (!row) return ['*'];
  const ref = typeof args.ref === 'string' ? args.ref.replace(/^refs\/heads\//, '') : '';
  return ref === row.defaultBranch ? ['*'] : [];
}

const RESOLVERS: Record<string, Resolver> = {
  'agents.config.set': async (args) => named(args.agentName),
  'agents.scope.set': async (args) => named(args.agentName),
  'agent_directory.pause.set': async (args) => named(args.name),
  'secrets.grant': async (args) => named(args.agent),
  'triggers.create': async (args, project) => triggerAgent(args.agent, project),
  'triggers.runtime.create': async (args, project) => runtimeTargetAgent(args.target, project),
  // A change may also move the trigger to another agent: both are configured.
  'triggers.update': async (args, project) => [...(await manifestTriggerAgent(args.slug, project)), ...named(args.agent)],
  'triggers.delete': async (args, project) => manifestTriggerAgent(args.slug, project),
  'triggers.runtime.update': async (args, project) => runtimeTriggerAgent(args.id, project),
  'triggers.runtime.delete': async (args, project) => runtimeTriggerAgent(args.id, project),
  // A new skill lands in every agent that holds all skills; a removed one leaves each holder.
  'skills.create': async (args, project) => skillHolders(typeof args.name === 'string' ? args.name.trim() : '', project),
  'skills.remove': async (args, project) => skillHolders(skillOfFolder(args.folder), project),
  'files.content.set': fileTargets,
  // The default agent runs every unnamed session and `agent: default` trigger; pausing triggers stops every agent's.
  'default_agent.set': async () => ['*'],
  'triggers.activation.set': async () => ['*'],
};

/** The operations that configure an agent. */
export const AGENT_BOUNDARY_OPERATIONS: ReadonlySet<string> = new Set(Object.keys(RESOLVERS));

/** The agents `operationId` configures with these arguments, or null when it configures none. */
export async function agentBoundaryTargets(operationId: string, args: Args, projectId: string | null): Promise<string[] | null> {
  const resolve = RESOLVERS[operationId];
  if (!resolve || !projectId) return null;
  let loaded: Promise<ProjectRow | null> | null = null;
  const project = () => {
    loaded ??= import('./project-access').then(({ loadProjectRow }) => loadProjectRow(projectId) as Promise<ProjectRow | null>);
    return loaded;
  };
  return resolve(args, project);
}
