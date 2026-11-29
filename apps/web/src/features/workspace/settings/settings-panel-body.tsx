'use client';

import { SettingsRail } from './settings-rail';

import { BackPillBody, backPillClass } from '@kortix/ui/back-pill';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@kortix/ui/breadcrumb';
import { Button } from '@kortix/ui/button';
import { Modal, ModalClose, ModalContent, ModalTitle } from '@kortix/ui/modal';
import { SettingsSectionHeader } from '@kortix/ui/settings-section-header';
import { Tabs, TabsContent } from '@kortix/ui/tabs';
import { SETTINGS_SIDEBAR_WIDTH_PX } from '@kortix/ui/internal/components/nav-rail';
import { Close } from '@kortix/ui/icons';
import {
  SettingsNavProvider,
  type SettingsNav,
} from '@kortix/ui/internal/layout/settings-nav-context';
import { useIsMobile, cn, hasOpenFloatingLayer, hasOpenNestedDialog } from '@kortix/ui';
import { useTranslations as useI18nTranslations } from '@/i18n/use-translations';
import { useSettingsPanelStore, type MembersTab } from '@kortix/ui/internal/stores/settings-panel-store';
import { getProjectDetail } from '@kortix/sdk';
import { isTextEntry } from './text-entry';
import { contract, qk, useFeatureFlag } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { isRailItemActive, railGroups } from '@kortix/ui/customize/settings/rail';
import { SettingsRailCopyProvider, type SettingsRailChromeCopy } from '@kortix/ui/customize/settings/rail-copy-context';
import { DEFAULT_SETTINGS_TAB, type SettingsTab } from '@kortix/ui/customize/settings/settings-tabs';
import {
  DEFAULT_ACCOUNT_MEMBERSHIPS_COPY,
  useAccountMemberships,
  type AccountMembership,
  type AccountMembershipsCopy,
} from './tabs/account-memberships';
import { AppearanceTab } from './tabs/appearance-tab';
import { ComputerTab } from './tabs/computer-tab';
import { ConnectedAccountsTab } from './tabs/connected-tab';
import { CreditsTab } from './tabs/credits-tab';
import { ExperimentalTab } from '@kortix/ui/customize/settings/tabs/experimental-tab';
import { GeneralTab } from '@kortix/ui/customize/settings/tabs/general-tab';
import { McpTab } from './tabs/mcp-tab';
import { PlanTab } from './tabs/plan-tab';
import { PreferencesTab } from './tabs/preferences-tab';
import { ProfileTab } from './tabs/profile-tab';
import { SandboxTab } from '@kortix/ui/customize/settings/tabs/sandbox-tab';
import { SecurityTab } from './tabs/security-tab';
import { SessionsTab } from './tabs/sessions-tab';
import { SnapshotsTab } from '@kortix/ui/customize/settings/tabs/snapshots-tab';
import { TokensTab } from '@kortix/ui/customize/settings/tabs/tokens-tab';
import type { RailGroup, RailItem } from '@kortix/ui/customize/settings/type';
import { ChromeConnectionsTab } from '@kortix/ui/customize/settings/tabs/chrome-connections-tab';
import { useChromeOffered } from '@kortix/ui/internal/chrome/use-chrome-offered';
import { useSettingsAccountId } from './use-settings-account-id';
import { useProfileIdentity, type ProfileIdentity } from './tabs/profile-query';

export const ACCOUNT_SCOPED_SETTINGS_TABS: readonly SettingsTab[] = [
  'profile',
  'security',
  'appearance',
  'sessions',
  'preferences',
  'connected',
  // The browsers a person connected are theirs, in any project or none.
  'chrome',
  // Same scope as `plan` below — one wallet per account, read through the same
  // resolved id — so it renders wherever `plan` does. Listed before it, in the
  // rail's own order, because `command-palette.test.tsx` asserts this array
  // equals `PALETTE_ACCOUNT_SCOPED_TABS` element for element.
  'credits',
  // The plan is the ACCOUNT's, and the account is resolved the same way the
  // Tokens pane resolves it (`useSettingsAccountId`), so it renders with or
  // without a project too.
  'plan',
  // The MCP URL is one per person and reaches every project they can open.
  // `computer` is NOT here: pairing names the project it starts from.
  'mcp',
  // The person's keys bound to no workspace: theirs in any project or none.
  'personal-keys',
  // `workspace`, `sandbox` and `feature-flags` are deliberately ABSENT. They
  // are the project-scoped tabs in this overlay (`settings-tabs.ts` explains
  // why each came back), so leaving them out of this list is exactly what
  // makes `isSettingsTabAllowed` hide them — and with them the whole
  // `Workspace` rail group — on `/settings` and under `/accounts/[id]`, where
  // there is no project to name.
];

export interface SettingsTabAllowedParams {
  hasProject: boolean;
}

/**
 * Whether the overlay may show a tab at all.
 *
 * One rule: Profile, Preferences and the other personal tabs render with or
 * without a project; every other tab needs one. The per-tab IAM gate that
 * used to sit here (`PROJECT_GATED_TABS`) went with Sandbox templates,
 * Feature flags and Upgrades, which left the rail for the Customize Settings
 * tab (`RETIRED_RAIL_ITEMS`), where the capability rule gates them.
 *
 * The function stays because the CONCEPT stays: a tab added here must declare
 * whether it needs a project, and the command palette mirrors this decision
 * (`isSettingsTabOfferable` in `settings-palette-items.ts`).
 */
export function isSettingsTabAllowed(tab: SettingsTab, params: SettingsTabAllowedParams): boolean {
  return params.hasProject || ACCOUNT_SCOPED_SETTINGS_TABS.includes(tab);
}

export function buildSettingsPanelSettingsNav(state: {
  open: boolean;
  tab: SettingsTab;
  membersTab: MembersTab;
}): SettingsNav {
  return {
    activeTab: state.tab,
    isOpen: state.open,
    membersTab: state.membersTab,
    llmProvidersTab: undefined,
    navigate: (tab, opts) => {
      useSettingsPanelStore.getState().setTab(tab as SettingsTab);
      if (opts?.membersTab) {
        useSettingsPanelStore.setState({ membersTab: opts.membersTab as MembersTab });
      }
    },
  };
}

/**
 * The panel itself, loaded on demand by `SettingsPanel` (settings-panel.tsx)
 * the first time Settings opens. Everything below — every tab, both icon
 * pickers, the rail — used to ship with every project page because the panel
 * is mounted by project-shell.tsx whether or not it is open.
 */
export function SettingsPanelBody({ projectId }: { projectId?: string }) {
  const tSettingsRail = useI18nTranslations('settings.rail');
  const tOrganizations = useI18nTranslations('settings.profile.organizations');
  const open = useSettingsPanelStore((s) => s.open);
  const tab = useSettingsPanelStore((s) => s.tab);
  const setTab = useSettingsPanelStore((s) => s.setTab);
  const close = useSettingsPanelStore((s) => s.close);
  // Reactive (not getState()) so it re-renders this provider — and every
  // useSettingsNav() consumer — when membersTab changes, e.g. a deep link
  // opening straight to Invite.
  const membersTab = useSettingsPanelStore((s) => s.membersTab);
  const paneRequested = useSettingsPanelStore((s) => s.paneRequested);
  const settingsNav = useMemo(
    () => buildSettingsPanelSettingsNav({ open, tab, membersTab }),
    [open, tab, membersTab],
  );
  const isMobile = useIsMobile();
  // The icon rail (`sidebar_rail`) keeps the app frame on screen: Preferences
  // opens over it as a centred dialog, not as a page that hides the rail.
  // Phones keep the full-screen two-step flow.
  const railFlag = useFeatureFlag(projectId, 'sidebar_rail').enabled;
  const layout: SettingsPanelLayout = railFlag && !isMobile ? 'dialog' : 'fullscreen';
  const memberships = useAccountMemberships();
  const profile = useProfileIdentity(open);

  const detail = useQuery({
    queryKey: qk.project.detail(projectId ?? ''),
    queryFn: () => getProjectDetail(projectId!),
    enabled: open && !!projectId,
    ...contract('config'),
  });
  const project = projectId ? detail.data?.project : undefined;

  // Still resolved, still passed down: `ConnectedAccountsTab` takes an account
  // id. The batched IAM probe that used to sit here went with the
  // account-scoped tabs — see `ACCOUNT_SCOPED_SETTINGS_TABS` above.
  const resolvedAccountId = useSettingsAccountId(project?.account_id);

  // Kortix in Chrome exists only where the API serves it (KORTIX_CHROME_ENABLED):
  // a self-hosted server answers the browser list with 404.
  const chromeOffered = useChromeOffered(open);
  const isTabAllowed = useCallback(
    (t: SettingsTab) =>
      isSettingsTabAllowed(t, { hasProject: !!projectId }) && (t !== 'chrome' || chromeOffered === true),
    [projectId, chromeOffered],
  );
  // `/settings/chrome` (the link the API and the CLI print) keeps its tab
  // until the browser list answers; only a failed list sends it elsewhere.
  const waitForChrome = tab === 'chrome' && chromeOffered === undefined;

  const groups = useMemo(() => {
    const allowed: RailGroup[] = [];
    for (const g of railGroups((key) => tSettingsRail(key as never))) {
      const items = g.items.filter((item) => isTabAllowed(item.tab));
      if (items.length > 0) allowed.push({ ...g, items });
    }
    return allowed;
  }, [isTabAllowed, tSettingsRail]);
  const allItems = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  const chrome = useMemo<SettingsRailChromeCopy>(
    () => ({
      settings: tSettingsRail('settings'),
      backToApp: tSettingsRail('backToApp'),
      close: tSettingsRail('close'),
      docs: tSettingsRail('docs'),
      search: tSettingsRail('search'),
      searchNoResults: tSettingsRail('searchNoResults'),
    }),
    [tSettingsRail],
  );
  const organizationCopy = useMemo<AccountMembershipsCopy>(
    () => ({
      title: tOrganizations('title'),
      description: tOrganizations('description'),
      fallbackAccountName: tOrganizations('fallbackAccountName'),
      owner: tOrganizations('owner'),
      admin: tOrganizations('admin'),
      member: tOrganizations('member'),
      manage: tOrganizations('manage'),
    }),
    [tOrganizations],
  );
  const tabVisible = allItems.some((item) => isRailItemActive(item, tab));

  useEffect(() => {
    if (open && !tabVisible && !waitForChrome) {
      setTab(DEFAULT_SETTINGS_TAB);
    }
  }, [open, tabVisible, waitForChrome, setTab]);

  const activeAllowed = isTabAllowed(tab);
  useEffect(() => {
    if (!open || activeAllowed || waitForChrome) return;
    const fallback = allItems[0]?.tab ?? DEFAULT_SETTINGS_TAB;
    if (fallback !== tab) setTab(fallback);
  }, [open, activeAllowed, waitForChrome, allItems, tab, setTab]);

  return (
    <SettingsNavProvider value={settingsNav}>
      <SettingsPanelView
        open={open}
        tab={tab}
        onTabChange={setTab}
        onOpenChange={(next) => (next ? undefined : close())}
        isMobile={isMobile}
        layout={layout}
        projectId={projectId}
        accountId={resolvedAccountId}
        groups={groups}
        allItems={allItems}
        organizations={memberships.accounts}
        organizationCopy={organizationCopy}
        identity={profile.data}
        chrome={chrome}
        startOnPane={paneRequested}
        // The dialog is the personal settings shell wherever it opens from —
        // inside a project too, where only the `workspace` pane knows the
        // project exists (KRTX-1975): the accessible title stays "Settings",
        // never "Settings — <project>".
        modalTitle={chrome.settings}
      />
    </SettingsNavProvider>
  );
}

/**
 * How the overlay sits on screen. `fullscreen`: edge to edge, the default.
 * `dialog`: a centred window over the dimmed app, used beside the icon rail
 * (`sidebar_rail`) on desktop.
 */
export type SettingsPanelLayout = 'fullscreen' | 'dialog';

// Full screen — the account settings shell (`/accounts/[id]`) as an overlay,
// edge to edge (Jay, 2026-09-02: "make it full screen"). Same recipe as the
// Apps modal (`apps/apps-view.tsx`): `side="fullscreen"` pins `inset-0`, and
// the important-marked classes beat the centred-dialog defaults `ModalVariants`
// adds at `lg:` (`top-1/2`, `-translate-x-1/2`, `max-w-lg`, `rounded-xl`) plus
// the rounding `ModalContent` appends after `className`.
const FULLSCREEN_CONTENT_CLASS = cn(
  'flex! flex-col! gap-0! space-y-0! overflow-hidden! p-0',
  'bg-surface! inset-0! h-dvh! max-h-none! min-h-dvh! w-auto! max-w-none!',
  'translate-x-0! translate-y-0! rounded-none! border-0!',
);

// The important-marked classes beat the `side="fullscreen"` inset and the
// rounding `ModalContent` appends after `className`. A 3rem gutter each side
// keeps the 48px icon rail clear of the dialog at any desktop width. The
// vertical gutter is at least the desktop app's titlebar band
// (`--kx-titlebar-inset`, 40px on macOS, 0 on the web): Electron collects drag
// regions without stacking order, so a dialog edge inside the band would drag
// the window.
const DIALOG_CONTENT_CLASS = cn(
  'flex! flex-col! gap-0! space-y-0! overflow-hidden! p-0',
  'bg-surface! inset-auto! top-1/2! left-1/2! -translate-x-1/2! -translate-y-1/2!',
  'h-[min(52rem,calc(100dvh-2*max(2rem,var(--kx-titlebar-inset,0px))))]! max-h-none! min-h-0! w-[min(72rem,calc(100vw-6rem))]! max-w-none!',
  'rounded-xl! border!',
);

interface SettingsPanelViewProps {
  open: boolean;
  tab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  onOpenChange: (open: boolean) => void;
  isMobile: boolean;
  /** `fullscreen` unless the caller asks for the centred dialog. */
  layout?: SettingsPanelLayout;
  /** Required by the `workspace` pane, and by nothing else — see
   *  `SettingsPanelShellProps`. `undefined` outside a project, which is the
   *  same condition that filters that pane out. */
  projectId: string | undefined;
  accountId: string | undefined;
  groups: readonly RailGroup[];
  allItems: readonly RailItem[];

  organizations?: readonly AccountMembership[];
  organizationCopy: AccountMembershipsCopy;
  /** The signed-in person, for the sidebar header. */
  identity?: ProfileIdentity;
  chrome: SettingsRailChromeCopy;
  modalTitle: string;
  /** Mobile: open on the current tab's pane, not on the section list. */
  startOnPane?: boolean;
}

export function SettingsPanelView({
  open,
  tab,
  onTabChange,
  onOpenChange,
  isMobile,
  layout = 'fullscreen',
  projectId,
  accountId,
  groups,
  allItems,
  organizations,
  organizationCopy,
  identity,
  chrome,
  modalTitle,
  startOnPane,
}: SettingsPanelViewProps) {
  const dialog = layout === 'dialog';
  return (
    <Modal open={open} onOpenChange={onOpenChange}>
      <ModalContent
        showCloseButton={false}
        // A dialog leaves the app visible around it: a click there closes it.
        closeOnOutsideClick={dialog}
        variant="base"
        animation="none"
        aria-describedby={undefined}
        onEscapeKeyDown={(event) => {
          // Escape in a text field belongs to the field (cancel a rename), not the dialog.
          // The rail's search field is the exception: empty, Escape closes the dialog.
          const target = event.target as HTMLInputElement | null;
          const emptySearch = target?.hasAttribute?.('data-settings-search') === true && target.value === '';
          if (hasOpenFloatingLayer() || hasOpenNestedDialog() || (isTextEntry(event.target) && !emptySearch)) {
            event.preventDefault();
          }
        }}
        // `side="fullscreen"` in both layouts; the class constants above say why.
        side="fullscreen"
        className={dialog ? DIALOG_CONTENT_CLASS : FULLSCREEN_CONTENT_CLASS}
      >
        <ModalTitle className="sr-only">{modalTitle}</ModalTitle>
        <SettingsPanelShell
          tab={tab}
          onTabChange={onTabChange}
          isMobile={isMobile}
          layout={layout}
          projectId={projectId}
          accountId={accountId}
          groups={groups}
          allItems={allItems}
          organizations={organizations}
          organizationCopy={organizationCopy}
          identity={identity}
          chrome={chrome}
          startOnPane={startOnPane}
        />
      </ModalContent>
    </Modal>
  );
}

export type SettingsPanelShellProps = Omit<
  SettingsPanelViewProps,
  'open' | 'onOpenChange' | 'modalTitle' | 'organizationCopy'
> & {
  organizationCopy?: AccountMembershipsCopy;
};

export function SettingsPanelShell({
  tab,
  onTabChange,
  isMobile,
  layout = 'fullscreen',
  projectId,
  accountId,
  groups,
  allItems,
  organizations = [],
  organizationCopy = DEFAULT_ACCOUNT_MEMBERSHIPS_COPY,
  identity,
  chrome,
  startOnPane = false,
}: SettingsPanelShellProps) {
  // A heading over a lone group labels nothing — it is the only group, and the
  // dialog's own title already says Settings. It comes back the moment a
  // second group does — or the Organizations block, which is a second list
  // under the same rail — which is the only case where the label does work.
  const showGroupLabels = groups.length > 1 || organizations.length > 0;
  const activeItem = allItems.find((item) => isRailItemActive(item, tab));
  // Mobile only: the list screen, or the pane screen. A caller that opened
  // settings on a named tab lands on that pane.
  const [mobilePane, setMobilePane] = useState(startOnPane);
  const railProps = { groups, showGroupLabels, organizations, organizationCopy, chrome };
  const closeButton = (
    <ModalClose asChild>
      <Button
        variant="ghost"
        size="icon-sm"
        className="kx-settings-mobile-close text-muted-foreground hit-area-2 shrink-0"
        aria-label={chrome.close}
      >
        <Close className="text-foreground size-4 stroke-1" />
      </Button>
    </ModalClose>
  );

  return (
    /* `activationMode="manual"`: `Tabs` defaults to "automatic", which SELECTS
       each tab as arrow keys pass over it. Every pane here fetches on mount,
       so under the default, arrowing down the rail mounts each pane it passes
       and fires that pane's queries — a cost only keyboard users pay, and one
       neither tsc nor the suite can see. WAI-ARIA's own guidance is manual
       activation whenever selecting a tab has a side effect. Arrow moves
       focus; Enter/Space selects. */
    <SettingsRailCopyProvider groups={groups} chrome={chrome}>
      <Tabs
        value={tab}
        onValueChange={(next) => onTabChange(next as SettingsTab)}
        orientation="vertical"
        activationMode="manual"
        className={cn('min-h-0 flex-1 gap-0', isMobile ? 'flex flex-col' : 'grid')}
        // The shell's own sidebar width, so the overlay and `/accounts/[id]`
        // measure the same column. In the dialog the column gives up width as
        // the dialog narrows (30% of it, never under 13rem), so the pane keeps
        // room for its rows.
        style={
          isMobile
            ? undefined
            : {
                gridTemplateColumns:
                  layout === 'dialog'
                    ? `clamp(13rem, 30%, ${SETTINGS_SIDEBAR_WIDTH_PX}px) 1fr`
                    : `${SETTINGS_SIDEBAR_WIDTH_PX}px 1fr`,
              }
        }
      >
        <SettingsRail
          isMobile={isMobile}
          mobilePane={mobilePane}
          railProps={railProps}
          identity={identity}
          closeButton={closeButton}
          onPick={() => setMobilePane(true)}
          // A centred dialog is not the window's title band: no drag region,
          // no traffic-light clearance in the desktop app.
          titlebar={layout === 'fullscreen'}
        />
        <main
          className={cn(
            'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-inherit',
            layout === 'dialog' && '@container',
            isMobile && !mobilePane && 'hidden',
          )}
        >
          {isMobile ? (
            mobilePane && (
              <header
                className="kx-titlebar-row kx-titlebar-band-height kx-settings-mobile-titlebar flex h-11 shrink-0 items-center gap-1 border-b px-2"
                data-sidebar-collapsed=""
              >
                <Button
                  variant="ghost"
                  size="xs"
                  className={backPillClass()}
                  onClick={() => setMobilePane(false)}
                >
                  <BackPillBody label={chrome.settings} />
                </Button>
                <span className="min-w-0 flex-1 truncate text-sm font-medium">
                  {activeItem?.label}
                </span>
                {closeButton}
              </header>
            )
          ) : (
            /* The 44px `Settings / <pane>` bar the account shell puts over its
             content (`account-settings-shell.tsx`). Neither crumb is a link:
             Settings is where you are, and the pane is picked in the rail. */
            <header
              className={cn(
                'flex h-11 shrink-0 items-center border-b px-2',
                layout === 'fullscreen' && 'kx-titlebar-row kx-titlebar-band-height',
              )}
            >
              <Breadcrumb className="min-w-0 flex-1">
                <BreadcrumbList className="text-foreground flex-nowrap gap-1 text-sm font-medium sm:gap-1">
                  <BreadcrumbItem className="min-w-0">
                    <span className="flex h-7 items-center px-2">{chrome.settings}</span>
                  </BreadcrumbItem>
                  {activeItem ? (
                    <>
                      <BreadcrumbSeparator>
                        <span aria-hidden className="bg-border block h-3.5 w-px rotate-12" />
                      </BreadcrumbSeparator>
                      <BreadcrumbItem className="min-w-0">
                        <BreadcrumbPage className="flex h-7 items-center truncate px-2 font-medium">
                          {activeItem.label}
                        </BreadcrumbPage>
                      </BreadcrumbItem>
                    </>
                  ) : null}
                </BreadcrumbList>
              </Breadcrumb>
            </header>
          )}
          {allItems.map((item) => (
            <TabsContent
              key={item.tab}
              value={item.tab}
              // The rail's search can hide this pane's tab; the name stays.
              aria-label={item.label}
              /* The account pane's gutters (`account-pane.tsx`: 48px around a
               centred column). The pane scrolls, the frame does not. */
              // The dialog is narrower than the window: its gutters follow the
              // pane's own width (`@container` on <main>), not the window's.
              className={cn(
                'flex min-h-0 w-full flex-1 flex-col overflow-y-auto',
                layout === 'dialog' ? 'px-6 py-8 @3xl:px-12 @3xl:py-12' : 'px-4 py-10 sm:px-12 sm:py-12',
              )}
            >
              <SettingsTabPane
                item={item}
                active={item.tab === tab}
                projectId={projectId}
                accountId={accountId}
              />
            </TabsContent>
          ))}
        </main>
      </Tabs>
    </SettingsRailCopyProvider>
  );
}

function SettingsTabPane({
  item,
  active,
  projectId,
  accountId,
}: {
  item: RailItem;
  active: boolean;
  projectId: string | undefined;
  accountId: string | undefined;
}) {
  if (!active) return null;

  // Workspace name and icon have one implementation and one set of mutations,
  // and this is now its only mount: `/workspaces/<id>/config` and the
  // `capabilities/project-settings/` directory behind it were both retired on
  // 2026-09-02. This pane was the second door; it is the only door.
  //
  // The `projectId` guard is belt-and-braces: the row is filtered out of the
  // rail whenever there is no project, so this branch is unreachable without
  // one. It is here so the pane degrades to its own label rather than
  // rendering `GeneralTab` with an empty id if that gate is ever loosened.
  const panes: Partial<Record<SettingsTab, () => React.ReactNode>> = {
    workspace: () => (projectId ? <GeneralTab projectId={projectId} /> : null),
    sandbox: () =>
      projectId ? (
        <div className="space-y-8">
          <SandboxTab projectId={projectId} />
          <SnapshotsTab projectId={projectId} />
        </div>
      ) : null,
    'feature-flags': () => (projectId ? <ExperimentalTab projectId={projectId} /> : null),
    profile: () => <ProfileTab />,
    security: () => <SecurityTab />,
    appearance: () => <AppearanceTab />,
    sessions: () => <SessionsTab />,
    preferences: () => <PreferencesTab />,
    connected: () => <ConnectedAccountsTab accountId={accountId} />,
    chrome: () => <ChromeConnectionsTab />,
    tokens: () => <TokensTab accountId={accountId} />,
    credits: () => <CreditsTab accountId={accountId} />,
    plan: () => <PlanTab accountId={accountId} />,
    'personal-keys': () => <TokensTab accountId={accountId} personal />,
    mcp: () => <McpTab />,
    computer: () => (projectId ? <ComputerTab projectId={projectId} /> : null),
  };
  const pane = panes[item.tab];
  // The rail's own gate — one rule for which tabs need a project.
  if (pane && isSettingsTabAllowed(item.tab, { hasProject: !!projectId }))
    return pane();

  // Unreachable while every `SettingsTab` member has a branch above, and kept
  // for the next one: a tab added to the union with no branch renders its own
  // name rather than an empty pane.
  return (
    <div className="p-6">
      <SettingsSectionHeader title={item.label} />
    </div>
  );
}

/**
 * The rail's rows: the settings groups, then the organizations. The desktop
 * sidebar and the mobile home screen draw the same list.
 */
