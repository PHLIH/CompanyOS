'use client';

/**
 * "Your review rules": the viewer's own auto-merge rules, under the
 * workspace's auto-merge switch. Each rule is a folder and file kinds; a
 * switch turns it on or off, and Remove deletes it. Its source line says
 * where it came from: set by the person, learned, or a suggestion they
 * accepted in Review. Rules are a person's own: every reader sees only theirs.
 *
 * Reads and writes through `getMyReviewRules` / `putMyReviewRule` /
 * `deleteMyReviewRule` (`@kortix/sdk`). `ReviewRulesView` is the props-only
 * half for tests.
 */

import { deleteMyReviewRule, getMyReviewRules, putMyReviewRule, type PersonalReviewRule } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { TrashIcon as Trash } from '@phosphor-icons/react';

import { useLocale, useTranslations } from '../../../i18n';
import { Button } from '../../../primitives/button';
import Hint from '../../../primitives/hint';
import { SettingsRow, SettingsRowGroup } from '../../../primitives/settings-row';
import { Switch } from '../../../primitives/switch';
import { errorToast } from '../../../primitives/toast';
import { formatFileKinds, formatFolder } from '../../../workspace/review/review-v2';

export interface ReviewRulesCopy {
  title: string;
  empty: string;
  scope: (kinds: string, folder: string) => string;
  source: (source: PersonalReviewRule['source']) => string;
  remove: string;
}

export interface ReviewRulesViewProps {
  rules: PersonalReviewRule[];
  /** The rule whose write is in flight. */
  pendingId: string | null;
  onToggle: (rule: PersonalReviewRule, enabled: boolean) => void;
  onRemove: (rule: PersonalReviewRule) => void;
  copy: ReviewRulesCopy;
  locale?: string;
}

export function ReviewRulesView({ rules, pendingId, onToggle, onRemove, copy, locale }: ReviewRulesViewProps) {
  return (
    <div data-testid="review-rules" className="space-y-2">
      <h4 className="text-foreground text-sm font-medium">{copy.title}</h4>
      {rules.length === 0 ? (
        <p className="text-muted-foreground text-sm text-pretty">{copy.empty}</p>
      ) : (
        <SettingsRowGroup>
          {rules.map((rule) => {
            const labelId = `review-rule-${rule.id}`;
            const scope = copy.scope(formatFileKinds(rule.file_kinds, locale), formatFolder(rule.path_prefix));
            return (
              <SettingsRow
                key={rule.id}
                data-rule={rule.id}
                label={<span id={labelId}>{scope}</span>}
                description={copy.source(rule.source)}
              >
                <div className="flex items-center gap-1">
                  <Hint label={copy.remove}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`${copy.remove}: ${scope}`}
                      disabled={pendingId === rule.id}
                      className="text-muted-foreground hover:text-foreground"
                      onClick={() => onRemove(rule)}
                    >
                      <Trash className="size-4" />
                    </Button>
                  </Hint>
                  <Switch
                    aria-labelledby={labelId}
                    checked={rule.enabled}
                    disabled={pendingId === rule.id}
                    onCheckedChange={(on) => onToggle(rule, on)}
                  />
                </div>
              </SettingsRow>
            );
          })}
        </SettingsRowGroup>
      )}
    </div>
  );
}

/** The query key of the viewer's own rules; Review's "Turn on" refreshes it. */
export const myReviewRulesKey = (projectId: string) => [...qk.project.reviewPolicy(projectId), 'me'] as const;

export function ReviewRulesSettings({ projectId }: { projectId: string }) {
  const t = useTranslations('settings.workspace.reviewAutomation.rules');
  const locale = useLocale();
  const queryClient = useQueryClient();
  const key = myReviewRulesKey(projectId);
  const rulesQuery = useQuery({
    queryKey: key,
    queryFn: () => getMyReviewRules(projectId),
    ...contract('config'),
  });
  const toggle = useMutation({
    mutationFn: ({ rule, enabled }: { rule: PersonalReviewRule; enabled: boolean }) =>
      putMyReviewRule(projectId, rule.id, {
        path_prefix: rule.path_prefix,
        file_kinds: rule.file_kinds,
        source: rule.source,
        enabled,
      }),
    onSuccess: (rules) => queryClient.setQueryData(key, rules),
    onError: () => errorToast(t('updateFailed')),
  });
  const remove = useMutation({
    mutationFn: (rule: PersonalReviewRule) => deleteMyReviewRule(projectId, rule.id),
    onSuccess: (rules) => queryClient.setQueryData(key, rules),
    onError: () => errorToast(t('removeFailed')),
  });
  // Nothing while it loads or when the read fails: the list is optional.
  if (!rulesQuery.data) return null;
  const pendingId = toggle.isPending
    ? (toggle.variables?.rule.id ?? null)
    : remove.isPending
      ? (remove.variables?.id ?? null)
      : null;
  // The switch shows where it is going while the write runs.
  const rules = rulesQuery.data.map((rule) =>
    toggle.isPending && toggle.variables?.rule.id === rule.id ? { ...rule, enabled: toggle.variables.enabled } : rule,
  );
  return (
    <ReviewRulesView
      rules={rules}
      pendingId={pendingId}
      locale={locale}
      onToggle={(rule, enabled) => toggle.mutate({ rule, enabled })}
      onRemove={(rule) => remove.mutate(rule)}
      copy={{
        title: t('title'),
        empty: t('empty'),
        scope: (kinds, folder) => t('scope', { kinds, folder }),
        source: (source) => t(`source.${source}`),
        remove: t('remove'),
      }}
    />
  );
}
