-- Migration: gateway_spend_controls
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Spend controls for the LLM gateway (apps/api/src/llm-gateway/budget-rules.ts).
--
--   * gateway_budgets gains targets (model, agent, trigger, source, session,
--     gateway key), `per` ("each member/session/agent/trigger/model") and
--     `origin` (runtime | declared from kortix.yaml). Every new column is
--     nullable or has a constant default: no rewrite, and every existing row
--     reads as before (no target, per null, origin runtime). Old code selects
--     named columns and never sees them.
--   * gateway_budget_period gains 'hour' and 'total'. No code before this
--     release writes them, and the API that writes them ships after this file.
--   * project_llm_routing_policies gains allowed_models (null = every model)
--     and allowed_models_declared. Constant defaults, no rewrite.
--   * gateway_spend_rollup: running spend per (project, UTC day, served model,
--     agent, trigger, source, actor, key), kept by the AFTER INSERT trigger
--     gateway_spend_rollup_add on gateway_request_logs, as gateway_spend_daily
--     is (20261020122531072). Rows per day are bounded by distinct attribute
--     sets, not by sessions. Agent, trigger and source come from
--     project_sessions at insert time (two primary-key reads), through
--     kortix.gateway_session_trigger / gateway_session_source: the one source
--     rule the spend reports read too (shared/session-source.ts).
--   * Trigger order: Postgres fires AFTER ROW triggers in name order.
--     gateway_request_logs_project_audit < gateway_spend_daily_add <
--     gateway_spend_rollup_add, so every insert takes the per-session audit
--     lock, then the daily row, then the rollup row: one lock order, no
--     deadlock. Never rename these triggers to sort differently.
--   * The served-model expression and the cost rule repeat
--     shared/served-model.ts and shared/llm-spend.ts (rowTotalSpendSql), as
--     gateway_spend_daily_add repeats the cost rule.
--   * Days before this migration have no rollup rows. Every day from the first
--     gateway_spend_daily day (or this month) through the install day goes into
--     gateway_spend_rollup_pending_days. Readers sum the log rows while a
--     budget period overlaps a pending day; the gateway-spend-backfill worker
--     recomputes each closed day and removes it. No backfill runs here.
--   * Client roles revoked and RLS on with no policy: only the API reads these.
--
-- ROLL BACK: no down migration (repo policy). A forward migration runs
--   DROP TRIGGER gateway_spend_rollup_add ON kortix.gateway_request_logs;
--   DROP FUNCTION kortix.gateway_spend_rollup_add();
--   DROP TABLE kortix.gateway_spend_rollup, kortix.gateway_spend_rollup_pending_days;
-- after the API that reads them is reverted. The new columns are inert for
-- old code and can stay. Enum values cannot be removed; they are inert too.

-- enum-value-checked: two new values for a new feature; no code path before this release writes or reads them, IF NOT EXISTS makes a re-run (or a faked baseline that already has them) a no-op, and the db-suite tests/migration applies the file to a fresh database.
ALTER TYPE "kortix"."gateway_budget_period" ADD VALUE IF NOT EXISTS 'hour';--> statement-breakpoint
ALTER TYPE "kortix"."gateway_budget_period" ADD VALUE IF NOT EXISTS 'total';--> statement-breakpoint
CREATE TABLE "kortix"."gateway_spend_rollup" (
	"project_id" uuid NOT NULL,
	"day" date NOT NULL,
	"model" text NOT NULL,
	"agent_name" text NOT NULL,
	"trigger_slug" text NOT NULL,
	"source" text NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"key_id" uuid NOT NULL,
	"requests" integer DEFAULT 0 NOT NULL,
	"total_cost" numeric DEFAULT '0' NOT NULL,
	CONSTRAINT "gateway_spend_rollup_pk" PRIMARY KEY("project_id","day","model","agent_name","trigger_slug","source","actor_user_id","key_id")
);
--> statement-breakpoint
CREATE TABLE "kortix"."gateway_spend_rollup_pending_days" (
	"day" date PRIMARY KEY NOT NULL
);
--> statement-breakpoint
ALTER TABLE "kortix"."gateway_budgets" ADD COLUMN "target_model" text;--> statement-breakpoint
ALTER TABLE "kortix"."gateway_budgets" ADD COLUMN "target_agent" text;--> statement-breakpoint
ALTER TABLE "kortix"."gateway_budgets" ADD COLUMN "target_trigger" text;--> statement-breakpoint
ALTER TABLE "kortix"."gateway_budgets" ADD COLUMN "target_source" text;--> statement-breakpoint
ALTER TABLE "kortix"."gateway_budgets" ADD COLUMN "target_session_id" text;--> statement-breakpoint
ALTER TABLE "kortix"."gateway_budgets" ADD COLUMN "target_key_id" uuid;--> statement-breakpoint
ALTER TABLE "kortix"."gateway_budgets" ADD COLUMN "per" text;--> statement-breakpoint
ALTER TABLE "kortix"."gateway_budgets" ADD COLUMN "origin" text DEFAULT 'runtime' NOT NULL;--> statement-breakpoint
ALTER TABLE "kortix"."gateway_budgets" ADD COLUMN "declared_key" text;--> statement-breakpoint
ALTER TABLE "kortix"."project_llm_routing_policies" ADD COLUMN "allowed_models" jsonb;--> statement-breakpoint
ALTER TABLE "kortix"."project_llm_routing_policies" ADD COLUMN "allowed_models_declared" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "kortix"."gateway_spend_rollup" ADD CONSTRAINT "gateway_spend_rollup_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."gateway_budgets" ADD CONSTRAINT "gateway_budgets_per_check" CHECK ("kortix"."gateway_budgets"."per" IS NULL OR "kortix"."gateway_budgets"."per" IN ('member', 'session', 'agent', 'trigger', 'model')) NOT VALID;--> statement-breakpoint
ALTER TABLE "kortix"."gateway_budgets" ADD CONSTRAINT "gateway_budgets_origin_check" CHECK ("kortix"."gateway_budgets"."origin" IN ('runtime', 'declared')) NOT VALID;--> statement-breakpoint
-- The workspace twin of the new foreign key into projects (workspaces design
-- §4, packages/db/scripts/workspaces-twin-foreign-keys.integration.test.ts).
-- NOT VALID: a later file validates it after this transaction commits.
ALTER TABLE "kortix"."gateway_spend_rollup" ADD CONSTRAINT "gateway_spend_rollup_project_id_workspaces_fk"
  FOREIGN KEY ("project_id") REFERENCES "kortix"."workspaces"("workspace_id")
  ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID;--> statement-breakpoint
ALTER TABLE "kortix"."gateway_spend_rollup" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."gateway_spend_rollup_pending_days" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "kortix"."gateway_spend_rollup", "kortix"."gateway_spend_rollup_pending_days" FROM anon, authenticated;--> statement-breakpoint
-- The two source functions carry no SET clause, on purpose: Postgres inlines
-- a plain IMMUTABLE SQL function into the calling query, but calls one with a
-- SET clause once per row. Inlined, a budget read over 40k log rows takes
-- tens of ms instead of 670 ms. Their bodies use only built-ins and
-- schema-qualified names, so search_path cannot change what they do.
--
-- The trigger that started a session: its own, or its parent session's (a
-- worker a trigger session spawned is billed to that trigger). NULL = none.
CREATE FUNCTION kortix.gateway_session_trigger(
  session_initiator text, session_initiator_id text,
  parent_initiator text, parent_initiator_id text
)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $function$
  SELECT coalesce(
    CASE WHEN session_initiator = 'trigger' THEN session_initiator_id END,
    CASE WHEN parent_initiator = 'trigger' THEN parent_initiator_id END
  )
$function$;--> statement-breakpoint
-- What started a session: 'trigger' when a trigger did (itself or its parent),
-- else its initiator type (member, channel, api, system). NULL = unclassified.
CREATE FUNCTION kortix.gateway_session_source(
  session_initiator text, session_initiator_id text,
  parent_initiator text, parent_initiator_id text
)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $function$
  SELECT CASE
    WHEN kortix.gateway_session_trigger(session_initiator, session_initiator_id, parent_initiator, parent_initiator_id) IS NOT NULL
      THEN 'trigger'
    ELSE session_initiator
  END
$function$;--> statement-breakpoint
CREATE FUNCTION kortix.gateway_spend_rollup_add()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_agent text := '';
  v_trigger text := '';
  v_source text := 'unattributed';
BEGIN
  IF NEW.project_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF NEW.session_id IS NOT NULL THEN
    SELECT s.agent_name,
           kortix.gateway_session_trigger(s.initiator_type::text, s.initiator_id, p.initiator_type::text, p.initiator_id),
           kortix.gateway_session_source(s.initiator_type::text, s.initiator_id, p.initiator_type::text, p.initiator_id)
      INTO v_agent, v_trigger, v_source
      FROM kortix.project_sessions s
      LEFT JOIN kortix.project_sessions p ON p.session_id = s.parent_session_id
     WHERE s.session_id = NEW.session_id;
    v_source := coalesce(v_source, 'unknown');
  END IF;
  INSERT INTO kortix.gateway_spend_rollup AS r
    (project_id, day, model, agent_name, trigger_slug, source, actor_user_id, key_id, requests, total_cost)
  VALUES (
    NEW.project_id,
    (NEW.created_at AT TIME ZONE 'UTC')::date,
    regexp_replace(
      coalesce(NEW.served_model, CASE WHEN NEW.provider = 'kortix' THEN NEW.resolved_model ELSE NEW.requested_model END),
      '^kortix/', ''
    ),
    coalesce(v_agent, ''),
    coalesce(v_trigger, ''),
    v_source,
    coalesce(NEW.actor_user_id, '00000000-0000-0000-0000-000000000000'::uuid),
    coalesce(NEW.key_id, '00000000-0000-0000-0000-000000000000'::uuid),
    1,
    NEW.final_cost_precise + CASE
      WHEN coalesce(NEW.billing_mode, CASE WHEN NEW.final_cost_precise > 0 THEN 'credits' ELSE 'none' END) = 'credits'
      THEN 0 ELSE NEW.upstream_cost_precise END
  )
  ON CONFLICT ON CONSTRAINT gateway_spend_rollup_pk DO UPDATE SET
    requests = r.requests + 1,
    total_cost = r.total_cost + excluded.total_cost;
  RETURN NULL;
END;
$function$;--> statement-breakpoint
CREATE TRIGGER gateway_spend_rollup_add
AFTER INSERT ON kortix.gateway_request_logs
FOR EACH ROW
EXECUTE FUNCTION kortix.gateway_spend_rollup_add();--> statement-breakpoint
-- backfill-safe: seeds at most a few hundred date rows into a table created above; the only read is min(day) over gateway_spend_daily (one row per project, day and actor), and no existing table is written.
INSERT INTO kortix.gateway_spend_rollup_pending_days (day)
SELECT generate_series(
  least(
    coalesce((SELECT min(day) FROM kortix.gateway_spend_daily), (now() AT TIME ZONE 'UTC')::date),
    date_trunc('month', now() AT TIME ZONE 'UTC')::date
  ),
  (clock_timestamp() AT TIME ZONE 'UTC')::date,
  interval '1 day'
)::date;
