// The person a session works for: who started it. A session-bound caller acts
// for that person (routes/project-spaces.ts `sessionSpaceEditor`).
import { projectSessions } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../../shared/db';

/** The person a session works for: who started it. Null for a session of no person. */
export async function sessionPerson(projectId: string, sessionId: string): Promise<string | null> {
  const [row] = await db
    .select({ createdBy: projectSessions.createdBy })
    .from(projectSessions)
    .where(and(eq(projectSessions.sessionId, sessionId), eq(projectSessions.projectId, projectId)))
    .limit(1);
  return row?.createdBy ?? null;
}
