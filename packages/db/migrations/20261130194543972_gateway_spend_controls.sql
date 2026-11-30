-- Migration: gateway_spend_controls
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Spend controls for the LLM gateway, part 1 of 4: new tables and functions
-- only. No existing table is altered here, so no lock is taken on a table the
-- gateway writes or reads (the FKs take a brief SHARE ROW EXCLUSIVE on
-- projects and workspaces, which log inserts do not conflict with).
--
--   * gateway_budget_rules holds every budget that code from before this
--     release cannot evaluate: a target, `per`, an `hour` or `total` period, or
--     a kortix.yaml declaration. That code reads only gateway_budgets, so during
--     the rolling deploy and after a rollback it never counts such a row as a
--     whole-workspace limit. gateway_budgets is unchanged.
--   * gateway_spend_rollup: running spend per (project, UTC day, served model,
--     agent, trigger, source, actor, key). Its trigger is part 2
--     (20261130194543980); readers treat a pending day as log rows.
--   * kortix.gateway_session_trigger / gateway_session_source: the one source
--     rule (apps/api/src/shared/session-source.ts).
--   * Client roles revoked and RLS on with no policy: only the API reads these.
--
-- ROLL BACK: no down migration (repo policy). The tables are inert for older
-- code; see the kortix-rollback skill, "Rolling back past spend controls".

CREATE TABLE "kortix"."gateway_budget_rules" (
	"budget_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"scope" text DEFAULT 'project' NOT NULL,
	"subject_user_id" uuid,
	"limit_usd" numeric(12, 4) NOT NULL,
	"period" text DEFAULT 'month' NOT NULL,
	"action" text DEFAULT 'block' NOT NULL,
	"target_model" text,
	"target_agent" text,
	"target_trigger" text,
	"target_source" text,
	"target_session_id" text,
	"target_key_id" uuid,
	"per" text,
	"origin" text DEFAULT 'runtime' NOT NULL,
	"declared_key" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gateway_budget_rules_scope_check" CHECK ("kortix"."gateway_budget_rules"."scope" IN ('project', 'member')),
	CONSTRAINT "gateway_budget_rules_period_check" CHECK ("kortix"."gateway_budget_rules"."period" IN ('hour', 'day', 'week', 'month', 'total')),
	CONSTRAINT "gateway_budget_rules_action_check" CHECK ("kortix"."gateway_budget_rules"."action" IN ('block', 'warn')),
	CONSTRAINT "gateway_budget_rules_per_check" CHECK ("kortix"."gateway_budget_rules"."per" IS NULL OR "kortix"."gateway_budget_rules"."per" IN ('member', 'session', 'agent', 'trigger', 'model')),
	CONSTRAINT "gateway_budget_rules_origin_check" CHECK ("kortix"."gateway_budget_rules"."origin" IN ('runtime', 'declared'))
);
--> statement-breakpoint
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
ALTER TABLE "kortix"."gateway_budget_rules" ADD CONSTRAINT "gateway_budget_rules_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."gateway_spend_rollup" ADD CONSTRAINT "gateway_spend_rollup_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_gateway_budget_rules_project" ON "kortix"."gateway_budget_rules" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_gateway_budget_rules_declared" ON "kortix"."gateway_budget_rules" USING btree ("project_id","declared_key") WHERE "kortix"."gateway_budget_rules"."declared_key" is not null;--> statement-breakpoint
-- Workspace twins of the new foreign keys into projects (workspaces design §4),
-- NOT VALID here; 20261130194544000 validates them after this file commits.
ALTER TABLE "kortix"."gateway_budget_rules" ADD CONSTRAINT "gateway_budget_rules_project_id_workspaces_fk"
  FOREIGN KEY ("project_id") REFERENCES "kortix"."workspaces"("workspace_id")
  ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID;--> statement-breakpoint
ALTER TABLE "kortix"."gateway_spend_rollup" ADD CONSTRAINT "gateway_spend_rollup_project_id_workspaces_fk"
  FOREIGN KEY ("project_id") REFERENCES "kortix"."workspaces"("workspace_id")
  ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID;--> statement-breakpoint
ALTER TABLE "kortix"."gateway_budget_rules" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."gateway_spend_rollup" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."gateway_spend_rollup_pending_days" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "kortix"."gateway_budget_rules", "kortix"."gateway_spend_rollup", "kortix"."gateway_spend_rollup_pending_days" FROM anon, authenticated;--> statement-breakpoint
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
