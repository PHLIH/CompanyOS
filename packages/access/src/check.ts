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

/** A store whose tuples are already in memory: `checkSync` reads it without waiting. */
export interface SyncTupleStore extends TupleStore {
  readSync(object: ObjectRef, relation: string): readonly SubjectRef[];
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

export interface CheckQuery {
  object: ObjectRef;
  relation: string;
  subject: SubjectRef;
}

/** One store read the evaluation needs: the subjects of `object#relation@…`. */
interface Read {
  object: ObjectRef;
  relation: string;
}

/** An evaluation yields its store reads and receives their subjects; the driver decides how to read. */
type Evaluation = Generator<Read, CheckResult, readonly SubjectRef[]>;

/**
 * Zanzibar's check, written once for both drivers: follow the relation's
 * rewrite through direct tuples, usersets, computed relations and parents.
 * Each (object, relation) is evaluated once per call; a cycle or a chain
 * deeper than `MAX_DEPTH` denies.
 */
function* evaluate(model: Model, query: CheckQuery): Evaluation {
  const memo = new Map<string, CheckResult>();
  const subject = query.subject;

  function* relationOf(object: ObjectRef, relation: string, depth: number, visiting: ReadonlySet<string>): Evaluation {
    const definition = model[object.type]?.[relation];
    if (!definition || depth > MAX_DEPTH) return DENIED;
    const key = `${formatObject(object)}#${relation}`;
    if (visiting.has(key)) return DENIED;
    const cached = memo.get(key);
    if (cached) return cached;
    const next = new Set(visiting).add(key);
    // Every evaluation in progress is on `visiting`, so the memo is written once the result is known.
    const result = yield* rewrite(object, relation, definition, depth, next);
    memo.set(key, result);
    return result;
  }

  function* rewrite(object: ObjectRef, relation: string, r: Rewrite, depth: number, visiting: ReadonlySet<string>): Evaluation {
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
    }
  }

  return yield* relationOf(query.object, query.relation, 0, new Set());
}

/** Does `subject` have `relation` on `object`? Reads the store as the evaluation asks. */
export async function check(model: Model, store: TupleStore, query: CheckQuery): Promise<CheckResult> {
  const run = evaluate(model, query);
  let step = run.next();
  while (!step.done) step = run.next(await store.read(step.value.object, step.value.relation));
  return step.value;
}

/** `check` over tuples already in memory, without waiting: for a synchronous decider. */
export function checkSync(model: Model, store: SyncTupleStore, query: CheckQuery): CheckResult {
  const run = evaluate(model, query);
  let step = run.next();
  while (!step.done) step = run.next(store.readSync(step.value.object, step.value.relation));
  return step.value;
}

/** A store over a fixed list of tuples (tests, and per-request synthesized tuples). */
export function memoryStore(tuples: readonly Tuple[]): SyncTupleStore {
  const index = new Map<string, SubjectRef[]>();
  for (const t of tuples) {
    const key = `${formatObject(t.object)}#${t.relation}`;
    const list = index.get(key) ?? [];
    list.push(t.subject);
    index.set(key, list);
  }
  const readSync = (object: ObjectRef, relation: string) => index.get(`${formatObject(object)}#${relation}`) ?? [];
  return { read: async (object, relation) => readSync(object, relation), readSync };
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
