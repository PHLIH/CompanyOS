'use client';

/**
 * Legal — the `?accountTab=legal` pane: the workspace's data processing
 * addendum (DPA).
 *
 * Signing is optional. An owner or admin types the company's legal name and
 * their own name; the API makes a Documenso document from the DPA template
 * with them as the customer signer, and this pane sends the browser to
 * Documenso's signing page. Documenso returns here, and the state is read
 * back from Documenso on every load (`apps/api/src/legal/dpa.ts`), so the
 * pane is current without waiting for the webhook.
 *
 * States, in the order the pane checks them: the deployment does not offer
 * signing (`available: false`); a current signed DPA (download); an open
 * document the customer signed (waits for Kortix); an open document (continue,
 * or start over); nothing yet (the form). A signed DPA of an older version
 * shows its download and the form, to sign the new version.
 *
 * Mounted only for `account.write` on the Kortix cloud
 * (`use-account-hub-access.ts`).
 */

import {
  downloadAccountDpa,
  getAccountDpa,
  startAccountDpaSigning,
  type AccountDpaAgreement,
  type StartAccountDpaSigningInput,
} from '@kortix/sdk';
import { DownloadSimpleIcon, ScalesIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';

import { useFormatter, useTranslations } from '@/i18n/use-translations';
import { Button } from '@kortix/ui/button';
import { EmptyState } from '@kortix/ui/empty-state';
import { ErrorState } from '@kortix/ui/error-state';
import { Input } from '@kortix/ui/input';
import Loading from '@kortix/ui/loading';
import { SettingsRow, SettingsRowGroup } from '@kortix/ui/settings-row';
import { Skeleton } from '@kortix/ui/skeleton';
import { errorToast } from '@kortix/ui/toast';

/** Same bound as the API (`DPA_TEXT_MAX`). */
const MAX_NAME_LENGTH = 200;

export const dpaQueryKey = (accountId: string) => ['account-dpa', accountId] as const;

/** The API's refusal codes that the pane explains in its own words. */
const START_ERROR_CODES = [
  'dpa_unavailable',
  'dpa_already_signed',
  'dpa_awaiting_countersignature',
  'dpa_in_progress',
  'dpa_start_limit',
  'documenso_error',
] as const;
type StartErrorCode = (typeof START_ERROR_CODES)[number];

function startErrorCode(error: unknown): StartErrorCode | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && (START_ERROR_CODES as readonly string[]).includes(code)
    ? (code as StartErrorCode)
    : null;
}

export function LegalTab({ accountId }: { accountId: string }) {
  const t = useTranslations('accountDpa');
  const format = useFormatter();
  const query = useQuery({
    queryKey: dpaQueryKey(accountId),
    queryFn: () => getAccountDpa(accountId),
    // The state changes in another tab (Documenso), so read it again on focus.
    refetchOnWindowFocus: true,
    staleTime: 10_000,
  });

  const start = useMutation({
    mutationFn: (input: StartAccountDpaSigningInput) => startAccountDpaSigning(accountId, input),
    // Documenso's signing page returns to this pane when the signer is done.
    onSuccess: (link) => window.location.assign(link.signing_url),
    onError: (error) => {
      const code = startErrorCode(error);
      errorToast(code ? t(`errors.${code}`) : t('errors.generic'));
      if (code && code !== 'documenso_error' && code !== 'dpa_start_limit') void query.refetch();
    },
  });

  const download = useMutation({
    mutationFn: async (agreement: AccountDpaAgreement) => {
      const blob = await downloadAccountDpa(accountId, agreement.agreement_id);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `Kortix DPA - ${agreement.company_name} - ${(agreement.completed_at ?? agreement.created_at).slice(0, 10)}.pdf`;
      link.click();
      URL.revokeObjectURL(url);
    },
    onError: () => errorToast(t('errors.download')),
  });

  if (query.isLoading) {
    return (
      <div className="space-y-5">
        <Skeleton className="h-4 w-80" />
        <Skeleton className="h-32 w-full rounded-md" />
      </div>
    );
  }

  if (query.isError || !query.data) {
    return (
      <ErrorState
        size="sm"
        title={t('loadError')}
        action={
          <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
            {t('retry')}
          </Button>
        }
      />
    );
  }

  const { available, signed, pending } = query.data;
  const date = (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'medium' });

  if (!available) {
    return (
      <EmptyState
        size="sm"
        icon={ScalesIcon}
        title={t('unavailableTitle')}
        description={t('unavailableDescription')}
      />
    );
  }

  const awaitingKortix = pending?.customer_signed_at ? pending : null;
  const open = pending && !awaitingKortix ? pending : null;
  const current = signed?.current_version ? signed : null;
  // The form shows when nothing current is signed and nothing waits for Kortix.
  const showForm = !current && !awaitingKortix;

  return (
    <div className="space-y-5">
      {signed || pending ? (
        <SettingsRowGroup>
          {signed ? (
            <SettingsRow
              label={signed.current_version ? t('signedLabel') : t('signedOldLabel')}
              description={t('signedDescription', {
                date: date(signed.completed_at ?? signed.created_at),
                name: signed.signer_name,
                company: signed.company_name,
              })}
            >
              <Button
                variant="outline"
                size="sm"
                onClick={() => download.mutate(signed)}
                disabled={download.isPending}
              >
                {download.isPending ? (
                  <Loading className="size-3.5 shrink-0" />
                ) : (
                  <DownloadSimpleIcon className="size-3.5 shrink-0" />
                )}
                {t('download')}
              </Button>
            </SettingsRow>
          ) : null}

          {awaitingKortix ? (
            <SettingsRow
              label={t('awaitingLabel')}
              description={t('awaitingDescription', {
                date: date(awaitingKortix.customer_signed_at!),
                name: awaitingKortix.signer_name,
              })}
            />
          ) : null}

          {open ? (
            <SettingsRow
              label={t('openLabel')}
              description={
                open.started_by_me
                  ? t('openMineDescription', { date: date(open.created_at) })
                  : t('openOtherDescription', { date: date(open.created_at), name: open.signer_name })
              }
            >
              {open.started_by_me ? (
                <Button
                  size="sm"
                  disabled={start.isPending}
                  onClick={() =>
                    start.mutate({ company_name: open.company_name, signer_name: open.signer_name })
                  }
                >
                  {start.isPending ? <Loading className="size-3.5 shrink-0" /> : null}
                  {t('continue')}
                </Button>
              ) : null}
            </SettingsRow>
          ) : null}
        </SettingsRowGroup>
      ) : null}

      {showForm ? (
        <SignForm
          // A replaced or finished document remounts the form with its names.
          key={open?.agreement_id ?? signed?.agreement_id ?? 'new'}
          defaults={open ?? signed}
          replacing={open !== null}
          // "Continue signing" is the primary action while it is shown.
          secondary={open?.started_by_me === true}
          pending={start.isPending}
          onSubmit={(input) => start.mutate(input)}
        />
      ) : null}
    </div>
  );
}

function SignForm({
  defaults,
  replacing,
  secondary,
  pending,
  onSubmit,
}: {
  defaults: AccountDpaAgreement | null;
  /** True when submitting replaces an open document. */
  replacing: boolean;
  /** True when another button on the pane is the primary action. */
  secondary: boolean;
  pending: boolean;
  onSubmit: (input: StartAccountDpaSigningInput) => void;
}) {
  const t = useTranslations('accountDpa');
  const [company, setCompany] = useState(defaults?.company_name ?? '');
  const [name, setName] = useState(defaults?.started_by_me ? defaults.signer_name : '');
  // Errors show after the first submit, where the field is, never as a disabled button.
  const [submitted, setSubmitted] = useState(false);
  const companyMissing = submitted && company.trim().length === 0;
  const nameMissing = submitted && name.trim().length === 0;

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setSubmitted(true);
    if (pending || !company.trim() || !name.trim()) return;
    onSubmit({ company_name: company.trim(), signer_name: name.trim() });
  }

  return (
    <form onSubmit={handleSubmit}>
      <fieldset disabled={pending}>
        <SettingsRowGroup>
          <SettingsRow
            label={t('companyLabel')}
            description={
              companyMissing ? (
                <span id="dpa-company-error" className="text-destructive">
                  {t('companyRequired')}
                </span>
              ) : (
                t('companyDescription')
              )
            }
          >
            <Input
              id="dpa-company"
              aria-label={t('companyLabel')}
              aria-invalid={companyMissing || undefined}
              aria-describedby={companyMissing ? 'dpa-company-error' : undefined}
              className="h-8 w-56"
              value={company}
              onChange={(e) => setCompany(e.target.value)}
              maxLength={MAX_NAME_LENGTH}
              autoComplete="organization"
            />
          </SettingsRow>
          <SettingsRow
            label={t('nameLabel')}
            description={
              nameMissing ? (
                <span id="dpa-signer-error" className="text-destructive">
                  {t('nameRequired')}
                </span>
              ) : (
                t('nameDescription')
              )
            }
          >
            <Input
              id="dpa-signer"
              aria-label={t('nameLabel')}
              aria-invalid={nameMissing || undefined}
              aria-describedby={nameMissing ? 'dpa-signer-error' : undefined}
              className="h-8 w-56"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={MAX_NAME_LENGTH}
              autoComplete="name"
            />
          </SettingsRow>
          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <p className="text-muted-foreground text-xs text-pretty">
              {replacing ? t('replaceNote') : t('redirectNote')}
            </p>
            <Button
              type="submit"
              size="sm"
              variant={secondary ? 'outline' : 'default'}
              className="shrink-0"
            >
              {pending ? <Loading className="size-3.5 shrink-0" /> : null}
              {t('sign')}
            </Button>
          </div>
        </SettingsRowGroup>
      </fieldset>
    </form>
  );
}
