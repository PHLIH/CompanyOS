'use client';

/**
 * DPA — one row at the end of Workspace settings › Security: the workspace's
 * data processing addendum (DPA).
 *
 * Signing is optional and happens on Documenso, through the public link of
 * the DPA template, as for the white-label agreement
 * (`features/marketing/white-label/content.ts`). The signer types the
 * company's details there. Kortix signed the template once, so nobody
 * countersigns, and Documenso emails the signed copy. Kortix keeps no signing
 * state in the product. Until the link exists, the row names legal@kortix.com.
 *
 * The Security pane renders it for `account.write`. Kortix cloud only: a
 * self-hosted deployment is its own processor and has no Kortix DPA to sign.
 */

import { ArrowSquareOutIcon, EnvelopeSimpleIcon } from '@phosphor-icons/react';

import { useTranslations } from '@/i18n/use-translations';
import { isBillingEnabled } from '@/lib/config';
import { Button } from '@kortix/ui/button';
import { SettingsRow, SettingsRowGroup } from '@kortix/ui/settings-row';

/** The DPA template's Documenso direct link. `null` until the template exists. */
export const DPA_SIGN_URL: string | null = null;

const LEGAL_MAILTO = 'mailto:legal@kortix.com';

export function DpaCard() {
  const t = useTranslations('accountDpa');

  if (!isBillingEnabled()) return null;

  return (
    <SettingsRowGroup>
      <SettingsRow
        label={t('rowLabel')}
        description={DPA_SIGN_URL ? t('rowDescription') : t('emailDescription')}
      >
        <Button asChild variant="outline" size="sm" className="gap-1.5">
          {DPA_SIGN_URL ? (
            <a href={DPA_SIGN_URL} target="_blank" rel="noopener noreferrer">
              <ArrowSquareOutIcon className="size-3.5" />
              {t('sign')}
            </a>
          ) : (
            <a href={LEGAL_MAILTO}>
              <EnvelopeSimpleIcon className="size-3.5" />
              {t('email')}
            </a>
          )}
        </Button>
      </SettingsRow>
    </SettingsRowGroup>
  );
}
