/**
 * The agents a write configures or calls, for the agent boundary
 * (`iam/kortix-rules.ts` `decideAgentBoundary`): an agent changes its own
 * config freely and another agent's only as its settings allow (`@self`,
 * `@agents`, `@agents.<name>`), and calls another agent unless they forbid
 * it (`@call`, `@call.<name>`).
 *
 * One entry per operation that configures an agent: its config and scope, a
 * secret granted to it, a trigger that runs it (created, moved, changed or
 * removed), a skill it holds (created or removed), the default agent, any
 * file committed straight to the default branch, and any write to the config
 * head (every agent). Using an
 * agent (firing a trigger, starting a session) is not configuring it and is
 * not listed. `null`: the operation names no agent.
 *
 * Every agent-config write the catalog exposes to agents must be listed here:
 * agent-boundary-targets.test.ts fails on one that is not.
 *
 * The heavy readers load on first use: the agent gate imports this module.
 */
import type { AgentBoundaryKind } from '../../iam/kortix-rules';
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
  const manifest = await servedManifest(project);
  if (manifest === UNREADABLE || !manifest) return ['*'];
  const { extractTriggers } = await import('../triggers');
  const spec = extractTriggers(manifest).specs.find((s) => s.slug === slug);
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

const UNREADABLE = Symbol('unreadable');

/**
 * The manifest the workspace serves (git or its config volume), read
 * strictly: null when it has none, `UNREADABLE` when the read fails or the
 * workspace is not found. A caller answers every agent (`*`) for
 * `UNREADABLE`, so a failed read never lets a write skip the boundary.
 */
async function servedManifest(project: () => Promise<ProjectRow | null>) {
  const row = await project();
  if (!row) return UNREADABLE;
  const { configSourceFor } = await import('../config-source');
  try {
    return await configSourceFor(row).readManifest({ rethrowReadErrors: true });
  } catch {
    return UNREADABLE;
  }
}

function agentBlocks(raw: Record<string, unknown> | null | undefined): [string, Record<string, unknown>][] {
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

/** The agents that hold a skill: a change to it changes each of them. Every agent when the manifest cannot be read. */
async function skillHolders(skill: string, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  if (!skill) return ['*'];
  const manifest = await servedManifest(project);
  if (manifest === UNREADABLE) return ['*'];
  return agentBlocks(manifest?.raw).filter(([, block]) => holdsSkill(block.skills, skill)).map(([name]) => name);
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

/**
 * The agent a trigger body names, read as the trigger parser reads it
 * (`parseTriggerDraft`: `normalizeTriggerEntry` flattens `on:`/`run:`, then
 * `agent ?? agent_name`). Absent: undefined (the default agent).
 */
async function draftAgent(args: Args): Promise<unknown> {
  const { normalizeTriggerEntry } = await import('@kortix/manifest-schema');
  const body = normalizeTriggerEntry(args) as Args;
  return body.agent ?? body.agent_name;
}

/**
 * The agents a write to one project secret reaches: those whose `secrets`
 * grant holds it. A secret that does not exist yet reaches only the agents
 * that name it; one that exists also reaches every agent granted all secrets.
 * Every agent when the manifest or the secret cannot be read.
 */
async function secretHolders(id: unknown, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  const handle = idOf(id);
  const row = await project();
  if (!handle || !row) return ['*'];
  const manifest = await servedManifest(project);
  if (manifest === UNREADABLE) return ['*'];
  let exists: boolean;
  try {
    const [{ db }, { projectSecrets }, { and, eq, or }] = await Promise.all([import('../../shared/db'), import('@kortix/db'), import('drizzle-orm')]);
    const [found] = await db
      .select({ id: projectSecrets.secretId })
      .from(projectSecrets)
      .where(and(eq(projectSecrets.projectId, row.projectId), or(eq(projectSecrets.identifier, handle), eq(projectSecrets.name, handle.toUpperCase()))))
      .limit(1);
    exists = Boolean(found);
  } catch {
    return ['*'];
  }
  return agentBlocks(manifest?.raw)
    .filter(([, block]) => (exists ? holdsSkill(block.secrets, handle) : Array.isArray(block.secrets) && block.secrets.includes(handle)))
    .map(([name]) => name);
}

/** A session's agent, from the path's `sessionId`. */
const pathSession: Resolver = async (args, project) => sessionAgent(args.sessionId, project);

/** A string id, else null. */
const idOf = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

/**
 * A channel an agent answers on (a phone number, an email inbox, a Slack or
 * Teams binding) belongs to that agent: a change to it, or moving it to
 * another agent, configures both. No agent named is the default agent; a
 * channel that is not found is any agent's.
 */
async function channelAgents(current: string | null | undefined, next: unknown, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  if (current === undefined) return ['*'];
  const moved = typeof next === 'string' && next.trim() ? await triggerAgent(next, project) : [];
  return [...(await triggerAgent(current ?? undefined, project)), ...moved];
}

async function phoneNumberAgents(args: Args, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  const row = await project();
  const id = idOf(args.connectionId);
  if (!row || !id) return ['*'];
  const { loadPhoneNumberAccount } = await import('../../channels/phone/numbers');
  const account = await loadPhoneNumberAccount(row.projectId, id);
  return channelAgents(account ? account.agentName : undefined, args.agent_name, project);
}

async function emailInboxAgents(args: Args, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  const row = await project();
  const id = idOf(args.connectionId);
  if (!row || !id) return ['*'];
  const { loadEmailInboxAccount } = await import('../../channels/email/installs');
  const account = await loadEmailInboxAccount(row.projectId, id);
  return channelAgents(account ? account.agentName : undefined, args.agent_name, project);
}

async function bindingAgents(args: Args, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  const row = await project();
  const id = idOf(args.bindingId);
  if (!row || !id) return ['*'];
  const { getChannelBindingById } = await import('../../channels/slack/selection');
  const binding = await getChannelBindingById(row.projectId, id);
  // `default` or null resets the binding to the default agent.
  const next = typeof args.agentName === 'string' && args.agentName.trim().toLowerCase() !== 'default' ? args.agentName : args.agentName === undefined ? undefined : 'default';
  return channelAgents(binding ? binding.agentName : undefined, next, project);
}

/** The agent a Files folder grant gives access: its service account's agent; none for a person or a group. */
async function folderGrantAgent(args: Args, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  const id = idOf(args.grantId);
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return ['*'];
  const [{ db }, { roleAssignments, serviceAccounts }, { eq }] = await Promise.all([import('../../shared/db'), import('@kortix/db'), import('drizzle-orm')]);
  const [grant] = await db
    .select({ principalType: roleAssignments.principalType, agentName: serviceAccounts.agentName })
    .from(roleAssignments)
    .leftJoin(serviceAccounts, eq(serviceAccounts.serviceAccountId, roleAssignments.principalId))
    .where(eq(roleAssignments.assignmentId, id))
    .limit(1);
  if (!grant) return ['*'];
  if (grant.principalType !== 'service_account') return [];
  return grant.agentName ? triggerAgent(grant.agentName, project) : ['*'];
}

const RESOLVERS: Record<string, Resolver> = {
  'agents.config.set': async (args) => named(args.agentName),
  'agents.scope.set': async (args) => named(args.agentName),
  'agent_directory.pause.set': async (args) => named(args.name),
  'secrets.grant': async (args) => named(args.agent),
  'triggers.create': async (args, project) => triggerAgent(await draftAgent(args), project),
  'triggers.runtime.create': async (args, project) => runtimeTargetAgent(args.target, project),
  // A change may also move the trigger to another agent: both are configured.
  'triggers.update': async (args, project) => {
    const moved = await draftAgent(args);
    return [...(await manifestTriggerAgent(args.slug, project)), ...(moved === undefined ? [] : await triggerAgent(moved, project))];
  },
  'triggers.delete': async (args, project) => manifestTriggerAgent(args.slug, project),
  'triggers.runtime.update': async (args, project) => runtimeTriggerAgent(args.id, project),
  'triggers.runtime.delete': async (args, project) => runtimeTriggerAgent(args.id, project),
  // A new skill lands in every agent that holds all skills; a removed one leaves each holder.
  'skills.create': async (args, project) => skillHolders(typeof args.name === 'string' ? args.name.trim() : '', project),
  'skills.remove': async (args, project) => skillHolders(skillOfFolder(args.folder), project),
  'files.content.set': fileTargets,
  // The config head is live at once and can hold any agent's config.
  'config.changes.create': async () => ['*'],
  'config.restore': async () => ['*'],
  'config.versions.revert': async () => ['*'],
  // A new repository replaces every agent's config at once.
  'git.repository.replace': async () => ['*'],
  // A secret's value and delivery reach every agent whose grant holds it.
  'secrets.set': async (args, project) => secretHolders(args.identifier ?? args.name, project),
  'secrets.delete': async (args, project) => secretHolders(args.name, project),
  'secrets.strategy.set': async (args, project) => secretHolders(args.identifier, project),
  // An agent's channels: a number, an inbox or a channel binding answers as that agent.
  'channels.phone.numbers.create': async (args, project) => triggerAgent(args.agent_name, project),
  'channels.phone.numbers.update': phoneNumberAgents,
  'channels.phone.numbers.delete': phoneNumberAgents,
  'channels.email.inboxes.create': async (args, project) => triggerAgent(args.agent_name, project),
  'channels.email.inboxes.update': emailInboxAgents,
  'channels.email.inboxes.delete': emailInboxAgents,
  'channels.bindings.update': bindingAgents,
  // A session's reminders are runtime triggers of its agent.
  'sessions.reminders.create': pathSession,
  'sessions.reminders.update': pathSession,
  'sessions.reminders.delete': pathSession,
  // Pausing every automation stops every agent's triggers, as `triggers.activation.set` does.
  'automations.update': async () => ['*'],
  // A Files folder an agent mounts: sharing it with an agent, or taking it back, configures that agent.
  'drives.access.set': async (args, project) => (idOf(args.principalId) ? triggerAgent(args.principalId, project) : ['*']),
  'drives.access.delete': folderGrantAgent,
  // The default agent runs every unnamed session and `agent: default` trigger; pausing triggers stops every agent's.
  'default_agent.set': async () => ['*'],
  'triggers.activation.set': async () => ['*'],
};

/**
 * The agent a new session runs: `agent_name`, the session it forks, else the
 * default agent. A session in a space may run that space's agent: any agent.
 */
async function newSessionAgent(args: Args, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  if (args.space_id !== undefined) return ['*'];
  const named = args.agent_name ?? args.agentName;
  if (named !== undefined) return typeof named === 'string' && named.trim() ? triggerAgent(named, project) : ['*'];
  if (args.fork_from_session_id !== undefined) return sessionAgent(args.fork_from_session_id, project);
  return triggerAgent(undefined, project);
}

/**
 * The operations that make an agent run: start, prompt, wake or switch a
 * session, fire a trigger, emit an event any trigger may hear. Each names the
 * agents it runs. Every agent-exposed write under `project.session.start` or
 * `project.trigger.fire` is listed (agent-boundary-targets.test.ts).
 */
const CALL_RESOLVERS: Record<string, Resolver> = {
  'sessions.create': newSessionAgent,
  'sessions.start': pathSession,
  'sessions.restart': pathSession,
  'sessions.recover': pathSession,
  'sessions.reload': pathSession,
  'sessions.reload_stream': pathSession,
  'sessions.restore': pathSession,
  'sessions.prompts.send': pathSession,
  'sessions.prompts.hold': pathSession,
  'sessions.prompts.retry': pathSession,
  'sessions.prompts.update': pathSession,
  'sessions.reminders.run': pathSession,
  'sessions.question.answer': pathSession,
  'sessions.inbound.set': pathSession,
  // The session then runs the new agent.
  'sessions.agent.set': async (args, project) => (typeof args.agent_name === 'string' && args.agent_name.trim() ? triggerAgent(args.agent_name, project) : ['*']),
  // An answer to the session that started this one calls no new agent; `to` as a session id calls that session's agent.
  'sessions.peer_messages.send': async (args, project) => {
    if (args.to === 'parent') return [];
    return typeof args.to === 'string' && UUID.test(args.to) ? sessionAgent(args.to, project) : ['*'];
  },
  'triggers.fire': async (args, project) => manifestTriggerAgent(args.slug, project),
  'triggers.runs.replay': async (args, project) => manifestTriggerAgent(args.slug, project),
  'triggers.runtime.run': async (args, project) => runtimeTriggerAgent(args.id, project),
  // Any trigger may hear the event.
  'events.emit': async () => ['*'],
  // A goal's owner session runs its agent; an edit may move it to another.
  'goals.create': async (args, project) => (typeof args.agent === 'string' && args.agent.trim() ? triggerAgent(args.agent, project) : ['*']),
  'goals.update': async (args, project) => (typeof args.agent === 'string' && args.agent.trim() ? triggerAgent(args.agent, project) : []),
  // A job's trials run the agents its config names.
  'evals.jobs.create': async () => ['*'],
  'evals.jobs.rerun': async () => ['*'],
  'evals.jobs.trials.retry': async () => ['*'],
  // A post can ask a thread's agent, or mention one.
  'spaces.posts.create': async () => ['*'],
};

/**
 * Writes under `project.session.start` that run no agent: they change a
 * session, space, goal, memory or upload without starting a turn. Each was
 * read; a new operation under the action is classified in one of the two lists.
 */
export const AGENT_CALL_EXEMPT: ReadonlySet<string> = new Set([
  'attachments.create',
  'attachments.complete',
  'attachments.chunks.upload',
  'attachments.delete',
  'chat.threads.create',
  'dictation.transcribe',
  'evals.jobs.cancel',
  'evals.jobs.trials.cancel',
  'memory.layers.notes.create',
  'memory.layers.pages.create',
  'memory.me.agent.pages.delete',
  'memory.me.agent.pages.set',
  'memory.pages.delete',
  'memory.pages.update',
  'session_groups.create',
  'session_groups.order.set',
  'session_groups.tabs.set',
  'session_groups.update',
  'sessions.attachments.create',
  'sessions.group.set',
  'sessions.prompts.delete',
  'sessions.update',
  'spaces.dm.open',
  'spaces.links.create',
  'spaces.links.delete',
  'spaces.links.update',
  'spaces.members.add',
  'spaces.members.remove',
  'spaces.tabs.set',
  'spaces.update',
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The operations that configure an agent, and those that call one. */
export const AGENT_BOUNDARY_OPERATIONS: ReadonlySet<string> = new Set(Object.keys(RESOLVERS));
export const AGENT_CALL_OPERATIONS: ReadonlySet<string> = new Set(Object.keys(CALL_RESOLVERS));

/** The kind of boundary `operationId` crosses, or null for none. */
export function agentBoundaryKind(operationId: string): AgentBoundaryKind | null {
  if (RESOLVERS[operationId]) return 'configure';
  if (CALL_RESOLVERS[operationId]) return 'call';
  return null;
}

/** The agents `operationId` configures or calls with these arguments, or null when it crosses no boundary. */
export async function agentBoundaryTargets(
  operationId: string,
  args: Args,
  projectId: string | null,
): Promise<{ kind: AgentBoundaryKind; targets: string[] } | null> {
  const kind = agentBoundaryKind(operationId);
  if (!kind || !projectId) return null;
  const resolve = (kind === 'configure' ? RESOLVERS : CALL_RESOLVERS)[operationId]!;
  let loaded: Promise<ProjectRow | null> | null = null;
  const project = () => {
    loaded ??= import('./project-access').then(({ loadProjectRow }) => loadProjectRow(projectId) as Promise<ProjectRow | null>);
    return loaded;
  };
  return { kind, targets: await resolve(args, project) };
}
