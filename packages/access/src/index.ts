export { MODEL, computed, direct, fromParent, intersection, permissionsOf, union, type Model, type Rewrite, type TypeDefinition } from './model';
export {
  MAX_DEPTH,
  check,
  checkSync,
  formatObject,
  formatSubject,
  formatTuple,
  memoryStore,
  unionStore,
  parseTuple,
  type CheckQuery,
  type CheckResult,
  type ObjectRef,
  type SubjectRef,
  type SyncTupleStore,
  type Tuple,
  type TupleStore,
} from './check';
export { authorize, explain, type AuthorizeInput, type AuthorizeResult, type Decision, type Policy, type Step } from './authorize';
