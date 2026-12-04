import type { Model, Rewrite } from './model';

/** A resource: `agent:<workspace>/<name>`, `workspace:<id>` … */
export interface ObjectRef {
  type: string;
  id: string;
}

/** A subject: `user:<id>`, `agent:<id>`, or a userset such as `group:<id>#member`. */
export interface SubjectRef {
  type: string;
  id: string;
  relation?: string;
}

/** `object#relation@subject`. */
export interface Tuple {
  object: ObjectRef;
  relation: string;
  subject: SubjectRef;
}

/** Where tuples come from: the database in the API, an array in tests. */
export interface TupleStore {
  /** The subjects of the direct tuples `object#relation@…`. */
  read(object: ObjectRef, relation: string): Promise<readonly SubjectRef[]>;
}

export interface CheckResult {
  allowed: boolean;
  /** The tuples that grant it, outermost first; empty when not allowed. */
  path: Tuple[];
}

/** Relation hops a check follows before it gives up (a deny). */
export const MAX_DEPTH = 12;

const DENIED: CheckResult = { allowed: false, path: [] };

export const formatObject = (o: ObjectRef) => `${o.type}:${o.id}`;
export const formatSubject = (s: SubjectRef) => `${s.type}:${s.id}${s.relation ? `#${s.relation}` : ''}`;
export const formatTuple = (t: Tuple) => `${formatObject(t.object)}#${t.relation}@${formatSubject(t.subject)}`;

const sameSubject = (a: SubjectRef, b: SubjectRef) => a.type === b.type && a.id === b.id && (a.relation ?? '') === (b.relation ?? '');

/** A store whose reads return at once: `checkSync` reads it (per-decision tuples built in memory). */
export interface SyncTupleStore {
  read(object: ObjectRef, relation: string): readonly SubjectRef[];
}

type CheckQuery = { object: ObjectRef; relation: string; subject: SubjectRef };
/** One store read the evaluator asks for; the driver answers with the subjects. */
type Read = { object: ObjectRef; relation: string };

/**
 * Zanzibar's check as one evaluator for both drivers: it yields each store
 * read, and `check` (async store) or `checkSync` (sync store) answers it. It
 * follows the relation's rewrite through direct tuples, usersets, computed
 * relations, parents and intersections. Each (object, relation) is evaluated
 * once per call; a cycle or a chain deeper than `MAX_DEPTH` denies.
 */
function* evaluate(model: Model, query: CheckQuery): Generator<Read, CheckResult, readonly SubjectRef[]> {
  const memo = new Map<string, CheckResult>();
  const subject = query.subject;

  function* relationOf(object: ObjectRef, relation: string, depth: number, visiting: ReadonlySet<string>): Generator<Read, CheckResult, readonly SubjectRef[]> {
    const definition = model[object.type]?.[relation];
    if (!definition || depth > MAX_DEPTH) return DENIED;
    const key = `${formatObject(object)}#${relation}`;
    if (visiting.has(key)) return DENIED;
    const cached = memo.get(key);
    if (cached) return cached;
    const result = yield* rewrite(object, relation, definition, depth, new Set(visiting).add(key));
    memo.set(key, result);
    return result;
  }

  function* rewrite(object: ObjectRef, relation: string, r: Rewrite, depth: number, visiting: ReadonlySet<string>): Generator<Read, CheckResult, readonly SubjectRef[]> {
    switch (r.kind) {
      case 'direct': {
        for (const s of yield { object, relation }) {
          // A tuple whose subject type the model does not allow here grants nothing.
          if (!r.types.includes(s.relation ? `${s.type}#${s.relation}` : s.type)) continue;
          const tuple: Tuple = { object, relation, subject: s };
          if (sameSubject(s, subject)) return { allowed: true, path: [tuple] };
          if (s.relation) {
            const via = yield* relationOf({ type: s.type, id: s.id }, s.relation, depth + 1, visiting);
            if (via.allowed) return { allowed: true, path: [tuple, ...via.path] };
          }
        }
        return DENIED;
      }
      case 'computed':
        return yield* relationOf(object, r.relation, depth + 1, visiting);
      case 'fromParent': {
        for (const parent of yield { object, relation: r.tupleset }) {
          if (parent.relation) continue;
          const via = yield* relationOf({ type: parent.type, id: parent.id }, r.relation, depth + 1, visiting);
          if (via.allowed) return { allowed: true, path: [{ object, relation: r.tupleset, subject: parent }, ...via.path] };
        }
        return DENIED;
      }
      case 'union': {
        for (const child of r.children) {
          const result = yield* rewrite(object, relation, child, depth, visiting);
          if (result.allowed) return result;
        }
        return DENIED;
      }
      case 'intersection': {
        const path: Tuple[] = [];
        for (const child of r.children) {
          const result = yield* rewrite(object, relation, child, depth, visiting);
          if (!result.allowed) return DENIED;
          path.push(...result.path);
        }
        return { allowed: true, path };
      }
    }
  }

  return yield* relationOf(query.object, query.relation, 0, new Set());
}

/** Does `subject` have `relation` on `object`? Reads the store as the evaluator asks. */
export async function check(model: Model, store: TupleStore, query: CheckQuery): Promise<CheckResult> {
  const run = evaluate(model, query);
  let step = run.next();
  while (!step.done) step = run.next(await store.read(step.value.object, step.value.relation));
  return step.value;
}

/** `check` over a store that answers at once: a decision on per-request tuples, with no promise. */
export function checkSync(model: Model, store: SyncTupleStore, query: CheckQuery): CheckResult {
  const run = evaluate(model, query);
  let step = run.next();
  while (!step.done) step = run.next(store.read(step.value.object, step.value.relation));
  return step.value;
}

/** A sync store over a fixed list of tuples. */
export function memoryIndex(tuples: readonly Tuple[]): SyncTupleStore {
  const index = new Map<string, SubjectRef[]>();
  for (const t of tuples) {
    const key = `${formatObject(t.object)}#${t.relation}`;
    const list = index.get(key) ?? [];
    list.push(t.subject);
    index.set(key, list);
  }
  return { read: (object, relation) => index.get(`${formatObject(object)}#${relation}`) ?? [] };
}

/** A store over a fixed list of tuples (tests, and per-request synthesized tuples). */
export function memoryStore(tuples: readonly Tuple[]): TupleStore {
  const index = memoryIndex(tuples);
  return { read: async (object, relation) => index.read(object, relation) };
}

/** Every source in one store: the subjects of each are concatenated. */
export function unionStore(...stores: readonly TupleStore[]): TupleStore {
  return {
    read: async (object, relation) => (await Promise.all(stores.map((s) => s.read(object, relation)))).flat(),
  };
}

/** Parse `type:id#relation@type:id[#relation]`, the notation of tests and `explain`. */
export function parseTuple(text: string): Tuple {
  const match = /^([a-z_]+):([^#@]+)#([a-z_]+)@([a-z_]+):([^#@]+)(?:#([a-z_]+))?$/.exec(text.trim());
  if (!match) throw new Error(`Not a tuple: ${text}`);
  const [, objectType, objectId, relation, subjectType, subjectId, subjectRelation] = match;
  return {
    object: { type: objectType!, id: objectId! },
    relation: relation!,
    subject: { type: subjectType!, id: subjectId!, ...(subjectRelation ? { relation: subjectRelation } : {}) },
  };
}
