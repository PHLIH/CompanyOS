/** Who a text mentions: its `@` tokens, and the people and agents they name. The calendar reads these. */
import { isMyKortixAgentName } from '@kortix/shared';
import { loadProjectRosterIds } from './project-access-view';
import { resolveUserIdentities } from './user-identity';

/** The `@` tokens in a message, lowercased: `@3f2a1b9c`, `@builder`, `@all`. */
export function mentionTokens(text: string): Set<string> {
  const out = new Set<string>();
  // `@ada@example.test` is one token: a person is mentioned by email too.
  for (const match of text.matchAll(/(?:^|[^\w@])@([a-z0-9][a-z0-9._+-]{1,63}(?:@[a-z0-9.-]+[a-z0-9])?)/gi)) out.add(match[1]!.toLowerCase().replace(/[._+-]+$/, ''));
  return out;
}

export interface PostMention {
  /** The `@token` as written, without `@`, lowercased. */
  token: string;
  kind: 'person' | 'agent';
  /** A person's user id; null for an agent. */
  userId: string | null;
  /** What the chip shows: the display name, or the agent's name. */
  label: string;
}

/** A person as a mention may name them. */
export interface MentionCandidate {
  userId: string;
  displayName: string | null;
  email: string | null;
}

/** A name as one `@` token: `Ana Lima` → `ana-lima`. */
const slug = (name: string) => name.toLowerCase().trim().replace(/[^a-z0-9._@+-]+/g, '-').replace(/^-+|-+$/g, '');

/**
 * The mentions of a text (pure): each `@token` that names a person (display
 * name as a slug, the email, or its local part) or an agent of the project.
 * A token names at most one person; an ambiguous one names nobody. `@all` and
 * `@here` are never mentions.
 */
export function resolveMentions(text: string, people: readonly MentionCandidate[], agents: readonly string[]): PostMention[] {
  const out: PostMention[] = [];
  for (const token of mentionTokens(text)) {
    if (token === 'all' || token === 'here') continue;
    const hits = people.filter((p) => {
      const email = p.email?.toLowerCase() ?? '';
      const names = [p.displayName ? slug(p.displayName) : '', email, email.split('@')[0] ?? ''].filter(Boolean);
      return names.includes(token);
    });
    if (hits.length === 1) {
      const person = hits[0]!;
      out.push({ token, kind: 'person', userId: person.userId, label: person.displayName?.trim() || (person.email?.split('@')[0] ?? token) });
      continue;
    }
    const agent = agents.find((name) => slug(name) === token || (token === 'kortix' && isMyKortixAgentName(name)));
    if (agent) out.push({ token, kind: 'agent', userId: null, label: agent });
  }
  return out;
}

/** The project's people as mention candidates. */
export async function projectMentionCandidates(project: { accountId: string; projectId: string }): Promise<MentionCandidate[]> {
  const { ids } = await loadProjectRosterIds({ row: project });
  const identities = await resolveUserIdentities([...ids]);
  return [...ids].map((userId) => {
    const who = identities.get(userId);
    return { userId, displayName: who?.displayName ?? null, email: who?.email ?? null };
  });
}
