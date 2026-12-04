/**
 * Who may do what with one Bot (flag `kortix_bot`), decided by the access
 * model (`@kortix/access`, type `bot`). Pure, no I/O: the caller loads the
 * Bot's row and its member grants (`loadBotMembers`, members.ts); this file
 * turns them into tuples and asks one check per permission. The memory layers
 * (memory/layers.ts, through projects/surface.ts) and the Bot service read the
 * same rule. Wire contract: @kortix/api-contract bots.ts.
 */
import { MODEL, checkSync, memoryStore, type ObjectRef, type SubjectRef, type Tuple } from '@kortix/access';
import type { BotAccess } from '@kortix/api-contract';
import type { bots } from '@kortix/db';

type BotRow = typeof bots.$inferSelect;
type BotAccessRow = Pick<BotRow, 'ownerUserId' | 'visibility' | 'archivedAt'>;

/** The caller: a person, whether they are a workspace admin (`project.write`), and their IAM groups. */
export interface BotAccessActor {
  userId: string;
  isAdmin: boolean;
  groupIds: readonly string[];
  /**
   * A sandbox credential (`KORTIX_TOKEN`): it acts for the person it names, and
   * a Bot's chat box names the Bot's owner while any member may prompt it. It
   * keeps `use`, never `configure` or `share`.
   */
  sessionBound?: boolean;
}

/** One `bot_members` grant: a person (`member`, a user id) or an IAM group (`group`, a group id). */
export interface BotMemberGrant {
  principalType: 'member' | 'group';
  principalId: string;
}

// The tuples of one call describe one Bot in one workspace, so local ids suffice.
const BOT: ObjectRef = { type: 'bot', id: 'this' };
const WORKSPACE: ObjectRef = { type: 'workspace', id: 'this' };

/** The Bot's row, its grants and the caller's facts as tuples of the `bot` type. */
function botTuples(bot: BotAccessRow, actor: BotAccessActor, members: readonly BotMemberGrant[]): Tuple[] {
  const caller: SubjectRef = { type: 'user', id: actor.userId };
  const tuples: Tuple[] = [];
  const add = (object: ObjectRef, relation: string, subject: SubjectRef) => tuples.push({ object, relation, subject });
  add(BOT, 'workspace', WORKSPACE);
  add(BOT, 'owner', { type: 'user', id: bot.ownerUserId });
  if (bot.archivedAt === null) add(BOT, 'live', BOT);
  if (bot.visibility === 'workspace') add(BOT, 'member', { ...WORKSPACE, relation: 'member' });
  for (const grant of members) {
    add(BOT, 'member', grant.principalType === 'member' ? { type: 'user', id: grant.principalId } : { type: 'group', id: grant.principalId, relation: 'member' });
  }
  // The route admitted the caller to the workspace before it asks about a Bot.
  add(WORKSPACE, 'member', caller);
  if (actor.isAdmin) add(WORKSPACE, 'admin', caller);
  for (const groupId of actor.groupIds) add({ type: 'group', id: groupId }, 'member', caller);
  return tuples;
}

/**
 * The caller's rights on one Bot:
 * - `configure` and `share`: `can_edit` (the owner and workspace admins);
 * - `use`: `can_use` (not archived, and the owner, a workspace Bot, or a
 *   member grant for the caller or one of the caller's groups).
 * An admin configures a private Bot but uses it only with a grant.
 */
export function botAccess(bot: BotAccessRow, actor: BotAccessActor, members: readonly BotMemberGrant[]): BotAccess {
  const store = memoryStore(botTuples(bot, actor, members));
  const subject: SubjectRef = { type: 'user', id: actor.userId };
  const use = checkSync(MODEL, store, { object: BOT, relation: 'can_use', subject }).allowed;
  // A session-bound credential is refused before the relations: a credential check, not a grant.
  const configure = !actor.sessionBound && checkSync(MODEL, store, { object: BOT, relation: 'can_edit', subject }).allowed;
  return { use, configure, share: configure };
}

/** Whether the caller may see the Bot at all. An archived Bot has no `use`, so only a person who can configure it sees it. */
export function botVisible(bot: BotAccessRow, actor: BotAccessActor, members: readonly BotMemberGrant[]): boolean {
  const access = botAccess(bot, actor, members);
  return access.use || access.configure;
}
