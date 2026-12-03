/**
 * The shadow comparison of the rollout: where the access model and the role
 * tables disagree on one authorization, log it (ids and the action only), and
 * with `KORTIX_ACCESS_SHADOW_LOG` append it as one JSON line so a test run
 * collects every difference.
 */
import { appendFileSync } from 'node:fs';
import { config } from '../config';
import { logger } from '../lib/logger';

export interface ShadowMismatch {
  accountId: string;
  principal: { type: string; id: string };
  action: string;
  scope: string;
  obj: { type: string; id?: string; resource?: { type: string; id: string } };
  legacy: { allowed: boolean; reason: string };
  model: { allowed: boolean; reason: string };
}

export function reportAccessShadowMismatch(m: ShadowMismatch): void {
  logger.warn('[access] shadow decision differs from the role tables', {
    accountId: m.accountId,
    principalType: m.principal.type,
    principalId: m.principal.id,
    action: m.action,
    scope: m.scope,
    objectType: m.obj.resource?.type ?? m.obj.type,
    legacy: m.legacy.reason,
    model: m.model.reason,
  });
  const file = config.KORTIX_ACCESS_SHADOW_LOG;
  if (file) {
    try {
      appendFileSync(file, `${JSON.stringify(m)}\n`);
    } catch {
      // A missing directory must not fail the request that was being authorized.
    }
  }
}
