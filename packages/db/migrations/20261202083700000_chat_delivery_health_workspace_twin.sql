-- Migration: chat_delivery_health_workspace_twin
-- R2a twins are SQL-managed because Drizzle cannot express deferred foreign keys.
-- Preserve the projects FK's cascade and the external platform workspace_id.
-- NOT VALID avoids a historical scan; R2b validates the workspace twins.
set lock_timeout = '2s';
set statement_timeout = '30s';

ALTER TABLE kortix.chat_delivery_health
  ADD CONSTRAINT chat_delivery_health_project_id_workspaces_fk
  FOREIGN KEY (project_id) REFERENCES kortix.workspaces (workspace_id)
  ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID;
