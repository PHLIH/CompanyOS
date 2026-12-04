/**
 * Session visibility and sharing decide through the access model
 * (packages/access, type `session`). This file proves the move changed no
 * verdict: `legacy` below is the decision code as it was before the move,
 * frozen, and every case compares it with the exported function.
 *
 * The cases are the full product of the inputs each decision reads, plus a
 * named table of the cases the rules distinguish.
 */
import { describe, expect, test } from 'bun:test';
import {
  agentSessionStanding,
  isProjectSessionVisibleTo,
  isSessionVisibleTo,
  mayManageSessionLifecycle,
  mayManageSessionSharing,
  mayPublishTurn,
  sharingChangeKeepsEditorAccess,
  type SecretGrant,
  type SessionNarrowingContext,
  type SessionOwnershipContext,
  type SessionVisibility,
  type ShareSubject,
} from './share';

/* ─── The decisions before the move (frozen; do not edit) ─────────────────── */

const legacy = (() => {
  function isSessionTargetVisibleToCaller(ownership: SessionNarrowingContext): boolean {
    const binding = ownership.boundCredentialSessionId !== undefined ? ownership.boundCredentialSessionId : ownership.callerSessionId;
    return !(ownership.origin === 'backend' && binding != null && binding !== ownership.sessionId);
  }

  function isSessionVisibleTo(visibility: SessionVisibility, ownerId: string | null, grants: SecretGrant[], subject: ShareSubject, ownership: SessionNarrowingContext): boolean {
    if (!isSessionTargetVisibleToCaller(ownership)) return false;
    if (ownerId && ownerId === subject.userId) return true;
    if (visibility === 'project') return true;
    if (visibility === 'restricted') {
      for (const g of grants) {
        if (g.principalType === 'member' && g.principalId === subject.userId) return true;
        if (g.principalType === 'group' && subject.groupIds.includes(g.principalId)) return true;
      }
    }
    return false;
  }

  function isTriggerCreatedSessionMetadata(metadata: unknown): boolean {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false;
    const record = metadata as Record<string, unknown>;
    return typeof record.source === 'string' && record.source.startsWith('trigger:') && record.trigger_kind === 'git' && typeof record.trigger_slug === 'string' && record.trigger_slug.length > 0;
  }

  function isTriggerRunSession(session: { metadata: unknown; initiatorType?: string | null }): boolean {
    return session.initiatorType === 'trigger' || isTriggerCreatedSessionMetadata(session.metadata);
  }

  function agentSessionStanding(boundCredentialSessionId: string | null, row: { sessionId: string; metadata: unknown; visibility: string }, visibleByRules: boolean, ancestor = false): { isOwner: boolean; visible: boolean } {
    const meta = (row.metadata ?? {}) as Record<string, unknown>;
    const isOwner = boundCredentialSessionId !== null && (row.sessionId === boundCredentialSessionId || meta.spawned_by_session === boundCredentialSessionId);
    return { isOwner, visible: isOwner || ancestor || (row.visibility === 'project' && visibleByRules) };
  }

  function isProjectSessionVisibleTo(
    visibility: SessionVisibility,
    ownerId: string | null,
    grants: SecretGrant[],
    subject: ShareSubject,
    ownership: SessionOwnershipContext,
    context: { metadata: unknown; initiatorType?: string | null; canManageProject: boolean; accountSessionOversight?: boolean; spaceVisible: boolean },
  ): boolean {
    if (!isSessionTargetVisibleToCaller(ownership)) return false;
    if (!context.spaceVisible) return ownership.boundCredentialSessionId === null && context.accountSessionOversight === true;
    if (agentSessionStanding(ownership.boundCredentialSessionId, { sessionId: ownership.sessionId, metadata: context.metadata, visibility }, true).isOwner) return true;
    if (ownership.boundCredentialSessionId === null && context.accountSessionOversight === true) return true;
    if (ownership.boundCredentialSessionId === null && context.canManageProject && isTriggerRunSession(context)) return true;
    return isSessionVisibleTo(visibility, ownerId, grants, subject, ownership);
  }

  function mayManageSessionSharing(input: { isOwner: boolean; canManageProject: boolean; ownerIsMachine: boolean }): boolean {
    if (input.isOwner) return true;
    return input.canManageProject && input.ownerIsMachine;
  }

  function mayManageSessionLifecycle(input: { isOwner: boolean; canManageProject: boolean }): boolean {
    return input.isOwner || input.canManageProject;
  }

  function mayPublishTurn(input: { isHuman: boolean; canRead: boolean; isOwner: boolean; isManager: boolean }): 'allow' | 'not_found' | 'not_human' | 'not_owner_or_manager' {
    if (!input.canRead) return 'not_found';
    if (!input.isHuman) return 'not_human';
    return input.isOwner || input.isManager ? 'allow' : 'not_owner_or_manager';
  }

  function sharingChangeKeepsEditorAccess(input: { isOwner: boolean; visibility: SessionVisibility; grants: SecretGrant[]; subject: ShareSubject }): boolean {
    if (input.isOwner) return true;
    if (input.visibility === 'project') return true;
    if (input.visibility === 'restricted') {
      return input.grants.some(
        (grant) => (grant.principalType === 'member' && grant.principalId === input.subject.userId) || (grant.principalType === 'group' && input.subject.groupIds.includes(grant.principalId)),
      );
    }
    return false;
  }
  return { isSessionTargetVisibleToCaller, isSessionVisibleTo, agentSessionStanding, isProjectSessionVisibleTo, mayManageSessionSharing, mayManageSessionLifecycle, mayPublishTurn, sharingChangeKeepsEditorAccess };
})();

/* ─── Synthetic inputs ────────────────────────────────────────────────────── */

const SESSION = 'ses-target';
const CALLER = 'user-caller';
const OTHER = 'user-other';
const MACHINE = 'sa-trigger-agent';
const GROUP = 'group-caller';
const CALLER_SUBJECT: ShareSubject = { userId: CALLER, groupIds: [GROUP] };

const VISIBILITIES: SessionVisibility[] = ['private', 'project', 'restricted'];
const OWNERS = { caller: CALLER, other: OTHER, machine: MACHINE, none: null } as const;
const GRANTS: Record<string, SecretGrant[]> = {
  none: [],
  member: [{ principalType: 'member', principalId: CALLER }],
  group: [{ principalType: 'group', principalId: GROUP }],
  others: [{ principalType: 'member', principalId: OTHER }, { principalType: 'group', principalId: 'group-other' }],
};
/** The caller's credential: a person (no binding, or a Supabase login session id), or a session token. */
const CREDENTIALS: Record<string, { callerSessionId: string | null; bound: string | null; spawnedBy?: string }> = {
  person: { callerSessionId: null, bound: null },
  personWithLoginSession: { callerSessionId: 'supabase-login-1', bound: null },
  ownToken: { callerSessionId: SESSION, bound: SESSION },
  spawnerToken: { callerSessionId: 'ses-parent', bound: 'ses-parent', spawnedBy: 'ses-parent' },
  otherToken: { callerSessionId: 'ses-other', bound: 'ses-other', spawnedBy: 'ses-parent' },
};
const TRIGGER: Record<string, { metadata: Record<string, unknown>; initiatorType: string | null }> = {
  none: { metadata: {}, initiatorType: null },
  created: { metadata: { source: 'trigger:scheduler', trigger_kind: 'git', trigger_slug: 'daily' }, initiatorType: 'user' },
  worker: { metadata: {}, initiatorType: 'trigger' },
  partialMarker: { metadata: { source: 'trigger:scheduler', trigger_kind: 'git' }, initiatorType: null },
};
const ORIGINS = ['user', 'backend'] as const;
const BOOLS = [false, true] as const;
const OVERSIGHT = [undefined, false, true] as const;

/** Every input combination `isProjectSessionVisibleTo` reads. */
function* visibilityCases() {
  for (const visibility of VISIBILITIES)
    for (const [ownerName, ownerId] of Object.entries(OWNERS))
      for (const [grantName, grants] of Object.entries(GRANTS))
        for (const [credName, cred] of Object.entries(CREDENTIALS))
          for (const origin of ORIGINS)
            for (const [triggerName, trigger] of Object.entries(TRIGGER))
              for (const canManageProject of BOOLS)
                for (const accountSessionOversight of OVERSIGHT)
                  for (const spaceVisible of BOOLS) {
                    const metadata = cred.spawnedBy ? { ...trigger.metadata, spawned_by_session: cred.spawnedBy } : trigger.metadata;
                    yield {
                      name: `${visibility} owner=${ownerName} grants=${grantName} cred=${credName} origin=${origin} trigger=${triggerName} manage=${canManageProject} oversight=${accountSessionOversight} spaceVisible=${spaceVisible}`,
                      args: [
                        visibility,
                        ownerId,
                        grants,
                        CALLER_SUBJECT,
                        { origin, sessionId: SESSION, callerSessionId: cred.callerSessionId, boundCredentialSessionId: cred.bound },
                        { metadata, initiatorType: trigger.initiatorType, canManageProject, accountSessionOversight, spaceVisible },
                      ] as Parameters<typeof isProjectSessionVisibleTo>,
                    };
                  }
}

/* ─── The named cases ─────────────────────────────────────────────────────── */

type Row = [name: string, args: Parameters<typeof isProjectSessionVisibleTo>, expected: boolean];
const PERSON: SessionOwnershipContext = { origin: 'user', sessionId: SESSION, callerSessionId: null, boundCredentialSessionId: null };
const OWN_TOKEN: SessionOwnershipContext = { origin: 'user', sessionId: SESSION, callerSessionId: SESSION, boundCredentialSessionId: SESSION };
const OTHER_TOKEN: SessionOwnershipContext = { origin: 'user', sessionId: SESSION, callerSessionId: 'ses-other', boundCredentialSessionId: 'ses-other' };
const ctx = (over: Partial<Parameters<typeof isProjectSessionVisibleTo>[5]> = {}): Parameters<typeof isProjectSessionVisibleTo>[5] => ({
  metadata: {},
  initiatorType: null,
  canManageProject: false,
  spaceVisible: true,
  ...over,
});
const NAMED: Row[] = [
  ['the creator opens a private session', ['private', CALLER, [], CALLER_SUBJECT, PERSON, ctx()], true],
  ['a member does not open another member’s private session', ['private', OTHER, [], CALLER_SUBJECT, PERSON, ctx()], false],
  ['every member opens a project-wide session', ['project', OTHER, [], CALLER_SUBJECT, PERSON, ctx()], true],
  ['a granted member opens a restricted session', ['restricted', OTHER, GRANTS.member!, CALLER_SUBJECT, PERSON, ctx()], true],
  ['a member of a granted group opens a restricted session', ['restricted', OTHER, GRANTS.group!, CALLER_SUBJECT, PERSON, ctx()], true],
  ['a member with no grant does not open a restricted session', ['restricted', OTHER, GRANTS.others!, CALLER_SUBJECT, PERSON, ctx()], false],
  ['grant rows on a private session grant nothing', ['private', OTHER, GRANTS.member!, CALLER_SUBJECT, PERSON, ctx()], false],
  ['an admin with oversight on opens a private session', ['private', OTHER, [], CALLER_SUBJECT, PERSON, ctx({ accountSessionOversight: true })], true],
  ['an admin with oversight off does not', ['private', OTHER, [], CALLER_SUBJECT, PERSON, ctx({ accountSessionOversight: false })], false],
  ['oversight opens a session in a hidden private channel', ['private', OTHER, [], CALLER_SUBJECT, PERSON, ctx({ accountSessionOversight: true, spaceVisible: false })], true],
  ['the creator does not open a session in a hidden private channel', ['private', CALLER, [], CALLER_SUBJECT, PERSON, ctx({ spaceVisible: false })], false],
  ['a session token does not use its launcher’s oversight', ['private', OTHER, [], CALLER_SUBJECT, OTHER_TOKEN, ctx({ accountSessionOversight: true })], false],
  ['a manager opens a private trigger run', ['private', MACHINE, [], CALLER_SUBJECT, PERSON, ctx({ canManageProject: true, initiatorType: 'trigger' })], true],
  ['a manager does not open a private human session', ['private', OTHER, [], CALLER_SUBJECT, PERSON, ctx({ canManageProject: true })], false],
  ['a session token does not use its launcher’s manager standing', ['private', MACHINE, [], CALLER_SUBJECT, OTHER_TOKEN, ctx({ canManageProject: true, initiatorType: 'trigger' })], false],
  ['a session token opens its own session', ['private', MACHINE, [], CALLER_SUBJECT, OWN_TOKEN, ctx()], true],
  ['a session token opens a session it spawned', ['private', MACHINE, [], CALLER_SUBJECT, OTHER_TOKEN, ctx({ metadata: { spawned_by_session: 'ses-other' } })], true],
  ['a session token does not open its own session in a hidden channel', ['private', MACHINE, [], CALLER_SUBJECT, OWN_TOKEN, ctx({ spaceVisible: false })], false],
  ['a session token opens what its person may open', ['project', OTHER, [], CALLER_SUBJECT, OTHER_TOKEN, ctx()], true],
  ['a session token does not reach a sibling backend session', ['project', CALLER, [], CALLER_SUBJECT, { ...OTHER_TOKEN, origin: 'backend' }, ctx()], false],
  ['a person with a login session id opens a backend session', ['private', CALLER, [], CALLER_SUBJECT, { ...PERSON, origin: 'backend', callerSessionId: 'supabase-login-1' }, ctx()], true],
];

/* ─── The comparisons ─────────────────────────────────────────────────────── */

describe('isProjectSessionVisibleTo through the access model', () => {
  for (const [name, args, expected] of NAMED) {
    test(name, () => {
      expect(legacy.isProjectSessionVisibleTo(...args)).toBe(expected);
      expect(isProjectSessionVisibleTo(...args)).toBe(expected);
    });
  }

  test('every input combination: the same verdict as before', () => {
    const mismatches: string[] = [];
    let count = 0;
    for (const c of visibilityCases()) {
      count++;
      if (isProjectSessionVisibleTo(...c.args) !== legacy.isProjectSessionVisibleTo(...c.args)) mismatches.push(c.name);
    }
    expect(count).toBe(3 * 4 * 4 * 5 * 2 * 4 * 2 * 3 * 2);
    expect(mismatches).toEqual([]);
  });
});

describe('isSessionVisibleTo through the access model', () => {
  test('every input combination: the same verdict as before', () => {
    const narrowings: SessionNarrowingContext[] = [
      { origin: 'user', sessionId: SESSION, callerSessionId: null },
      { origin: 'backend', sessionId: SESSION, callerSessionId: 'ses-other' },
      { origin: 'backend', sessionId: SESSION, callerSessionId: 'ses-other', boundCredentialSessionId: null },
      { origin: 'backend', sessionId: SESSION, callerSessionId: null, boundCredentialSessionId: SESSION },
    ];
    const mismatches: string[] = [];
    for (const visibility of VISIBILITIES)
      for (const [ownerName, ownerId] of Object.entries(OWNERS))
        for (const [grantName, grants] of Object.entries(GRANTS))
          for (const [i, narrowing] of narrowings.entries()) {
            if (isSessionVisibleTo(visibility, ownerId, grants, CALLER_SUBJECT, narrowing) !== legacy.isSessionVisibleTo(visibility, ownerId, grants, CALLER_SUBJECT, narrowing)) {
              mismatches.push(`${visibility} owner=${ownerName} grants=${grantName} narrowing=${i}`);
            }
          }
    expect(mismatches).toEqual([]);
  });
});

describe('agentSessionStanding through the access model', () => {
  test('every input combination: the same standing as before', () => {
    const mismatches: string[] = [];
    for (const [credName, cred] of Object.entries(CREDENTIALS))
      for (const metadata of [{}, { spawned_by_session: 'ses-parent' }, { spawned_by_session: 42 }, null, ['ses-parent']])
        for (const visibility of VISIBILITIES)
          for (const visibleByRules of BOOLS)
            for (const ancestor of BOOLS) {
              const row = { sessionId: SESSION, metadata, visibility };
              const now = agentSessionStanding(cred.bound, row, visibleByRules, ancestor);
              const before = legacy.agentSessionStanding(cred.bound, row, visibleByRules, ancestor);
              if (now.isOwner !== before.isOwner || now.visible !== before.visible) {
                mismatches.push(`cred=${credName} metadata=${JSON.stringify(metadata)} ${visibility} rules=${visibleByRules} ancestor=${ancestor}`);
              }
            }
    expect(mismatches).toEqual([]);
  });
});

describe('sharing and management through the access model', () => {
  test('mayManageSessionSharing: owner, manager × machine owner', () => {
    for (const isOwner of BOOLS)
      for (const canManageProject of BOOLS)
        for (const ownerIsMachine of BOOLS) {
          const input = { isOwner, canManageProject, ownerIsMachine };
          expect([input, mayManageSessionSharing(input)]).toEqual([input, legacy.mayManageSessionSharing(input)]);
        }
  });

  test('mayManageSessionLifecycle: owner or manager', () => {
    for (const isOwner of BOOLS)
      for (const canManageProject of BOOLS) {
        const input = { isOwner, canManageProject };
        expect([input, mayManageSessionLifecycle(input)]).toEqual([input, legacy.mayManageSessionLifecycle(input)]);
      }
  });

  test('mayPublishTurn: read, human, owner or manager', () => {
    for (const isHuman of BOOLS)
      for (const canRead of BOOLS)
        for (const isOwner of BOOLS)
          for (const isManager of BOOLS) {
            const input = { isHuman, canRead, isOwner, isManager };
            expect([input, mayPublishTurn(input)]).toEqual([input, legacy.mayPublishTurn(input)]);
          }
  });

  test('sharingChangeKeepsEditorAccess: owner × new visibility × grants', () => {
    for (const isOwner of BOOLS)
      for (const visibility of VISIBILITIES)
        for (const [grantName, grants] of Object.entries(GRANTS)) {
          const input = { isOwner, visibility, grants, subject: CALLER_SUBJECT };
          expect([isOwner, visibility, grantName, sharingChangeKeepsEditorAccess(input)]).toEqual([isOwner, visibility, grantName, legacy.sharingChangeKeepsEditorAccess(input)]);
        }
  });
});
