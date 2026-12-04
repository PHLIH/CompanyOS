/**
 * Who may view an artifact or change how it is shared, decided by the access
 * model (packages/access, type `artifact`): the row's sharing and the caller's
 * facts become tuples, then `authorize` decides.
 *
 *   created_by_user_id           artifact#owner@user
 *   shared_with_user_ids         artifact#viewer@user, one per user
 *   visibility project | public  artifact#viewer@workspace#member
 *   the caller                   workspace#member (it passed project.artifact.read)
 *   project.artifact.manage      workspace#artifact_manager
 *
 * A private channel's folder is the Drive rule (`onlyVisiblePrivateGrants`):
 * a platform policy denies everyone outside the channel, the owner included.
 * A public link is a credential that the content server checks, not a relation.
 * Who may edit the files is the Drive's folder rule (`mayWrite`), not this.
 */
import { MODEL, authorize, memoryStore, type Policy, type Tuple } from '@kortix/access';
import { privateChannelFolderOf } from '../drives/folders';

export interface ArtifactAccessRow {
  artifactId: string;
  projectId: string;
  root: string;
  visibility: string;
  createdByUserId: string;
  sharedWithUserIds: readonly string[];
}

export interface ArtifactAccessViewer {
  userId: string;
  /** project.artifact.manage. */
  manageAny: boolean;
  /** The private channel folders the caller may see. */
  privateFolders: ReadonlySet<string>;
  /** Every private channel folder of the project. */
  allPrivateFolders: ReadonlySet<string>;
}

type ChannelContext = {
  root: string;
  privateFolders: ReadonlySet<string>;
  allPrivateFolders: ReadonlySet<string>;
};

/** An artifact rooted in a private channel's folder: only the channel's members reach it. */
const PRIVATE_CHANNEL: Policy = {
  name: 'private channel',
  decide: ({ context }) => {
    const c = context as unknown as ChannelContext;
    const folder = privateChannelFolderOf(c.root, c.allPrivateFolders);
    return folder && !c.privateFolders.has(folder) ? 'deny' : undefined;
  },
};

/** The tuples one decision reads: the artifact's sharing and the caller's workspace facts. */
export function artifactTuples(row: ArtifactAccessRow, viewer: Pick<ArtifactAccessViewer, 'userId' | 'manageAny'>): Tuple[] {
  const artifact = { type: 'artifact', id: row.artifactId };
  const workspace = { type: 'workspace', id: row.projectId };
  const tuples: Tuple[] = [
    { object: artifact, relation: 'workspace', subject: workspace },
    { object: artifact, relation: 'owner', subject: { type: 'user', id: row.createdByUserId } },
    { object: workspace, relation: 'member', subject: { type: 'user', id: viewer.userId } },
  ];
  for (const id of row.sharedWithUserIds) tuples.push({ object: artifact, relation: 'viewer', subject: { type: 'user', id } });
  if (row.visibility !== 'private') tuples.push({ object: artifact, relation: 'viewer', subject: { ...workspace, relation: 'member' } });
  if (viewer.manageAny) tuples.push({ object: workspace, relation: 'artifact_manager', subject: { type: 'user', id: viewer.userId } });
  return tuples;
}

/** Does the viewer hold `permission` on the artifact? */
export async function artifactAllows(
  row: ArtifactAccessRow,
  viewer: Pick<ArtifactAccessViewer, 'userId' | 'privateFolders' | 'allPrivateFolders'> & { manageAny?: boolean },
  permission: 'can_view' | 'can_manage',
): Promise<boolean> {
  const context: ChannelContext = { root: row.root, privateFolders: viewer.privateFolders, allPrivateFolders: viewer.allPrivateFolders };
  const result = await authorize(
    { model: MODEL, store: memoryStore(artifactTuples(row, { userId: viewer.userId, manageAny: viewer.manageAny ?? false })), platformPolicies: [PRIVATE_CHANNEL] },
    { subject: { type: 'user', id: viewer.userId }, permission, resource: { type: 'artifact', id: row.artifactId }, context },
  );
  return result.decision === 'allow';
}
