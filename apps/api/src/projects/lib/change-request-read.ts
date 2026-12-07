/**
 * The one read test for a change request. GET, the diff and the merge
 * preview resolve the request through it, and so does every action on one
 * request: merge, revert, close, reopen, edit and request-changes. An action
 * never reaches, nor answers with, a request its caller may not read.
 *
 * A request reads its two branches, so it is readable only when the caller
 * may open both (`refsVisible`). A session branch is named by its session id;
 * the file, commit and eval routes read a branch of a session the caller may
 * not open as a ref that does not exist, and session create refuses it as a base.
 *
 * Its own module, not a route file: both change request route files call it,
 * and a route module never imports another route module.
 */
import type { SQL } from 'drizzle-orm';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { changeRequestRowsVisible, getCrById } from '../change-requests';
import { assertProjectCapability } from './access';
import { projectReadView } from './project-read-view';

/**
 * A change request this caller may read: `project.gitops.read`, and for a
 * non-manager only a CR they opened or whose origin session they may open;
 * for every caller, only a CR whose base and head branches they may open.
 * Null answers 404, the same as a CR that does not exist.
 */
export async function readableCr(
  c: Parameters<typeof projectReadView>[0],
  loaded: Parameters<typeof projectReadView>[1],
  crId: string,
) {
  const projectId = loaded.row.projectId;
  await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_READ);
  const cr = await getCrById(crId, projectId);
  if (!cr) return null;
  const view = await projectReadView(c, loaded);
  if (!(await view.allows({ sessionId: cr.originSessionId, createdBy: cr.createdBy }))) return null;
  return (await view.refsVisible(cr.baseRef, cr.headRef)) ? cr : null;
}

/**
 * The same read test over many requests, as SQL (`changeRequestRowsVisible`):
 * what an answer about other requests may name. Undefined: the full view.
 */
export async function changeRequestReadFilter(
  c: Parameters<typeof projectReadView>[0],
  loaded: Parameters<typeof projectReadView>[1],
): Promise<SQL | undefined> {
  return changeRequestRowsVisible(await projectReadView(c, loaded));
}
