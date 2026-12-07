// Project skills — the model-free form path behind POST /v1/projects/:projectId/skills.

import type { ConfigWriteResult, HeldConfigWrite } from './held-config-write';
import { type ApiClientOptions, backendApi } from '../../http/api-client';
import { unwrap } from './shared';

/**
 * Body of `POST /v1/projects/:projectId/skills`.
 *
 * @deprecated Use `CreateWorkspaceSkillInput`. Kept permanently.
 */
export interface CreateProjectSkillInput {
  /** Display name; the server derives the `skills/<slug>/` folder from it. */
  name: string;
  /** Frontmatter `description` — the agent-facing "load this when…" trigger. */
  description?: string;
  /** Markdown instructions; blank or omitted uses the starter template. */
  body?: string;
}

/** The workspace name of {@link CreateProjectSkillInput}: the same type. */
export type CreateWorkspaceSkillInput = CreateProjectSkillInput;

/**
 * A committed skill: where it lives in the repo and the slug it got.
 *
 * @deprecated Use `CreatedWorkspaceSkill`. Kept permanently.
 */
export interface CreatedProjectSkill {
  ok: true;
  /** The derived folder slug (also the skill's stable id). */
  slug: string;
  /** The committed file path, relative to the repo root. */
  path: string;
}

/** The workspace name of {@link CreatedProjectSkill}: the same type. */
export type CreatedWorkspaceSkill = CreatedProjectSkill;

export async function createWorkspaceSkill(
  projectId: string,
  input: CreateProjectSkillInput,
  options?: ApiClientOptions,
): Promise<ConfigWriteResult<CreatedProjectSkill, HeldConfigWrite & { ok: true; slug: string; path: string }>> {
  // `showErrors: false`: the create modal renders this failure inline, with
  // its own wording, instead of the global handler toasting it too.
  return unwrap(
    await backendApi.post<ConfigWriteResult<CreatedProjectSkill, HeldConfigWrite & { ok: true; slug: string; path: string }>>(`/workspaces/${projectId}/skills`, input, {
      showErrors: false,
      ...options,
    }),
  );
}

/** @deprecated Use `createWorkspaceSkill`. Kept permanently. */
export const createProjectSkill = createWorkspaceSkill;

/** Whole-folder removal includes user edits; shared dependencies are never removed. */
export async function removeWorkspaceSkill(
  projectId: string,
  input: { folder: string; confirm: true },
  options?: ApiClientOptions,
): Promise<ConfigWriteResult<{ ok: true; commitSha: string; removed: string[] }, HeldConfigWrite & { ok: true; commitSha: ''; removed: string[] }>> {
  return unwrap(
    await backendApi.post<ConfigWriteResult<{ ok: true; commitSha: string; removed: string[] }, HeldConfigWrite & { ok: true; commitSha: ''; removed: string[] }>>(
      `/workspaces/${projectId}/skills/remove`,
      input,
      { showErrors: false, ...options },
    ),
  );
}

/** @deprecated Use `removeWorkspaceSkill`. Kept permanently. */
export const removeProjectSkill = removeWorkspaceSkill;

/** One reference file a built-in skill carries: its path under the skill, its size, and its text with `full`. */
export interface BuiltinSkillReference {
  path: string;
  bytes: number;
  /** Present when the skill was read with `full: true`. */
  content?: string;
}

/**
 * A skill Kortix ships (`GET /v1/skills/:name`): its frontmatter description,
 * the full SKILL.md body an agent follows, the feature flag that gates it (or
 * null), and the reference files beside it. Not a file in the project's repo.
 */
export interface BuiltinSkill {
  name: string;
  description: string;
  body: string;
  featureFlag: string | null;
  references: BuiltinSkillReference[];
}

/**
 * Read one Kortix built-in skill by name. `full: true` also inlines every
 * reference file's text (large: `kortix-system` is ~230 KB). The caller shows
 * a failure itself.
 */
export async function getBuiltinSkill(
  name: string,
  options?: ApiClientOptions & { full?: boolean },
): Promise<BuiltinSkill> {
  const { full, ...request } = options ?? {};
  const path = `/skills/${encodeURIComponent(name)}${full ? '?full=1' : ''}`;
  return unwrap(await backendApi.get<BuiltinSkill>(path, { showErrors: false, ...request }));
}
