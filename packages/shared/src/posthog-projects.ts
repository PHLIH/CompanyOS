/**
 * The two PostHog projects (EU Cloud) and which deployment may send to which.
 * Decision 2026-12-07: dev and staging report to a project in a separate
 * PostHog organization, so their events can never reach production's numbers.
 * Before 2026-11-06 dev and staging sent with the production key, and only an
 * `environment` property kept their events apart.
 *
 * - Production: organization "Kortix", project 334925. kortix.com,
 *   loopmaxxing.sh, production mobile builds and the prod API send here.
 * - Dev and staging: organization "Kortix Dev", project POSTHOG_DEV_PROJECT_ID.
 *   dev.kortix.com, staging.kortix.com and the dev and staging APIs send here,
 *   tagged `environment=dev` or `environment=staging`. A local run may opt in
 *   with this key and reports as `local`.
 *
 * Project keys are public, write-only keys: every visitor's browser receives
 * them. The web client picks the key by host (`apps/web/src/lib/analytics/
 * posthog-config.ts`); the API reads it from POSTHOG_PROJECT_KEY and refuses a
 * key that belongs to the other side (`posthogKeyAllowed`).
 */

/** Organization "Kortix", project 334925: production only. */
export const POSTHOG_PRODUCTION_KEY = 'phc_nPL2v9FLjKUyXvaabr4tdvCCRTCUw4nUt6GqsnAeTAHs';
export const POSTHOG_PRODUCTION_PROJECT_ID = 334925;

/** Organization "Kortix Dev": dev, staging and opted-in local runs. */
export const POSTHOG_DEV_KEY = 'phc_x7FxPZtx4Svdwx2FJoXjhefsT4wgShEn9aCcpZGHQZkg';
export const POSTHOG_DEV_PROJECT_ID = 387053;

/** The `environment` property every event carries. */
export type PostHogEnvironment = 'production' | 'staging' | 'dev' | 'local' | 'preview';

/**
 * Whether a deployment of `environment` may send with `key`. Every environment
 * except production refuses the production key, so a copied secret cannot put
 * dev data into production. Production refuses the dev key, so customer events
 * never reach the project that agents read.
 */
export function posthogKeyAllowed(environment: PostHogEnvironment, key: string): boolean {
  return environment === 'production' ? key !== POSTHOG_DEV_KEY : key !== POSTHOG_PRODUCTION_KEY;
}
