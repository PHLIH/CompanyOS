'use client';

/**
 * The workspace's low-risk auto-merge rule: one switch row in Workspace
 * settings › General, under a "Review" heading. Drawn only while the
 * workspace's `review_automation` flag is on (the rule does nothing without
 * it). The switch is a person's decision: the API refuses agents and asks for
 * `project.gitops.merge`, so the row is read-only for anyone else.
 *
 * Reads and writes through `getReviewPolicy` / `updateReviewPolicy`
 * (`@kortix/sdk`), cached under `qk.project.reviewPolicy`.
 *
 * `ReviewAutomationSettingsView` is the props-only half, so it renders under
 * `renderToStaticMarkup` without providers.
 */

import { getReviewPolicy, updateReviewPolicy, type ReviewPolicy } from '@kortix/sdk';
import { contract, qk, useFeatureFlag } from '@kortix/sdk/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { useTranslations } from '../../../i18n';
import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';
import { useProjectCan } from '../../../internal/lib/use-project-can';
import { SettingsRow, SettingsRowGroup } from '../../../primitives/settings-row';
import { SettingsSubsectionHeader } from '../../../primitives/settings-subsection-header';
import { Switch } from '../../../primitives/switch';
import { errorToast } from '../../../primitives/toast';
import { ReviewRulesSettings } from './review-rules-settings';

export interface ReviewAutomationCopy {
  title: string;
  label: string;
  /** What the rule does, with the grace minutes filled in. */
  grace: (minutes: number) => string;
  ruleSetBy: (name: string) => string;
  /** Kortix turned the rule off because its owner can no longer merge. */
  stopped: string;
  noPermission: string;
}

export interface ReviewAutomationSettingsViewProps {
  policy: Pick<ReviewPolicy, 'auto_merge' | 'auto_merge_grace_minutes' | 'enabled_by_name' | 'auto_merge_stopped'>;
  /** The reader holds `project.gitops.merge`. */
  canManage: boolean;
  pending: boolean;
  onToggle: (on: boolean) => void;
  copy: ReviewAutomationCopy;
}

/** The description lines under the label, in order. Pure. */
export function reviewAutomationLines(
  policy: ReviewAutomationSettingsViewProps['policy'],
  canManage: boolean,
  copy: ReviewAutomationCopy,
): string[] {
  const lines = [copy.grace(policy.auto_merge_grace_minutes)];
  if (policy.auto_merge === 'low_risk' && policy.enabled_by_name) lines.push(copy.ruleSetBy(policy.enabled_by_name));
  if (policy.auto_merge === 'off' && policy.auto_merge_stopped) lines.push(copy.stopped);
  if (!canManage) lines.push(copy.noPermission);
  return lines;
}

export function ReviewAutomationSettingsView({ policy, canManage, pending, onToggle, copy }: ReviewAutomationSettingsViewProps) {
  const labelId = 'review-auto-merge-label';
  return (
    <div className="space-y-3">
      <SettingsSubsectionHeader title={copy.title} />
      <SettingsRowGroup>
        <SettingsRow
          label={<span id={labelId}>{copy.label}</span>}
          description={
            <>
              {reviewAutomationLines(policy, canManage, copy).map((line) => (
                <span key={line} className="block">
                  {line}
                </span>
              ))}
            </>
          }
        >
          <Switch
            aria-labelledby={labelId}
            checked={policy.auto_merge === 'low_risk'}
            disabled={!canManage || pending}
            onCheckedChange={(on) => onToggle(on)}
          />
        </SettingsRow>
      </SettingsRowGroup>
    </div>
  );
}

/** Container: hidden unless the `review_automation` flag is on; the policy loads only then. */
export function ReviewAutomationSettings({ projectId }: { projectId: string }) {
  const flag = useFeatureFlag(projectId, 'review_automation');
  if (!flag.enabled) return null;
  return <ReviewAutomationSettingsLoaded projectId={projectId} />;
}

function ReviewAutomationSettingsLoaded({ projectId }: { projectId: string }) {
  const t = useTranslations('settings.workspace.reviewAutomation');
  const queryClient = useQueryClient();
  const can = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE);
  const policyQuery = useQuery({
    queryKey: qk.project.reviewPolicy(projectId),
    queryFn: () => getReviewPolicy(projectId),
    ...contract('config'),
  });
  const mutation = useMutation({
    mutationFn: (on: boolean) => updateReviewPolicy(projectId, { auto_merge: on ? 'low_risk' : 'off' }),
    onSuccess: (policy) => queryClient.setQueryData(qk.project.reviewPolicy(projectId), policy),
    onError: (error: Error) => errorToast(error.message || t('updateFailed')),
  });

  const policy = policyQuery.data;
  // No row while it loads or when the read fails: the setting is optional, and
  // a half-drawn row with a switch in the wrong position is worse than none.
  if (!policy) return null;
  const shown = mutation.isPending && mutation.variables !== undefined
    ? { ...policy, auto_merge: mutation.variables ? ('low_risk' as const) : ('off' as const) }
    : policy;

  return (
    <div className="space-y-5">
      <ReviewAutomationSettingsView
        policy={shown}
        canManage={can.allowed === true}
        pending={mutation.isPending}
        onToggle={(on) => mutation.mutate(on)}
        copy={{
          title: t('title'),
          label: t('autoMerge'),
          grace: (minutes) => t('grace', { minutes }),
          ruleSetBy: (name) => t('ruleSetBy', { name }),
          stopped: t('stopped'),
          noPermission: t('noPermission'),
        }}
      />
      {/* The viewer's own rules, under the workspace's switch. */}
      <ReviewRulesSettings projectId={projectId} />
    </div>
  );
}
