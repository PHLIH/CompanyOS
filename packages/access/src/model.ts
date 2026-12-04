/**
 * The access model: who (a person, a group's members, an agent) has which
 * relation on which resource, and which relations imply which permissions.
 *
 * Shaped like an OpenFGA authorization model, so that an OpenFGA server could
 * replace the in-house store mechanically: every relation is a rewrite of
 * direct tuples (`direct`), another relation on the same object (`computed`),
 * a relation on a parent object (`fromParent`), or a union (`or`) or an
 * intersection (`and`) of those.
 *
 * The design and its reasons: .agents/skills/learnings/work/access-control/.
 */

/** A subject that may appear in a tuple: `user:<id>`, `agent:<id>`, or a userset such as `group:<id>#member`. */
export type SubjectType = string;

export type Rewrite =
  | { kind: 'direct'; types: readonly SubjectType[] }
  | { kind: 'computed'; relation: string }
  | { kind: 'fromParent'; tupleset: string; relation: string }
  | { kind: 'union'; children: readonly Rewrite[] }
  | { kind: 'intersection'; children: readonly Rewrite[] };

export type TypeDefinition = Readonly<Record<string, Rewrite>>;
export type Model = Readonly<Record<string, TypeDefinition>>;

/** Direct tuples whose subject is one of `types` (`'user'`, `'group#member'`, `'workspace#member'` …). */
export const direct = (...types: SubjectType[]): Rewrite => ({ kind: 'direct', types });
/** Every subject of `relation` on the same object. */
export const computed = (relation: string): Rewrite => ({ kind: 'computed', relation });
/** Every subject of `relation` on the objects this object's `tupleset` relation names (its parents). */
export const fromParent = (tupleset: string, relation: string): Rewrite => ({ kind: 'fromParent', tupleset, relation });
export const union = (...children: Rewrite[]): Rewrite => ({ kind: 'union', children });
/** Subjects that every child grants (OpenFGA `and`). */
export const intersection = (...children: Rewrite[]): Rewrite => ({ kind: 'intersection', children });

const PEOPLE = ['user', 'group#member'] as const;
const SUBJECTS = [...PEOPLE, 'agent'] as const;
const EVERYONE = [...SUBJECTS, 'workspace#member'] as const;

/** A resource that belongs to one workspace, with an owner, editors and users. */
function ownedResource(extra: Record<string, Rewrite> = {}): TypeDefinition {
  return {
    workspace: direct('workspace'),
    owner: direct('user', 'agent'),
    editor: union(direct(...SUBJECTS), computed('owner')),
    user: union(direct(...EVERYONE), computed('editor')),
    can_use: computed('user'),
    can_edit: computed('editor'),
    can_manage: union(computed('owner'), fromParent('workspace', 'admin')),
    ...extra,
  };
}

export const MODEL: Model = {
  user: {},
  group: {
    member: direct('user', 'group#member'),
  },
  account: {
    owner: direct('user'),
    admin: union(direct(...PEOPLE), computed('owner')),
    member: union(direct(...PEOPLE), computed('admin')),
  },
  workspace: {
    account: direct('account'),
    admin: union(direct(...SUBJECTS), fromParent('account', 'admin')),
    member: union(direct(...PEOPLE), computed('admin')),
    // The agents at work in the workspace: a session-bound credential checks as one.
    agent: direct('agent'),
    // The highest write: a push straight to the default branch rewrites every resource at once.
    git_admin: union(direct(...SUBJECTS), computed('admin')),
    // "All of a kind": a grant on every resource of a type in the workspace.
    agent_editor: union(direct(...EVERYONE), computed('admin')),
    agent_user: union(direct(...EVERYONE), computed('agent_editor')),
    skill_editor: union(direct(...EVERYONE), computed('admin')),
    skill_user: union(direct(...EVERYONE), computed('skill_editor')),
    secret_user: union(direct(...SUBJECTS), computed('admin')),
    connection_user: union(direct(...EVERYONE), computed('admin')),
    creator: union(direct(...EVERYONE), computed('admin')),
    // project.artifact.manage: changes how any artifact the subject can view is shared.
    artifact_manager: union(direct(...SUBJECTS), computed('admin')),
    // Stops, restarts and deletes every session, reads trigger runs, governs the sessions no person owns.
    session_manager: union(direct(...SUBJECTS), computed('admin')),
    can_view: computed('member'),
    can_administer: computed('admin'),
    can_create: computed('creator'),
    can_push_default_branch: computed('git_admin'),
  },
  agent: {
    workspace: direct('workspace'),
    // Written for every agent: an agent edits itself.
    self: direct('agent'),
    owner: direct('user'),
    editor: union(direct(...SUBJECTS), computed('owner'), computed('self'), fromParent('workspace', 'agent_editor')),
    user: union(direct(...EVERYONE), computed('editor'), fromParent('workspace', 'agent_user')),
    can_use: computed('user'),
    can_edit: computed('editor'),
    can_manage: union(computed('owner'), fromParent('workspace', 'admin')),
  },
  skill: ownedResource({
    editor: union(direct(...SUBJECTS), computed('owner'), fromParent('workspace', 'skill_editor')),
    user: union(direct(...EVERYONE), computed('editor'), fromParent('workspace', 'skill_user')),
  }),
  trigger: {
    agent: direct('agent'),
    owner: direct('user', 'agent'),
    editor: union(direct(...SUBJECTS), computed('owner'), fromParent('agent', 'editor')),
    reader: union(direct(...EVERYONE), computed('editor')),
    can_fire: union(computed('editor'), fromParent('agent', 'user')),
    can_edit: computed('editor'),
    can_read_runs: computed('reader'),
    can_manage: union(computed('owner'), fromParent('agent', 'can_manage')),
  },
  secret: {
    workspace: direct('workspace'),
    owner: direct('user'),
    // A value with no audience row, or one shared with the project, is open to every member: `user@workspace#member`.
    user: union(direct(...EVERYONE), computed('owner'), fromParent('workspace', 'secret_user')),
    can_use: computed('user'),
    can_edit: union(computed('owner'), fromParent('workspace', 'admin')),
    can_manage: union(computed('owner'), fromParent('workspace', 'admin')),
  },
  connection: {
    workspace: direct('workspace'),
    owner: direct('user'),
    user: union(direct(...EVERYONE), computed('owner'), fromParent('workspace', 'connection_user')),
    can_use: computed('user'),
    can_manage: union(computed('owner'), fromParent('workspace', 'admin')),
  },
  folder: {
    parent: direct('folder', 'workspace'),
    owner: direct('user', 'agent'),
    editor: union(direct(...SUBJECTS), computed('owner'), fromParent('parent', 'editor'), fromParent('parent', 'admin')),
    viewer: union(direct(...EVERYONE), computed('editor'), fromParent('parent', 'viewer')),
    can_view: computed('viewer'),
    can_edit: computed('editor'),
    can_manage: union(computed('owner'), fromParent('parent', 'admin')),
  },
  channel: {
    workspace: direct('workspace'),
    member: direct(...SUBJECTS),
    manager: union(direct('user'), fromParent('workspace', 'admin')),
    // A public channel carries `viewer@workspace#member` and `viewer@workspace#agent` tuples.
    viewer: union(direct('workspace#member', 'workspace#agent'), computed('member')),
    can_view: computed('viewer'),
    can_post: computed('member'),
    can_manage: computed('manager'),
  },
  session: {
    workspace: direct('workspace'),
    // `created_by`: a person, or an agent's service account.
    owner: direct('user', 'agent'),
    // A project-wide session names `workspace#member`; a restricted one names its grant rows.
    viewer: union(direct('user', 'group#member', 'workspace#member'), computed('owner')),
    // The session's own credential: the session itself, and the session that spawned it.
    token_owner: direct('session'),
    // A trigger's run names its workspace: the workspace's session managers read it.
    trigger_run_of: direct('workspace'),
    trigger_reader: fromParent('trigger_run_of', 'session_manager'),
    // A session no person owns (`created_by` is a service account or empty) names its workspace.
    unowned_in: direct('workspace'),
    // Account owners and admins while the account lets admins open every session.
    overseer: direct('user'),
    // The caller sees the session's channel: no channel, a public one, or a private one it is in.
    in_channel_view: direct('user', 'session'),
    // A hidden private channel refuses everyone but an overseer.
    can_view: union(
      computed('overseer'),
      intersection(computed('in_channel_view'), union(computed('viewer'), computed('token_owner'), computed('trigger_reader'))),
    ),
    // Stop, restart, delete, change the model, publish a response.
    can_manage: union(computed('owner'), fromParent('workspace', 'session_manager')),
    // Change who opens it: the owner's decision; managers decide only for a session no person owns.
    can_share: union(computed('owner'), fromParent('unowned_in', 'session_manager')),
  },
  app: ownedResource(),
  artifact: {
    workspace: direct('workspace'),
    owner: direct('user', 'agent'),
    // A workspace-wide artifact (visibility `project` or `public`) carries a `viewer@workspace#member` tuple.
    viewer: union(direct(...EVERYONE), computed('owner')),
    can_view: computed('viewer'),
    // A manager changes the sharing of an artifact only while they can view it.
    can_manage: intersection(union(computed('owner'), fromParent('workspace', 'artifact_manager')), computed('can_view')),
  },
  bot: {
    workspace: direct('workspace'),
    owner: direct('user'),
    // The people the Bot is for: its owner, its member grants, every member for a workspace Bot.
    member: union(direct(...PEOPLE, 'workspace#member'), computed('owner')),
    // `bot:<id>#live@bot:<id>` while the Bot is not archived: archiving deletes one tuple and stops all use.
    live: direct('bot'),
    user: fromParent('live', 'member'),
    can_use: computed('user'),
    can_edit: union(computed('owner'), fromParent('workspace', 'admin')),
  },
};

/** The relation names of `type` that are permissions (`can_*`). */
export function permissionsOf(model: Model, type: string): string[] {
  return Object.keys(model[type] ?? {}).filter((relation) => relation.startsWith('can_'));
}
