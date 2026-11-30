-- Migration: validate_gateway_spend_twins
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Spend controls, part 4 of 4: validates the workspace twins
-- 20261130194543972 added NOT VALID, after that file committed. VALIDATE takes
-- SHARE UPDATE EXCLUSIVE (inserts continue) and scans two new tables.

ALTER TABLE kortix.gateway_budget_rules VALIDATE CONSTRAINT gateway_budget_rules_project_id_workspaces_fk;
ALTER TABLE kortix.gateway_spend_rollup VALIDATE CONSTRAINT gateway_spend_rollup_project_id_workspaces_fk;
