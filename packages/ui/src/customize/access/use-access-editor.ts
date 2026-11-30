'use client';

/**
 * The unsaved access edits of one page: per row (a connector on the agent
 * page, an agent on a connector's Agents tab), the accounts it runs as and
 * their rules, or null for off. One Save writes every changed row.
 */

import type { AccessConnector, AgentConnectorAccessCell } from '@kortix/sdk';
import { listConnectors } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useState } from 'react';

import { isBuiltInConnector } from '@kortix/shared/built-in-connectors';

import { draftFromCell, draftToInput, sameRows, type AccessDraftRow } from './connector-access-draft';
import { useSaveConnectorAccess } from './use-connector-access';

export interface AccessEntry {
  /** The row: a connector slug on the agent page, an agent name on a connector page. */
  key: string;
  agent: string;
  connector: AccessConnector;
  cell: AgentConnectorAccessCell;
}

export interface AccessEditor {
  /** The rows as edited: null = off. */
  rowsOf: (entry: AccessEntry) => AccessDraftRow[] | null;
  set: (entry: AccessEntry, rows: AccessDraftRow[] | null) => void;
  /** The changed rows' keys. */
  changed: string[];
  isDirty: boolean;
  pending: boolean;
  discard: () => void;
  /** Writes every changed row; true when all saved. */
  save: () => Promise<boolean>;
}

/** What the server holds now: the rows, or null when the agent does not hold it. */
export function savedRows(entry: AccessEntry): AccessDraftRow[] | null {
  return entry.connector.built_in || entry.cell.granted ? draftFromCell(entry.connector, entry.cell) : null;
}

export function useAccessEditor(projectId: string, entries: readonly AccessEntry[]): AccessEditor {
  const queryClient = useQueryClient();
  const save = useSaveConnectorAccess(projectId);
  const projectConnectors = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract('config'),
  });
  const [draft, setDraft] = useState<Record<string, AccessDraftRow[] | null>>({});
  const [pending, setPending] = useState(false);

  const byKey = useMemo(() => new Map(entries.map((entry) => [entry.key, entry])), [entries]);
  const changed = useMemo(
    () => Object.keys(draft).filter((key) => {
      const entry = byKey.get(key);
      return entry !== undefined && !sameRows(draft[key] ?? null, savedRows(entry));
    }),
    [draft, byKey],
  );

  const rowsOf = useCallback((entry: AccessEntry) => (entry.key in draft ? draft[entry.key]! : savedRows(entry)), [draft]);
  const set = useCallback((entry: AccessEntry, rows: AccessDraftRow[] | null) => setDraft((prev) => ({ ...prev, [entry.key]: rows })), []);
  const discard = useCallback(() => setDraft({}), []);

  const run = useCallback(async (): Promise<boolean> => {
    if (changed.length === 0) return true;
    setPending(true);
    const otherSlugs = (projectConnectors.data?.connectors ?? []).map((c) => c.slug).filter((slug) => !isBuiltInConnector(slug));
    const saved: string[] = [];
    let failure: Error | null = null;
    for (const key of changed) {
      const entry = byKey.get(key)!;
      const rows = draft[key] ?? null;
      try {
        await save.mutateAsync({
          agent: entry.agent,
          slug: entry.connector.slug,
          accounts: draftToInput(rows ?? []),
          ...(rows === null ? { remove: { allSlugs: otherSlugs } } : {}),
        });
        saved.push(key);
      } catch (error) {
        failure = error as Error;
        break;
      }
    }
    // Keep the draft until the saved state has arrived, so no row flickers back.
    await queryClient.invalidateQueries({ queryKey: ['connector-access', projectId] });
    setDraft((prev) => {
      const next = { ...prev };
      for (const key of saved) delete next[key];
      return next;
    });
    setPending(false);
    if (failure) throw failure;
    return true;
  }, [changed, byKey, draft, save, projectConnectors.data, queryClient, projectId]);

  return { rowsOf, set, changed, isDirty: changed.length > 0, pending, discard, save: run };
}
