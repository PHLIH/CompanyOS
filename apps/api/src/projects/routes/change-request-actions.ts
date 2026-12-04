import type { Context } from 'hono';
/** Change request resolution: merge, close, and reopen. */
import { createRoute, z } from '@hono/zod-openapi';
import { PROJECT_ACTIONS } from '../../iam';
import { agentListAllows, getAgentGrant, isProjectSessionPrincipal } from '../../iam/agent-scope';
import { logger } from '../../lib/logger';
import { pathChecks, refusesSelfMerge, secretMergeRefusal, type ConfigCheck } from '../change-request-policy';
import { loadConfigWithFiles, resourceOfPathIn } from '../lib/project-resources';
// Its own module, not the `../git` barrel: several route suites replace the
// barrel wholesale with `mock.module`.
import { classifyMerge, type MergeClassification } from '../change-request-governance';
import { assertNoGrantEscalation } from '../../iam/agent-grant-ceiling';
import { decideAgentBoundaryFor } from '../../connectors/project-policies';
import { actorOf } from '../../iam/actor';
import { actsAsFullIdentity } from '../../iam/person-credential';
import { auth, boundedIssues, errors, json, lenientBody } from '../../openapi';
import { kickProjectTemplatePrebuilds } from '../../snapshots/builder';
import { kickPiPackageBundle } from '../../pi-packages/bundle';
import { resolveManifestPiPackageLists } from '../lib/compile-agent-config';
import {
  closeChangeRequest,
  getCrById,
  markChangeRequestsLanded,
  recordChangeRequestMerge,
  reopenChangeRequest,
  serializeChangeRequest,
} from '../change-requests';
import { wakeGoalForMergedChangeRequest } from '../lib/goal-wake';
import {
  HeadMovedError,
  headRefsLandedIn,
  invalidateProjectMirror,
  MergeConflictError,
  mergeBranches,
  readManifestFromRepo,
} from '../git';
import { assertProjectCapability, loadProjectForUser, projectCapabilityAllowed } from '../lib/access';
import { projectsApp } from '../lib/app';
import { withProjectGitAuth } from '../lib/git';
import { enqueueProjectSnapshot } from '../../git-proxy/project-snapshot';
import { normalizeString } from '../lib/serializers';
import { readJsonObject } from '../../shared/http-body';
import { rethrowDatabaseError } from '../../shared/database-errors';
import { workspaceIdParam } from '../../shared/route-params';
import { ConfigServedFromVolumeError } from '../manifest-io';

/** Checks and merges one request runs when only its base branch moves meanwhile. */
const CR_MERGE_ATTEMPTS = 3;
/** No new attempt starts this late: the API answers every request within 25 s. */
const CR_MERGE_RETRY_WINDOW_MS = 12_000;

export function registerChangeRequestActionsRoutes(): void {
  // POST /v1/projects/:projectId/change-requests/:crId/merge
  // Body: { message?: string }

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/change-requests/{crId}/merge',
      operationId: 'change_requests.merge',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_GITOPS_MERGE,
      'x-kortix-exposure': 'agent',
      tags: ['change-requests'],
      summary: 'Merge a change request',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), crId: z.string() }),
        body: { content: { 'application/json': { schema: lenientBody({
            message: z.string().optional().openapi({ description: 'Merge commit message. Optional; the body itself is optional.' }),
            allow_secrets: z.boolean().optional().openapi({
              description:
                'Merge although the secret check flags what the change adds (409 `CR_SECRET_DETECTED`). A person only: any other credential gets 403 `CR_SECRET_OVERRIDE_REFUSED`. A change the check could not read in full needs no override from a person; it is recorded in `metadata.secret_scan_skipped`.',
            }),
          }) } } },
      },
      responses: {
        200: json(z.any(), '`{change_request, merge, also_merged}`. `also_merged` lists the other open requests on the same base whose commits the merge carried; each is now merged.'),
        ...errors(403, 404, 409, 422, 502, 503),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const crId = c.req.param('crId');
      const body = await readJsonObject(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);

      // Who may merge: whoever holds project.gitops.merge (managers), or a
      // person who edits some resource of the workspace: the checks below then
      // ask, per changed path, for the resource it belongs to (an editor of
      // agent Sales merges a change to Sales alone). A custom role can OMIT
      // project.gitops.merge to take merging away from a department.
      if (!(await mergesAsEditor(c, loaded.userId, loaded.row.accountId, projectId))) {
        await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE);
      }

      // Per-agent gate: merging a CR lands code on the base branch — the canonical
      // destructive action. An agent-session token must be granted
      // `project.gitops.merge` (default-deny). `project.cr.merge` was the same
      // capability under a second name and is gone from the catalog (spec §2.4); a
      // manifest still spelling it that way is rewritten on input by
      // `canonicalizeGrantActions`. Non-agent tokens (human dashboard / laptop
      // CLI) pass through.

      const cr = await getCrById(crId, projectId);
      if (!cr) return c.json({ error: 'Change request not found' }, 404);
      if (cr.status !== 'open') {
        return c.json({ error: `Change request is ${cr.status}` }, 409);
      }

      // An explicit agent grant permits self merge. A session with no list
      // (ungoverned) keeps the protection.
      const agentGrant = getAgentGrant(c);
      if (
        refusesSelfMerge({
          actingSessionId: (c.get('sessionId') as string | null | undefined) ?? null,
          originSessionId: cr.originSessionId ?? null,
          hasExplicitMergeGrant: agentGrant !== null
            && agentListAllows(agentGrant, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE),
        })
      ) {
        return c.json(
          {
            error:
              `Change request #${cr.number} was opened by this session. ` +
              'Self merge requires an explicit project.gitops.merge grant in kortix.yaml.',
            code: 'CR_SELF_MERGE_REFUSED',
          },
          403,
        );
      }

      const customMessage = normalizeString(body.message);
      const allowSecrets = body.allow_secrets === true;
      const projectForGit = await withProjectGitAuth(loaded.row);

      // The check reads the base tip, and the merge refuses a base that moved
      // since it read it (`expectedBaseSha`). Agents push to the base all the
      // time, so a moved base runs the whole check again against the new tip
      // and merges again, while the request deadline leaves room. A head that
      // moved still answers 409: the person checked a different push.
      const startedAt = Date.now();
      let change!: MergeClassification;
      let result!: Awaited<ReturnType<typeof mergeBranches>>;
      for (let attempt = 1; ; attempt += 1) {
        // Classify the change before it lands, for every principal. A change to
        // `agents`, `default_agent`, `triggers`, `connectors`, `policies` or
        // `policy` needs the permission the direct route for that change
        // asserts: a merge never does what its merger could not do directly. A
        // person's built-in role holds them; a custom role may not (the API
        // takes one without them), and an agent's kortix_permissions list is
        // flat. The classification also reads what the change's commits add,
        // for the secret check below. Both read one head commit, and the merge
        // lands exactly that commit.
        try {
          change = await classifyMerge(projectForGit, cr);
        } catch (err) {
          // The error's name and code only: a manifest parse error quotes the
          // line it failed on, and that line can hold a key.
          logger.warn('[cr-merge] could not read the change to classify the merge; refusing it', {
            cr: cr.number,
            error: err instanceof Error ? err.name : typeof err,
            code: (err as { code?: unknown } | null)?.code ?? null,
          });
          // Header inline, never `c.header(...)` first — same race as the
          // journal 429 (KRTX-2737): the deadline may have answered already.
          return c.json(
            {
              error:
                `Could not read change request #${cr.number} to check what it changes. ` +
                'The merge was not applied. Retry it.',
              code: 'CR_GOVERNANCE_UNVERIFIED',
              action: PROJECT_ACTIONS.PROJECT_GITOPS_MERGE,
            },
            503,
            { 'Retry-After': '5' },
          );
        }
        // Per changed resource, like CODEOWNERS: an agent's block or prompt file
        // needs that agent, a skill's folder that skill; every other path needs
        // project.gitops.merge.
        for (const check of await mergeChecks(loaded.row, change)) {
          await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, check.action, check.resource);
        }
        // And a merging agent grants only what it holds (iam/agent-grant-ceiling.ts).
        await assertNoGrantEscalation(c, projectId, change.grantsBefore, change.grantsAfter);
        // And an agent never changes what agents may access (`agents.<name>.access`).
        if (agentGrant?.agent && change.accessChanged) {
          return c.json(
            {
              error: `Change request #${cr.number} changes agents.<name>.access. A person merges it.`,
              code: 'access_change_needs_person',
            },
            403,
          );
        }
        // And a merging agent configures another agent only by a relation on
        // it (apps/api/src/access/); a merge it could not read may change any.
        if (agentGrant?.agent) {
          const targets = change.agentsChanged ?? ['*'];
          const { personBehindActor } = await import('../../access/agent-boundary');
          const onBehalfOfUserId = await personBehindActor(await actorOf(c, loaded.row.accountId));
          const boundary = await decideAgentBoundaryFor(projectId, agentGrant, targets, { accountId: loaded.row.accountId, onBehalfOfUserId });
          if (boundary.action !== 'always_run') {
            const others = targets.filter((name) => name !== agentGrant.agent);
            return c.json(
              {
                error:
                  `Change request #${cr.number} changes ${others.includes('*') ? 'config this agent could not check' : `the config of ${others.join(', ')}`}. ` +
                  'A person merges it, or gives this agent Can edit on those agents (each agent\'s Share).',
                code: 'agent_boundary',
                decision: boundary.action,
                agents: others,
              },
              403,
            );
          }
        }

        // Secret check: a key the change's commits add would reach the base
        // branch and its history, and a change the scan could not read in full
        // is not clean. A person who checked it may merge anyway
        // (`allow_secrets`); an agent session may not. A finding names file,
        // line, commit and rule, never the value.
        // Only the person's full identity overrides: a browser session or a
        // personal key bound to no workspace. Never a session, a service
        // account, a workspace key or an OAuth token (iam/person-credential.ts).
        const actorIsPerson =
          !isProjectSessionPrincipal(c) &&
          actsAsFullIdentity(c.get('authType') as string | undefined, await actorOf(c, loaded.row.accountId));
        const refusal = secretMergeRefusal({
          crNumber: cr.number,
          baseRef: cr.baseRef,
          scan: change.secrets,
          actorIsPerson,
          allowSecrets,
        });
        if (refusal) return c.json(refusal.body, refusal.status);
        // Manifest gate: a CR cannot merge if the would-be-merged manifest doesn't
        // validate against the canonical schema. We read the manifest from the HEAD
        // branch (what's about to be merged), preferring kortix.yaml over kortix.yml.
        // If the head doesn't have a manifest, that's fine: it still merges. The same validator runs in the CLI's
        // `kortix ship` pre-flight, so CLI users see the same diagnostic before push.
        try {
          const { validateManifest, manifestCandidatePaths, ManifestImportError } = await import('@kortix/manifest-schema');
          // `found.content` is the MERGED document when the head declares
          // `imports:`, so the gate validates what the platform will actually run.
          // A broken import (missing file, duplicate name, cycle) blocks the merge
          // with the same 422 a schema violation gets.
          const found = await readManifestFromRepo(
            projectForGit,
            manifestCandidatePaths(projectForGit.manifestPath),
            change.manifestRef,
          ).catch((err: unknown) => {
            if (err instanceof ManifestImportError) return { importError: err.message } as const;
            throw err;
          });
          if (found && 'importError' in found) {
            return c.json(
              {
                error: 'Manifest validation failed — merge blocked.',
                code: 'MANIFEST_INVALID',
                ...boundedIssues([{ path: 'imports', message: found.importError, severity: 'error' }]),
              },
              422,
            );
          }
          if (found && found.content.trim()) {
            // The root text carries line numbers; a merged `imports:` document has none to give.
            const verdict = validateManifest(found.imports ? found.imports.raw : found.content);
            if (!verdict.valid) {
              return c.json(
                {
                  error: 'Manifest validation failed — merge blocked.',
                  code: 'MANIFEST_INVALID',
                  ...boundedIssues(verdict.issues),
                },
                422,
              );
            }
          }
        } catch (err) {
          // Manifest absent on this branch (404 in the mirror) is fine; surface
          // anything else as a 502 so the user knows something else is broken.
          const msg = err instanceof Error ? err.message : String(err);
          if (!/(not found|enoent|404)/i.test(msg)) {
            return c.json({ error: `Failed to read the manifest from head branch: ${msg}` }, 502);
          }
        }

        try {
          result = await mergeBranches(projectForGit, cr.baseRef, cr.headRef, {
            message: customMessage ?? `Merge CR #${cr.number}: ${cr.title}`,
            authorName: 'Kortix',
            authorEmail: 'noreply@kortix.ai',
            expectedHeadSha: change.headSha,
            expectedBaseSha: change.baseSha,
          });
        } catch (error) {
          if (error instanceof HeadMovedError) {
            if (error.expected === change.baseSha && attempt < CR_MERGE_ATTEMPTS && Date.now() - startedAt < CR_MERGE_RETRY_WINDOW_MS) {
              logger.info('[cr-merge] the base branch moved during the check; checking again', { cr: cr.number, attempt });
              continue;
            }
            return c.json({ error: error.message, code: error.code }, 409);
          }
          if (error instanceof ConfigServedFromVolumeError) {
            // The first five refused paths, as the message names them.
            return c.json({ error: error.message, code: error.code, paths: error.paths.slice(0, 5) }, 409);
          }
          if (error instanceof MergeConflictError) {
            return c.json(
              {
                error: error.message,
                code: error.code,
                conflicts: error.conflicts,
              },
              409,
            );
          }
          rethrowDatabaseError(error);
          return c.json(
            {
              error: error instanceof Error ? error.message : 'Merge failed',
            },
            409,
          );
        }
        break;
      }

      // What lets a person's merge through is recorded on the request and
      // logged: a finding they overrode, or a check that could not read it all.
      // Never a value.
      const at = new Date().toISOString();
      const secretOverride =
        change.secrets.total > 0
          ? {
              by: loaded.userId,
              at,
              findings: change.secrets.findings.map(({ commit, file, line, rule }) => ({ commit, file, line, rule })),
              findings_total: change.secrets.total,
              ...(change.secrets.unscanned ? { unscanned: change.secrets.unscanned } : {}),
            }
          : null;
      const secretScanSkipped =
        !secretOverride && change.secrets.unscanned ? { reason: change.secrets.unscanned, by: loaded.userId, at } : null;
      if (secretOverride) {
        logger.warn('[cr-merge] a person merged past the secret check', {
          projectId,
          cr: cr.number,
          userId: loaded.userId,
          rules: [...new Set(secretOverride.findings.map((f) => f.rule))],
          findings: secretOverride.findings_total,
          unscanned: change.secrets.unscanned ?? null,
        });
      }
      if (secretScanSkipped) {
        logger.warn('[cr-merge] a person merged a change the secret check could not read', {
          projectId,
          cr: cr.number,
          userId: loaded.userId,
          reason: secretScanSkipped.reason,
        });
      }

      // The base tip moved server-side (no proxy push saw it): queue the project
      // snapshot archive for the exact merged SHA so the next fresh session
      // boots from S3. Fire-and-forget; the merge is already durable.
      void enqueueProjectSnapshot({
        projectId: loaded.row.projectId,
        ref: cr.baseRef,
        commitSha: result.base_sha_after,
        repoUrl: loaded.row.repoUrl,
      }).catch((err) => {
        console.warn('[project-snapshot] enqueue after merge failed', {
          projectId: loaded.row.projectId,
          error: err instanceof Error ? err.message : String(err),
        });
      });

      // crId here is whatever the caller sent (a UUID, a number, "#233"):
      // bind the write to the RESOLVED row's canonical id, never the raw path
      // param — a numeric id that matched above must not 22P02 this update
      // after the merge has already landed. A close that raced this merge
      // loses to it (the code is on the base branch); a second merge of the
      // same request that raced this one records nothing and answers 409.
      const merged = await recordChangeRequestMerge(cr.crId, {
        mergedAt: new Date(),
        mergedBy: loaded.userId,
        mergeCommitSha: result.merge_commit_sha,
        // Capture the SHAs that were active at merge time. head_commit_sha
        // is the head commit the merge landed (mergeBranches refuses any
        // other), not the merge commit and not the row's cached tip, which
        // can lag a late push: the merged-CR diff re-renders base...head.
        headCommitSha: change.headSha,
        baseCommitSha: result.base_sha_before,
      }, secretOverride || secretScanSkipped
        ? {
            ...(secretOverride ? { secret_override: secretOverride } : {}),
            ...(secretScanSkipped ? { secret_scan_skipped: secretScanSkipped } : {}),
          }
        : undefined);
      if (!merged.applied) {
        return c.json({ error: 'Change request is merged' }, 409);
      }
      const row = merged.row;

      // The merge can carry other open requests' commits (the requests below
      // it in a stack, or a second request on the same branch): they landed
      // too (KRTX-3371). The merge is durable, so a failure here only logs.
      const alsoMerged = await markChangeRequestsLanded({
        projectId,
        baseRef: cr.baseRef,
        exceptCrId: cr.crId,
        mergedBy: loaded.userId,
        merge: result,
        resolveLanded: (headRefs) => headRefsLandedIn(projectForGit, result.base_sha_after, headRefs),
      }).catch((error: unknown) => {
        logger.warn('[cr-merge] could not mark the requests the merge carried', {
          projectId,
          error: error instanceof Error ? error.message : String(error),
        });
        return [];
      });

      invalidateProjectMirror(projectId);
      // SEAM (Triggers, "change request merged" source): a merge wakes the
      // goal the CR's origin session works on (lib/goal-wake.ts). Best-effort.
      void wakeGoalForMergedChangeRequest({ project: loaded.row, changeRequest: cr }).catch((error: unknown) =>
        logger.warn('[cr-merge] goal wake failed', { projectId, error: error instanceof Error ? error.message : String(error) }),
      );
      // Each merged request is a `change_request.merged` event: every trigger it
      // matches runs, and the CR's origin session gets its one merge notice
      // (lib/change-request-triggers.ts). Best-effort and not awaited: the merge
      // is durable and its response must not wait on it.
      void import('../lib/change-request-triggers')
        .then(({ emitChangeRequestsMerged }) =>
          emitChangeRequestsMerged(loaded.row, [
            {
              cr_id: cr.crId,
              number: cr.number,
              title: cr.title,
              base_ref: cr.baseRef,
              head_ref: cr.headRef,
              merge_commit_sha: result.merge_commit_sha,
            },
            ...alsoMerged.map((other) => ({ cr_id: other.cr_id, number: other.number, base_ref: cr.baseRef, merge_commit_sha: result.merge_commit_sha })),
          ], cr.originSessionId),
        )
        .catch(() => {});
      // The merge moved the CR's base branch. Sessions on it converge.
      void import('../lib/config-convergence-triggers')
        .then((triggers) => triggers.notifyBaseBranchMoved(projectId, cr.baseRef, 'change-request-merge'))
        .catch(() => {});

      // A merged CR may have edited a `sandbox.templates` Dockerfile or spec.
      // Reconcile this project's own templates and pre-build any whose identity
      // drifted, so the next session boots off cache instead of a cold build. The
      // platform default is global (built at startup), so it's deliberately not
      // touched here. Best-effort, never blocks the merge response.
      kickProjectTemplatePrebuilds(projectForGit, {
        accountId: loaded.row.accountId,
        source: 'cr-merge',
      });

      // A merged CR may have changed kortix.yaml `harnesses.pi` (top level or an
      // agent's): build every distinct agent package list now, so the next pi
      // session downloads its bundle instead of booting without its packages.
      // Agents with the same list share one build. Best-effort, never blocks.
      void resolveManifestPiPackageLists(projectForGit, cr.baseRef).then((lists) => {
        for (const packages of lists) kickPiPackageBundle(packages, { projectId, source: 'cr-merge' });
      });

      // A merged CR may have edited kortix.yaml's `connectors:` list. The connector DB
      // cache (what the gateway + dashboard read) is derived from the manifest, so
      // reconcile it from the new tip — best-effort, never blocks the merge
      // response. The manifest in git stays the source of truth either way; the
      // periodic sweep is the backstop if this best-effort call fails.
      void import('../../connectors/sync')
        .then(({ syncProjectConnectors }) => syncProjectConnectors(projectId, loaded.row.accountId))
        .then((res) => {
          if (res.errors.length) {
            console.warn('[change-requests] connector reconcile had errors', projectId, res.errors);
          }
        })
        .catch((err) =>
          console.warn(
            '[change-requests] connector reconcile failed',
            projectId,
            err instanceof Error ? err.message : err,
          ),
        );

      return c.json({
        change_request: serializeChangeRequest(row),
        merge: result,
        also_merged: alsoMerged,
      });
    },
  );

  // POST /v1/projects/:projectId/change-requests/:crId/close

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/change-requests/{crId}/close',
      operationId: 'change_requests.close',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_GITOPS_PUSH,
      'x-kortix-exposure': 'agent',
      tags: ['change-requests'],
      summary: 'Close a change request',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), crId: z.string() }),
      },
      responses: {
        200: json(z.any(), 'OK'),
        ...errors(404, 409),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const crId = c.req.param('crId');
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      // Managing a CR's lifecycle is part of the change-request capability,
      // `project.gitops.push`, for humans and agents alike.
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_PUSH);

      const cr = await getCrById(crId, projectId);
      if (!cr) return c.json({ error: 'Change request not found' }, 404);
      if (cr.status === 'merged') {
        return c.json({ error: 'Cannot close a merged change request' }, 409);
      }

      // Bind the write to the resolved row's canonical id (see the merge route).
      const closed = await closeChangeRequest(cr.crId, loaded.userId);
      if (!closed.applied) {
        // The row moved after the read: a merge that raced the close wins,
        // and a close that raced another close answers with that close.
        const now = await getCrById(cr.crId, projectId);
        if (now?.status === 'closed') return c.json(serializeChangeRequest(now));
        return c.json({ error: 'Cannot close a merged change request' }, 409);
      }
      const row = closed.row;
      return c.json(serializeChangeRequest(row));
    },
  );

  // POST /v1/projects/:projectId/change-requests/:crId/reopen

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/change-requests/{crId}/reopen',
      operationId: 'change_requests.reopen',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_GITOPS_PUSH,
      'x-kortix-exposure': 'agent',
      tags: ['change-requests'],
      summary: 'Reopen a change request',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), crId: z.string() }),
      },
      responses: {
        200: json(z.any(), 'OK'),
        ...errors(404, 409),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const crId = c.req.param('crId');
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      // Managing a CR's lifecycle is part of the change-request capability,
      // `project.gitops.push`, for humans and agents alike.
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_PUSH);

      const cr = await getCrById(crId, projectId);
      if (!cr) return c.json({ error: 'Change request not found' }, 404);
      if (cr.status !== 'closed') {
        return c.json({ error: `Cannot reopen a ${cr.status} change request` }, 409);
      }

      // Bind the write to the resolved row's canonical id (see the merge route).
      const reopened = await reopenChangeRequest(cr.crId);
      if (!reopened.applied) {
        const now = await getCrById(cr.crId, projectId);
        return c.json({ error: `Cannot reopen a ${now?.status ?? cr.status} change request` }, 409);
      }
      const row = reopened.row;
      return c.json(serializeChangeRequest(row));
    },
  );
}

/**
 * May this caller start a merge without project.gitops.merge? Only a person
 * (not an agent or a key acting as one) who holds an owner or editor relation
 * in the workspace: `mergeChecks` then decides per changed resource.
 */
async function mergesAsEditor(c: Context, userId: string, accountId: string, projectId: string): Promise<boolean> {
  if (await projectCapabilityAllowed(c, userId, accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE)) return false;
  if (isProjectSessionPrincipal(c) || c.get('authType') === 'service_account') return false;
  const { holdsEditRelation } = await import('../../access/resource-step');
  const { groupIdsOfUser } = await import('../../iam/group-read');
  return holdsEditRelation(projectId, userId, (await groupIdsOfUser(userId)).map((g) => g.groupId));
}

/**
 * Every check a merge needs: the manifest's (`manifestChecks`), one per
 * changed agent prompt file or skill folder, and project.gitops.merge for any
 * other path, or when git could not list the paths.
 */
async function mergeChecks(row: Parameters<typeof loadConfigWithFiles>[0], change: MergeClassification): Promise<ConfigCheck[]> {
  const config = await loadConfigWithFiles(row).catch(() => null);
  const paths = change.changedPaths && config ? pathChecks(change.changedPaths, resourceOfPathIn(config), change.manifestPaths) : null;
  const workspaceWide = paths === null || paths.unmapped.length > 0;
  return [...change.checks, ...(paths?.checks ?? []), ...(workspaceWide ? [{ action: PROJECT_ACTIONS.PROJECT_GITOPS_MERGE }] : [])];
}
