/**
 * A person's own review rules (review v2 C8):
 * `projects.metadata.review_policy.personal[<userId>].rules = PersonalRule[]`.
 *
 * Only kind `auto_merge_path` exists: "changes in this folder, of these
 * document kinds, may merge automatically for me". The auto-merge job reads
 * them later (owner: the auto-merge job): a rule only widens auto-merge for
 * changes its owner started, only inside the workspace limits, never for
 * medium or high risk. Storing a rule changes nothing by itself today.
 *
 * Every write touches one person's list in one statement; other people's rules
 * and every other policy key stay as they are.
 */
import { eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { projectsView, updateProjectRowsReturning } from '../workspaces/rows';
import { fileRiskReason } from './change-request-risk';

export type PersonalRuleSource = 'you' | 'learned' | 'suggested';

export interface PersonalRule {
  id: string;
  kind: 'auto_merge_path';
  path_prefix: string;
  file_kinds: string[];
  enabled: boolean;
  source: PersonalRuleSource;
  created_at: string;
}

export const PERSONAL_RULES_MAX = 50;
export const PERSONAL_RULE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const PREFIX_MAX = 200;
const KINDS_MAX = 20;
const SOURCES: ReadonlySet<string> = new Set(['you', 'learned', 'suggested']);

/** A file of this kind in this folder is content by the risk engine's rules. Pure. */
function isContent(prefix: string, kind: string): boolean {
  return fileRiskReason({ path: `${prefix}x.${kind}`, status: 'A', oldMode: '000000', newMode: '100644' }, 'kortix.yaml') === null;
}

export type PersonalRuleInput =
  | { ok: true; rule: Omit<PersonalRule, 'id' | 'created_at'> }
  | { ok: false; error: string };

/**
 * Validate a rule body. The folder and every kind must be content by the risk
 * engine's rules: no code, no config, no `kortix.yaml`, no folder that steers
 * an agent or runs. Pure.
 */
export function parsePersonalRuleInput(body: Record<string, unknown>): PersonalRuleInput {
  if (body.kind !== undefined && body.kind !== 'auto_merge_path') return { ok: false, error: '`kind` must be "auto_merge_path"' };
  if (typeof body.path_prefix !== 'string') return { ok: false, error: '`path_prefix` is required' };
  let prefix = body.path_prefix.trim().replace(/^\/+/, '');
  if (prefix && !prefix.endsWith('/')) prefix = `${prefix}/`;
  if (!prefix || prefix.length > PREFIX_MAX) return { ok: false, error: `\`path_prefix\` must be a folder of 1 to ${PREFIX_MAX} characters` };
  if (prefix.split('/').some((segment) => segment === '..' || segment === '.')) return { ok: false, error: '`path_prefix` must not contain . or ..' };
  if (!Array.isArray(body.file_kinds) || body.file_kinds.length === 0 || body.file_kinds.length > KINDS_MAX) {
    return { ok: false, error: `\`file_kinds\` must list 1 to ${KINDS_MAX} file kinds` };
  }
  const kinds: string[] = [];
  for (const raw of body.file_kinds) {
    if (typeof raw !== 'string' || !/^[a-z0-9]{1,10}$/i.test(raw.replace(/^\./, ''))) return { ok: false, error: '`file_kinds` must be file extensions such as "md"' };
    const kind = raw.replace(/^\./, '').toLowerCase();
    if (!kinds.includes(kind)) kinds.push(kind);
  }
  if (!isContent(prefix, 'md')) {
    return { ok: false, error: `\`${prefix}\` holds files that run, configure or steer an agent; a rule cannot cover it` };
  }
  const notContent = kinds.filter((kind) => !isContent(prefix, kind));
  if (notContent.length > 0) {
    return { ok: false, error: `Only documents, tables and images can merge automatically; not ${notContent.join(', ')}` };
  }
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') return { ok: false, error: '`enabled` must be true or false' };
  if (body.source !== undefined && (typeof body.source !== 'string' || !SOURCES.has(body.source))) {
    return { ok: false, error: '`source` must be "you", "learned" or "suggested"' };
  }
  return {
    ok: true,
    rule: {
      kind: 'auto_merge_path',
      path_prefix: prefix,
      file_kinds: kinds.sort(),
      enabled: body.enabled !== false,
      source: (body.source as PersonalRuleSource | undefined) ?? 'you',
    },
  };
}

/** The rules stored for one person, malformed entries dropped, oldest first. Pure. */
export function personalRulesOf(metadata: unknown, userId: string): PersonalRule[] {
  const policy = (metadata as Record<string, unknown> | null)?.review_policy as Record<string, unknown> | undefined;
  const personal = policy?.personal as Record<string, unknown> | undefined;
  const mine = personal?.[userId] as Record<string, unknown> | undefined;
  const list = Array.isArray(mine?.rules) ? (mine.rules as unknown[]) : [];
  const rules: PersonalRule[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const r = entry as Record<string, unknown>;
    if (typeof r.id !== 'string' || r.kind !== 'auto_merge_path' || typeof r.path_prefix !== 'string') continue;
    rules.push({
      id: r.id,
      kind: 'auto_merge_path',
      path_prefix: r.path_prefix,
      file_kinds: Array.isArray(r.file_kinds) ? r.file_kinds.filter((k): k is string => typeof k === 'string') : [],
      enabled: r.enabled !== false,
      source: typeof r.source === 'string' && SOURCES.has(r.source) ? (r.source as PersonalRuleSource) : 'you',
      created_at: typeof r.created_at === 'string' ? r.created_at : '',
    });
  }
  return rules.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/** The SQL that sets one person's rule list to `rules(current)`, in one statement. */
function writePersonalList(userId: string, nextList: ReturnType<typeof sql>) {
  const meta = sql`(case when jsonb_typeof(${projectsView.metadata}) = 'object' then ${projectsView.metadata} else '{}'::jsonb end)`;
  const policy = sql`(case when jsonb_typeof(${meta}->'review_policy') = 'object' then ${meta}->'review_policy' else '{}'::jsonb end)`;
  const personal = sql`(case when jsonb_typeof(${policy}->'personal') = 'object' then ${policy}->'personal' else '{}'::jsonb end)`;
  const mine = sql`(case when jsonb_typeof(${personal}->${userId}::text) = 'object' then ${personal}->${userId}::text else '{}'::jsonb end)`;
  return sql`${meta} || jsonb_build_object('review_policy', ${policy} || jsonb_build_object('personal', ${personal} || jsonb_build_object(${userId}::text, ${mine} || jsonb_build_object('rules', ${nextList}))))`;
}

/** The stored list of one person, as SQL (an empty array when absent). */
function currentList(userId: string) {
  return sql`(case when jsonb_typeof(${projectsView.metadata}->'review_policy'->'personal'->${userId}::text->'rules') = 'array' then ${projectsView.metadata}->'review_policy'->'personal'->${userId}::text->'rules' else '[]'::jsonb end)`;
}

/** Read one person's rules; null when the project does not exist. */
export async function readPersonalRules(projectId: string, userId: string): Promise<PersonalRule[] | null> {
  const [row] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  return row ? personalRulesOf(row.metadata, userId) : null;
}

/**
 * Create or replace the person's rule `id` (its `created_at` is kept on a
 * replace). Returns the person's rules after the write, null when the project
 * does not exist.
 */
export async function upsertPersonalRule(
  projectId: string,
  userId: string,
  id: string,
  rule: Omit<PersonalRule, 'id' | 'created_at'>,
  now = new Date(),
): Promise<PersonalRule[] | null> {
  const list = currentList(userId);
  const value = JSON.stringify({ id, ...rule, created_at: now.toISOString() });
  const kept = sql`(select r -> 'created_at' from jsonb_array_elements(${list}) r where r ->> 'id' = ${id} limit 1)`;
  // A replace keeps the first created_at; jsonb_build_object of a NULL is not NULL, so test it.
  const entry = sql`(${value}::jsonb || (case when ${kept} is null then '{}'::jsonb else jsonb_build_object('created_at', ${kept}) end))`;
  const others = sql`(select coalesce(jsonb_agg(r), '[]'::jsonb) from jsonb_array_elements(${list}) r where r ->> 'id' is distinct from ${id})`;
  const [row] = await updateProjectRowsReturning(eq(projectsView.projectId, projectId), {
    metadata: writePersonalList(userId, sql`(${others} || jsonb_build_array(${entry}))`),
  });
  return row ? personalRulesOf(row.metadata, userId) : null;
}

/** Remove the person's rule `id`. Returns `{ removed, rules }`, null when the project does not exist. */
export async function deletePersonalRule(projectId: string, userId: string, id: string): Promise<{ removed: boolean; rules: PersonalRule[] } | null> {
  const before = await readPersonalRules(projectId, userId);
  if (!before) return null;
  if (!before.some((rule) => rule.id === id)) return { removed: false, rules: before };
  const list = currentList(userId);
  const others = sql`(select coalesce(jsonb_agg(r), '[]'::jsonb) from jsonb_array_elements(${list}) r where r ->> 'id' is distinct from ${id})`;
  const [row] = await updateProjectRowsReturning(eq(projectsView.projectId, projectId), { metadata: writePersonalList(userId, others) });
  return row ? { removed: true, rules: personalRulesOf(row.metadata, userId) } : null;
}
