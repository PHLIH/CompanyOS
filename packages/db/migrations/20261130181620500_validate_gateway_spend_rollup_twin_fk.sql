-- Migration: validate_gateway_spend_rollup_twin_fk
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Validates the constraints 20261130181620475_gateway_spend_controls added
-- NOT VALID, in their own transaction after that one committed. The two
-- gateway_budgets checks scan a table of a few rows per project; every
-- existing row has per NULL and origin 'runtime'. VALIDATE takes SHARE UPDATE EXCLUSIVE on gateway_spend_rollup
-- (inserts from the log trigger continue) and scans it: at most the rows the
-- trigger wrote since the previous file, every one for a live project.
ALTER TABLE kortix.gateway_spend_rollup VALIDATE CONSTRAINT gateway_spend_rollup_project_id_workspaces_fk;
ALTER TABLE kortix.gateway_budgets VALIDATE CONSTRAINT gateway_budgets_per_check;
ALTER TABLE kortix.gateway_budgets VALIDATE CONSTRAINT gateway_budgets_origin_check;
