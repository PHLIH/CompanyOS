import { check, formatObject, formatSubject, formatTuple, type ObjectRef, type SubjectRef, type Tuple, type TupleStore } from './check';
import type { Model } from './model';

export type Decision = 'allow' | 'deny' | 'ask';

export interface AuthorizeInput {
  /** Who acts: a person or an agent. */
  subject: SubjectRef;
  /**
   * The person the subject acts for: who started the session, the trigger's
   * owner, the key's creator. Null when the subject acts for itself.
   */
  onBehalfOf?: SubjectRef | null;
  /** The permission asked for (`can_edit` …). */
  permission: string;
  resource: ObjectRef;
  /** What policies read: the operation, its arguments, the session's trust, the path (api, connector, git, mount). */
  context?: Readonly<Record<string, unknown>>;
}

/**
 * A condition on top of the relations. It can only tighten: deny, or ask a
 * person first. Platform policies are code and cannot be loosened; workspace
 * policies come from the workspace's configuration.
 */
export interface Policy {
  name: string;
  decide(input: AuthorizeInput): Exclude<Decision, 'allow'> | undefined;
}

export interface Step {
  step: 'policy' | 'relation' | 'delegation';
  name: string;
  outcome: Decision;
  /** The tuples that granted a relation, as `type:id#relation@subject`. */
  path?: string[];
}

export interface AuthorizeResult {
  decision: Decision;
  /** One line a person can read. */
  reason: string;
  steps: Step[];
  /** On ask: who may approve (subjects with `can_manage` on the resource). */
  approvers?: { resource: ObjectRef; permission: 'can_manage' };
}

const STRICTNESS: Record<Decision, number> = { allow: 0, ask: 1, deny: 2 };
const stricter = (a: Decision, b: Decision): Decision => (STRICTNESS[b] > STRICTNESS[a] ? b : a);

/**
 * The one decision. In order:
 *  1. platform policies (deny or ask; cannot be loosened),
 *  2. the subject's relation to the resource (none → deny),
 *  3. delegation: the person the subject acts for needs it too (none → ask),
 *  4. workspace policies (deny or ask),
 * and the strictest outcome wins.
 */
export async function authorize(
  deps: { model: Model; store: TupleStore; platformPolicies?: readonly Policy[]; workspacePolicies?: readonly Policy[] },
  input: AuthorizeInput,
): Promise<AuthorizeResult> {
  const steps: Step[] = [];
  let decision: Decision = 'allow';
  const target = `${input.permission} on ${formatObject(input.resource)}`;

  for (const policy of deps.platformPolicies ?? []) {
    const outcome = policy.decide(input);
    if (!outcome) continue;
    steps.push({ step: 'policy', name: policy.name, outcome });
    decision = stricter(decision, outcome);
    if (outcome === 'deny') return { decision, reason: `${policy.name}: ${formatSubject(input.subject)} may not ${target}`, steps };
  }

  const own = await check(deps.model, deps.store, { object: input.resource, relation: input.permission, subject: input.subject });
  steps.push({ step: 'relation', name: formatSubject(input.subject), outcome: own.allowed ? 'allow' : 'deny', path: own.path.map(formatTuple) });
  if (!own.allowed) return { decision: 'deny', reason: `${formatSubject(input.subject)} has no ${target}`, steps };

  if (input.onBehalfOf) {
    const delegator = await check(deps.model, deps.store, { object: input.resource, relation: input.permission, subject: input.onBehalfOf });
    const outcome: Decision = delegator.allowed ? 'allow' : 'ask';
    steps.push({ step: 'delegation', name: formatSubject(input.onBehalfOf), outcome, path: delegator.path.map(formatTuple) });
    decision = stricter(decision, outcome);
  }

  for (const policy of deps.workspacePolicies ?? []) {
    const outcome = policy.decide(input);
    if (!outcome) continue;
    steps.push({ step: 'policy', name: policy.name, outcome });
    decision = stricter(decision, outcome);
  }

  if (decision === 'deny') {
    const by = steps.find((s) => s.outcome === 'deny');
    return { decision, reason: `${by?.name ?? 'a policy'}: ${formatSubject(input.subject)} may not ${target}`, steps };
  }
  if (decision === 'ask') {
    const by = steps.find((s) => s.outcome === 'ask');
    const reason =
      by?.step === 'delegation'
        ? `${formatSubject(input.onBehalfOf!)}, for whom ${formatSubject(input.subject)} acts, has no ${target}: a person who manages it approves`
        : `${by?.name ?? 'a policy'}: a person approves ${target}`;
    return { decision, reason, steps, approvers: { resource: input.resource, permission: 'can_manage' } };
  }
  return { decision, reason: `${formatSubject(input.subject)} has ${target} through ${own.path.map(formatTuple).join(' → ')}`, steps };
}

/** The steps of a decision as lines, for the CLI and denial bodies. */
export function explain(result: AuthorizeResult): string[] {
  return [
    `${result.decision}: ${result.reason}`,
    ...result.steps.map((s) => `  ${s.step} ${s.name}: ${s.outcome}${s.path && s.path.length > 0 ? ` (${s.path.join(' → ')})` : ''}`),
  ];
}

export type { Tuple };
