-- Migration: routing_allowed_models
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Spend controls, part 3 of 4: the routing policy's allowed models, alone in
-- its own file. ADD COLUMN with a constant default (or none) rewrites nothing;
-- it holds ACCESS EXCLUSIVE on project_llm_routing_policies for the catalog
-- change only and takes no other lock. Older code selects named columns and
-- never reads them.
--
-- ROLL BACK: the columns are inert for older code and can stay.

ALTER TABLE "kortix"."project_llm_routing_policies" ADD COLUMN "allowed_models" jsonb;--> statement-breakpoint
ALTER TABLE "kortix"."project_llm_routing_policies" ADD COLUMN "allowed_models_declared" boolean DEFAULT false NOT NULL;
