/**
 * A session-bound credential for flows: the shape a sandbox's own
 * KORTIX_TOKEN has, seeded in the database so no flow provisions a sandbox.
 */
import { randomUUID } from 'node:crypto';
import type { FlowContext } from '../core/types';
import { lockProjectFirst } from './token-binding-lock';

export type Db = {
  query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: T[] }>;
  end(): Promise<void>;
};

export async function openDb(ctx: FlowContext): Promise<Db> {
  const { Client } = await import('pg');
  const databaseUrl = ctx.env.databaseUrl as string;
  const local = databaseUrl.includes('localhost') || databaseUrl.includes('127.0.0.1');
  const db = new Client({ connectionString: databaseUrl, ssl: local ? false : { rejectUnauthorized: false } });
  await db.connect();
  return db as unknown as Db;
}

/**
 * A running session with a live sandbox row and a session-bound credential,
 * the shape a sandbox's own KORTIX_TOKEN has. The token is minted as a plain
 * PAT and bound in the database, so it carries no agent grant — the shape of a
 * session in a project that declares no agents.
 */
export async function seedBoundSession(
  ctx: FlowContext,
  db: Db,
  project: { id: string; accountId?: string },
  label: string,
  branchName = 'main',
  /** `project_sessions.created_by`: the launcher half of repository access. Default: the owner. */
  createdBy?: string,
): Promise<{ sessionId: string; tokenId: string; token: string }> {
  const ownerUserId = ctx.P.OWNER.userId!;
  const accountId = project.accountId ?? ctx.P.OWNER.accountId!;
  const sessionId = randomUUID();
  const minted = await ctx.client.as(ctx.P.OWNER).post('/v1/accounts/tokens', { name: `${label} ${sessionId.slice(0, 8)}` });
  minted.status(201);
  const credential = minted.json<{ token_id: string; secret_key: string }>();
  await db.query(
    `INSERT INTO kortix.project_sessions
       (session_id, account_id, project_id, branch_name, agent_name, status, created_by, visibility)
     VALUES ($1, $2, $3, $5, 'kortix', 'running', $4, 'private')`,
    [sessionId, accountId, project.id, createdBy ?? ownerUserId, branchName],
  );
  await db.query(
    `INSERT INTO kortix.session_sandboxes (sandbox_id, session_id, account_id, project_id, status)
     VALUES ($1::uuid, $1, $2, $3, 'active')`,
    [sessionId, accountId, project.id],
  );
  await db.query(
    lockProjectFirst(`UPDATE kortix.account_tokens
        SET account_id = $2, user_id = $3, project_id = $4, session_id = $5
      WHERE token_id = $1`),
    [credential.token_id, accountId, ownerUserId, project.id, sessionId],
  );
  return { sessionId, tokenId: credential.token_id, token: credential.secret_key };
}

export async function dropBoundSession(db: Db, seeded: { sessionId: string; tokenId: string } | null) {
  if (!seeded) return;
  await db.query('DELETE FROM kortix.account_tokens WHERE token_id = $1', [seeded.tokenId]).catch(() => {});
  await db.query('DELETE FROM kortix.session_sandboxes WHERE sandbox_id = $1::uuid', [seeded.sessionId]).catch(() => {});
  await db.query('DELETE FROM kortix.project_sessions WHERE session_id = $1', [seeded.sessionId]).catch(() => {});
}
