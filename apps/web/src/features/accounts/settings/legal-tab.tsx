'use client';

/**
 * Legal — the `?accountTab=legal` pane: the workspace's data processing
 * addendum (DPA).
 *
 * Signing is optional and happens on Documenso, through the public link of
 * the DPA template, as for the white-label agreement
 * (`features/marketing/white-label/content.ts`). The signer types the
 * company's details there. Kortix signed the template once, so nobody
 * countersigns, and Documenso emails the signed copy. Kortix keeps no signing
 * state in the product.
 *
 * Mounted only for `account.write` on the Kortix cloud
 * (`use-account-hub-access.ts`).
 */

import { ArrowSquareOutIcon, ScalesIcon } from '@phosphor-icons/react';

import { useTranslations } from '@/i18n/use-translations';
import { Button } from '@kortix/ui/button';
import { EmptyState } from '@kortix/ui/empty-state';
import { SettingsRow, SettingsRowGroup } from '@kortix/ui/settings-row';

/** The DPA template's Documenso direct link. `null` until the template exists. */
export const DPA_SIGN_URL: string | null = null;

export function LegalTab() {
  const t = useTranslations('accountDpa');

  if (!DPA_SIGN_URL) {
    return (
      <EmptyState
        size="sm"
        icon={ScalesIcon}
        title={t('unavailableTitle')}
        description={t('unavailableDescription')}
      />
    );
  }

  return (
    <SettingsRowGroup>
      <SettingsRow label={t('rowLabel')} description={t('rowDescription')}>
        <Button asChild variant="outline" size="sm" className="gap-1.5">
          <a href={DPA_SIGN_URL} target="_blank" rel="noopener noreferrer">
            <ArrowSquareOutIcon className="size-3.5" />
            {t('sign')}
          </a>
        </Button>
      </SettingsRow>
    </SettingsRowGroup>
  );
}
