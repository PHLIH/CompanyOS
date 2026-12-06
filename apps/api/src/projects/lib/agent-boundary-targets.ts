/**
 * The agents a write configures, for the agent boundary
 * (`iam/kortix-rules.ts` `decideBoundary`): an agent changes its own
 * config freely and another agent's only as its settings allow
 * (`kortix.@self`, `kortix.@agents`, `kortix.@agents.<name>`).
 *
 * One entry per operation that configures an agent: its config and scope, a
 * secret granted to it, a trigger that runs it (created, moved, changed or
 * removed), a skill it holds (created, removed, or a file of it edited), and
 * any other file a commit to the default branch changes for it (kortix.yaml
 * configures every agent; a prompt file, its agent). Using an agent (firing a
 * trigger, starting a session) is not configuring it and is not listed.
 * `null`: the operation names no agent.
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

/** The agent a kortix.yaml trigger runs, read from the manifest. */
async function manifestTriggerAgent(slug: unknown, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  if (typeof slug !== 'string') return [];
  const row = await project();
  if (!row) return [];
  const [{ readManifest, extractTriggers }, { withProjectGitAuth }] = await Promise.all([import('../triggers'), import('./git')]);
  const manifest = await readManifest(await withProjectGitAuth(row));
  const spec = manifest ? extractTriggers(manifest).specs.find((s) => s.slug === slug) : undefined;
  return spec ? triggerAgent(spec.agent, project) : [];
}

/** The agent a runtime trigger runs, read from its row. */
async function runtimeTriggerAgent(id: unknown, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  if (typeof id !== 'string') return [];
  const row = await project();
  if (!row) return [];
  const { loadRuntimeTrigger } = await import('./runtime-triggers');
  const trigger = await loadRuntimeTrigger(row.projectId, id);
  const spec = trigger?.scheduleSpec as { agent?: unknown } | null | undefined;
  return spec ? triggerAgent(spec.agent, project) : [];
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

const MANIFEST_FILE = /^(?:.*\/)?kortix\.ya?ml$/;
const SKILL_FILE = /(?:^|\/)skills\/([^/]+)\//;

/**
 * The agents a commit of one file changes. Only the default branch is live:
 * another branch reaches it through a change request, whose merge checks
 * every agent it changes. kortix.yaml may configure any agent (`*`).
 */
async function fileTargets(args: Args, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  const row = await project();
  const path = typeof args.path === 'string' ? args.path.replace(/^\.?\//, '') : '';
  if (!row || !path || args.ref !== row.defaultBranch) return [];
  if (MANIFEST_FILE.test(path)) return ['*'];
  const raw = await defaultManifest(project);
  const skill = SKILL_FILE.exec(path)?.[1];
  const holders = skill ? agentBlocks(raw).filter(([, block]) => holdsSkill(block.skills, skill)).map(([name]) => name) : [];
  const prompted = agentBlocks(raw)
    .filter(([, block]) => typeof block.prompt_file === 'string' && block.prompt_file.replace(/^\.?\//, '') === path)
    .map(([name]) => name);
  return [...new Set([...holders, ...prompted])];
}

const RESOLVERS: Record<string, Resolver> = {
  'agents.config.set': async (args) => named(args.agentName),
  'agents.scope.set': async (args) => named(args.agentName),
  'agent_directory.pause.set': async (args) => named(args.name),
  'secrets.grant': async (args) => named(args.agent),
  'triggers.create': async (args, project) => triggerAgent(args.agent, project),
  'triggers.runtime.create': async (args, project) => triggerAgent(args.agent, project),
  // A change may also move the trigger to another agent: both are configured.
  'triggers.update': async (args, project) => [...(await manifestTriggerAgent(args.slug, project)), ...named(args.agent)],
  'triggers.delete': async (args, project) => manifestTriggerAgent(args.slug, project),
  'triggers.runtime.update': async (args, project) => [...(await runtimeTriggerAgent(args.id, project)), ...named(args.agent)],
  'triggers.runtime.delete': async (args, project) => runtimeTriggerAgent(args.id, project),
  // A new skill lands in every agent that holds all skills; a removed one leaves each holder.
  'skills.create': async (args, project) => skillHolders(typeof args.name === 'string' ? args.name.trim() : '', project),
  'skills.remove': async (args, project) => skillHolders(skillOfFolder(args.folder), project),
  'files.content.set': fileTargets,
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
