'use client';

/**
 * Workspace settings › General › Cloud browser (flag `session_browser`): the
 * settings each session's own cloud browser is created with. A session that
 * uses a Browser account takes that account's settings instead. The fields
 * are the Browser connector's (`BrowserSettingsFields`, one settings model for
 * every Kortix browser); the API checks every value. A change applies to
 * session browsers started after it.
 */

import { useBrowserDefaults, useFeatureFlag, useUpdateBrowserDefaults } from '@kortix/sdk/react';
import { useEffect, useState } from 'react';

import { useTranslations } from '../../i18n';
import { Alert, AlertDescription } from '../../primitives/alert';
import { Button } from '../../primitives/button';
import { SettingsSubsectionHeader } from '../../primitives/settings-subsection-header';
import { Skeleton } from '../../primitives/skeleton';
import { successToast } from '../../primitives/toast';
import { BrowserSettingsFields, draftFrom, draftToInput, type SettingsDraft } from './browser-accounts';

export function WorkspaceBrowserDefaults({ projectId, canEdit }: { projectId: string; canEdit: boolean }) {
  const t = useTranslations('browserDefaults');
  const enabled = useFeatureFlag(projectId, 'session_browser').enabled;
  const defaults = useBrowserDefaults(projectId, { enabled });
  const update = useUpdateBrowserDefaults(projectId);
  const [draft, setDraft] = useState<SettingsDraft | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (defaults.data && !draft) setDraft(draftFrom(defaults.data.settings));
  }, [defaults.data, draft]);

  if (!enabled) return null;

  const save = () => {
    if (!draft) return;
    setError(null);
    update.mutate(draftToInput(draft), {
      onSuccess: (data) => {
        setDraft(draftFrom(data.settings));
        successToast(t('saved'));
      },
      onError: (e: Error) => setError(e.message),
    });
  };

  return (
    <section className="space-y-3" data-testid="workspace-browser-defaults">
      <SettingsSubsectionHeader title={t('title')} description={t('description')} />
      {!draft || !defaults.data ? (
        <Skeleton className="h-48 rounded-md" />
      ) : (
        <form
          className="bg-popover space-y-3 rounded-md border p-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (canEdit && !update.isPending) save();
          }}
        >
          <fieldset disabled={!canEdit || update.isPending} className="space-y-3">
            <BrowserSettingsFields
              draft={draft}
              onChange={setDraft}
              regions={defaults.data.regions}
              stored={defaults.data.settings}
              countries={defaults.data.countries}
              withCountry
              customProxy={false}
            />
          </fieldset>
          <p className="text-muted-foreground text-xs">{t('headlessHint')}</p>
          {error ? (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
          {canEdit ? (
            <div className="flex justify-end">
              <Button type="submit" size="sm" disabled={update.isPending} data-testid="workspace-browser-defaults-save">
                {update.isPending ? t('saving') : t('save')}
              </Button>
            </div>
          ) : null}
        </form>
      )}
    </section>
  );
}
