-- Migration: gateway_spend_rollup_trigger
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Spend controls, part 2 of 4: the AFTER INSERT trigger that keeps
-- gateway_spend_rollup, alone in its own file.
--
--   * Lock order: a log INSERT locks gateway_request_logs, then (in its
--     triggers) gateway_spend_daily and gateway_spend_rollup. This file takes
--     gateway_request_logs first, explicitly, and touches no other hot table,
--     so it cannot hold a lock an admission needs while it waits for the log
--     table (MIGRATIONS.md "Lock in the writers' order"). CREATE TRIGGER needs
--     SHARE ROW EXCLUSIVE: log inserts wait at most for this short file.
--   * Trigger order: Postgres fires AFTER ROW triggers in name order.
--     gateway_request_logs_project_audit < gateway_spend_daily_add <
--     gateway_spend_rollup_add: one row-lock order for every insert. Never
--     rename these triggers to sort differently.
--   * The served-model expression and the cost rule repeat
--     shared/served-model.ts and shared/llm-spend.ts (rowTotalSpendSql).
--   * Pending days: every UTC day from 2026-10-01 (SPEND_TRACKING_START in
--     apps/api/src/llm-gateway/budget-rules.ts: where a `total` budget starts
--     counting) through the install day. The gateway-spend-backfill worker
--     recomputes each closed day, newest first; readers sum the log rows of a
--     pending day only. No backfill runs here.
--
-- ROLL BACK: a forward migration runs
--   DROP TRIGGER gateway_spend_rollup_add ON kortix.gateway_request_logs;
--   DROP FUNCTION kortix.gateway_spend_rollup_add();

LOCK TABLE kortix.gateway_request_logs IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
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
-- backfill-safe: seeds one row per UTC day since 2026-10-01 (61 rows on 2026-11-30) into a table created by 20261130194543972; no existing table is read or written.
INSERT INTO kortix.gateway_spend_rollup_pending_days (day)
SELECT generate_series(
  '2026-10-01'::date,
  greatest('2026-10-01'::date, (clock_timestamp() AT TIME ZONE 'UTC')::date),
  interval '1 day'
)::date
ON CONFLICT DO NOTHING;
