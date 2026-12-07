'use client';

import { useTranslations } from '../../i18n';
/**
 * Review Center — one item, in the inbox's detail pane (`ReviewDetail`): a
 * toolbar with the kind, state and verdicts, then the title, the facts, the
 * kind's body and, for a change, the live file diffs.
 *
 * Actions mutate parent state optimistically via the passed handlers.
 */

import { Badge } from '../../primitives/badge';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from '../../primitives/item';
import { Kbd } from '../../primitives/kbd';
import Loading from '../../primitives/loading';
import { DiffStat } from '../../primitives/status';
import { errorToast, infoToast, successToast } from '../../primitives/toast';
import { useProjectContext } from '../../files/project/context';
import { getFileIcon } from '../../files/project/components/file-icon';
import {
  useChangeRequest,
  useChangeRequestDiff,
  useChangeRequestMergePreview,
} from '../../files/project/hooks/use-change-requests';
import { canRevertChangeRequest } from '../../files/project/change-request-outcome';
import { ChangeRequestOutcomeNote } from '../../files/project/components/change-request-outcome-note';
import { ChangeRequestRevertButton } from '../../files/project/components/change-request-revert-button';
import { ShowContentRenderer } from '../../files/renderers/show-content-renderer';
import { getShowFileCategory } from '../../files/renderers/show-type-utils';
import {
  SessionDriveFilesScope,
  sessionDriveMountPath,
} from '../../internal/files/session-drive-files';
import { useFilePreviewStore } from '../../internal/stores/file-preview-store';
import { cn } from '../../internal/lib/utils';
import { splitPath } from '../../changes';
import type {
  ChangeRequestDismissInput,
  ChangeRequestReplyAnchor,
  ChangeRequestReplyInput,
  ChangeRequestReplyMode,
  ReviewVerdict,
} from '@kortix/sdk';
import {
  ArrowLeftIcon as ArrowLeft,
  ArrowUpRightIcon as ArrowUpRight,
  ArrowCounterClockwiseIcon as ArrowCounterClockwise,
  CheckIcon as Check,
  CheckCircleIcon as CheckCircleSolid,
  ClockIcon as Clock,
  DotsThreeIcon as DotsThree,
  GitDiffIcon as GitDiff,
  EyeIcon as Eye,
  LinkSimpleIcon as LinkSimple,
  SparkleIcon as SparklesSolid,
  XCircleIcon as XCircle,
  XIcon as X,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { ChangeFiles, type ChangeFileFocus } from './change-files';
import { ChangeOutputPreview } from './change-output-preview';
import { OutputTiles, isPreviewableOutput, isPreviewedType, type OutputTileFile } from './change-output-tiles';
import { FileTypeIcon, fileTypeKind } from '../../icons/file-type-icon';
import { Hint } from '../../primitives/hint';
import { formatItemAgeLong } from './review-actions';
import { PROPERTY, RiskSummary } from './risk-badge';
import { riskBlockerLine, riskReasonLines } from './risk-copy';
import { changeRequestMergeFacts, mergeNote } from './undo-copy';
import { readMergeError } from './merge-failure';
import { DismissReasonPopover } from './dismiss-reason-popover';
import { commentAnchors, useOutputComments } from './output-comments';
import { ReviewChoices } from './review-choices';
import { KeyCap, ReviewComposer } from './review-composer';
import { RiskMenu, type SettableRisk } from './risk-menu';
import { canReplyOn, changeChoices, isMergeChoice, mergeNeedsConfirm, riskRefusalKey } from './review-v2';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import {
  APPROVAL_ACTION_ICON,
  ROW_STATUS_GLYPH,
  ROW_TILE,
  ROW_TILE_NEUTRAL,
  STATUS_META,
  VERIFICATION_BADGE,
  reviewKindLabel,
  reviewStatusLabel,
} from './review-meta';
import { type ApprovalAction, type ReviewItem, type ReviewStatus, isSafeRisk } from './types';

export interface ReviewActions {
  resolve: (id: string, status: ReviewStatus, toast?: string, feedback?: string) => void;
  decideAction: (itemId: string, actionId: string, decision: 'approved' | 'denied') => void;
  /** Open the item's originating session (e.g. to watch the agent revise). */
  openSession?: (sessionId: string) => void;
  /** Live-data mode: verdicts go to the server through `resolve()`. */
  connected?: boolean;
  /** The review item id currently mid-mutation, if any — drives the
   *  per-item `Loading` state on Approve/Deny while connected. */
  pendingId?: string | null;
  /** Which verdict `pendingId`'s in-flight mutation is — so Approve and Deny
   *  don't both show `Loading` at once. */
  pendingDecision?: 'approve' | 'deny' | null;
  /** Start a real session from the blocked Change Request head branch. */
  recoverChange?: (item: Extract<ReviewItem, { kind: 'change' }>, conflicts: string[]) => void;
  recoveringCrId?: string | null;
  /** Whether this viewer may give `verdict` on `item` (KRTX-1720): the inbox's
   *  `reviewVerdictAllowed` over the viewer's leaves. A control for a verdict
   *  it refuses does not render. */
  allows: (item: ReviewItem, verdict: ReviewVerdict) => boolean;
  /**
   * Send one reply to a change's origin session (`replyToChangeRequest`).
   * Rejects with the API error; the pane names it. Absent: no composer.
   */
  reply?: (item: Extract<ReviewItem, { kind: 'change' }>, input: ChangeRequestReplyInput) => Promise<unknown>;
  /** Set a change's risk level (`setChangeRequestRisk`). Rejects with the API error. Absent: no risk menu. */
  setRisk?: (item: Extract<ReviewItem, { kind: 'change' }>, level: SettableRisk) => Promise<unknown>;
  /** Dismiss a change with an optional reason and note. Absent: Dismiss asks no question. */
  dismissChange?: (item: Extract<ReviewItem, { kind: 'change' }>, input: ChangeRequestDismissInput) => void;
}

/** What the inbox's keys do in the open pane: a composer mode, Dismiss, a choice. */
export interface PaneHandle {
  compose: (mode: ChangeRequestReplyMode) => void;
  dismiss: () => void;
  choose: (index: number) => void;
  /** The pane's Merge, as its button would. False when Merge cannot run now. */
  merge: () => boolean;
}

/** A muted bordered panel — the friendly content surface. */
function Panel({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={cn('bg-popover rounded-md border px-4 py-3.5', className)}>{children}</div>
  );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return <div className="text-muted-foreground mb-2 text-sm font-semibold">{children}</div>;
}

// ── change ────────────────────────────────────────────────────────────────
/** A diff file, as the pane reads it: the live diff's list, else the item's own. */
type DiffFile = { path: string; status: string };

/** The file an outcome line names, and what the agent says about it. */
export interface OutcomeFileLine {
  path: string;
  description?: string;
}

// A path is one token with a folder or an extension, optionally in backticks:
// `reports/q3.pdf`, `index.html`. A short lead-in may come first ("New page
// community/board.md: …"). A sentence with a word and a colon ("Note: …")
// names no file.
const OUTCOME_FILE_LINE =
  /^(?:[-*•]\s*)?(?:([^:`]{1,40}?)\s+)?`?([^\s:`]*\/[^\s:`]+|[^\s:/`]+\.[A-Za-z][A-Za-z0-9]{0,7})`?\s*(?::\s+(.+))?$/;

/**
 * Reads one "What changed" line as `path: description`. Null for a line that
 * names no file: it renders as plain text. A lead-in before the path stays
 * in the description.
 */
export function parseOutcomeLine(line: string): OutcomeFileLine | null {
  const match = OUTCOME_FILE_LINE.exec(line.trim());
  if (!match) return null;
  const [, lead, path, note] = match;
  // "Format script in package.json": with no note, the whole line says what
  // happened to the file.
  if (lead && !note) return { path, description: line.trim().replace(/^[-*•]\s*/, '') };
  const description = [lead?.trim(), note?.trim()].filter(Boolean).join(' · ');
  return description ? { path, description } : { path };
}

/** How many output paths a list row reads. */
const ROW_OUTPUTS = 6;

/**
 * The outputs a change's list row shows as type icons: the files its agent
 * reported (`path: description` lines) that What changed draws as pictures
 * or text, at most six. Empty when the agent named none.
 */
export function changeOutputPaths(item: Extract<ReviewItem, { kind: 'change' }>): string[] {
  const d = item.detail;
  const summary = `#${d.number} · ${d.advanced.headRef} → ${d.advanced.baseRef}`;
  const paths: string[] = [];
  for (const line of d.whatChanged ?? []) {
    if (line === summary) continue;
    const file = parseOutcomeLine(line);
    if (file && isPreviewableOutput(file.path) && !paths.includes(file.path)) paths.push(file.path);
    if (paths.length === ROW_OUTPUTS) break;
  }
  return paths;
}

/** The diff file an outcome path names: the same path, or the one it is a tail of. */
function matchDiffFile(path: string, files: DiffFile[]): string | null {
  const clean = path.replace(/^\.?\//, '');
  const hit =
    files.find((f) => f.path === clean) ??
    files.find((f) => f.path.endsWith(`/${clean}`) || clean.endsWith(`/${f.path}`));
  return hit?.path ?? null;
}

/** How many output rows show before the rest fold into "N more files". */
const OUTPUT_ROWS = 8;

/**
 * "What changed" as outputs: each `path: description` line is a file row
 * (its type's glyph, the name, the folder, what the agent says about it), a
 * line without a path is plain text, and a preview link is a link row. A
 * change whose agent reported nothing lists the files it adds. A file row
 * opens the file full screen as it is on the change's head; its trailing
 * button shows the file's diff in Changes below.
 */
function WhatChanged({
  lines,
  impact,
  previewUrl,
  diffFiles,
  onShowFile,
  onPreviewFile,
  projectId,
  headRef,
}: {
  lines: string[];
  impact?: string;
  previewUrl?: string;
  diffFiles: DiffFile[];
  onShowFile: (path: string) => void;
  onPreviewFile?: (path: string) => void;
  projectId: string;
  headRef: string;
}) {
  const tOutcome = useTranslations('hardcodedUi.reviewOutcome');
  const parsed = lines.map((line) => ({ line, file: parseOutcomeLine(line) }));
  const text = parsed.filter((p) => !p.file).map((p) => p.line);
  const reported = parsed.flatMap((p) => (p.file ? [p.file] : []));
  const files: OutcomeFileLine[] =
    lines.length > 0
      ? reported
      : diffFiles.filter((f) => f.status === 'added').map((f) => ({ path: f.path }));
  // Preview first: an output the head still has, of a type a tile can draw,
  // is a tile. Code and the rest stay compact rows.
  const tiles: OutputTileFile[] = [];
  const rows: OutcomeFileLine[] = [];
  for (const file of files) {
    const target = diffFiles.length > 0 ? matchDiffFile(file.path, diffFiles) : file.path;
    if (onPreviewFile && target && !isDeletedIn(file.path, diffFiles) && isPreviewableOutput(target)) {
      tiles.push({ path: file.path, target });
    } else {
      rows.push(file);
    }
  }
  const shown = rows.slice(0, OUTPUT_ROWS);
  const more = rows.length - shown.length;
  if (text.length === 0 && files.length === 0 && !impact && !previewUrl) return null;
  return (
    <section data-pane-part="what-changed" className="space-y-3">
      <h2 className="text-foreground text-sm font-medium">{tOutcome('whatChanged')}</h2>
      {text.length > 0 && (
        <ul className="text-muted-foreground list-disc space-y-1 pl-5 text-sm">
          {text.map((line) => (
            <li key={line} className="text-pretty">
              {line}
            </li>
          ))}
        </ul>
      )}
      {tiles.length > 0 && onPreviewFile ? (
        <OutputTiles files={tiles} projectId={projectId} headRef={headRef} onOpen={onPreviewFile} />
      ) : null}
      {shown.length > 0 || previewUrl ? (
        <ul className="-mx-3">
          {shown.map((file) => (
            <OutputRow
              key={file.path}
              file={file}
              // Before the diff loads every row may ask; once it has, only a
              // row whose file is in it.
              target={diffFiles.length > 0 ? matchDiffFile(file.path, diffFiles) : file.path}
              deleted={isDeletedIn(file.path, diffFiles)}
              onShowFile={onShowFile}
              onPreviewFile={onPreviewFile}
            />
          ))}
          {previewUrl ? <PreviewLinkRow url={previewUrl} /> : null}
        </ul>
      ) : null}
      {more > 0 ? (
        <p className="text-muted-foreground text-xs tabular-nums">{tOutcome('moreFiles', { count: more })}</p>
      ) : null}
      {impact ? <p className="text-muted-foreground text-sm text-pretty">{impact}</p> : null}
    </section>
  );
}

const OUTPUT_ROW = 'flex w-full min-w-0 items-start gap-2.5 rounded-md px-3 py-2 text-left';

/** Changes keeps text and code, and a deleted file of any type: only its diff shows it went. */
const notPreviewed = (file: { path: string; status: string }) =>
  !isPreviewedType(file.path) || file.status === 'deleted' || file.status === 'D';

/** True when the diff deletes the file an outcome path names: there is nothing at the head to open. */
function isDeletedIn(path: string, files: DiffFile[]): boolean {
  const hit = matchDiffFile(path, files);
  return !!hit && files.some((f) => f.path === hit && (f.status === 'deleted' || f.status === 'D'));
}

const ROW_HOVER =
  'hover:bg-hover duration-fast focus-visible:ring-ring transition-colors focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset';

/**
 * One output: the file type's glyph, the name in ink, its folder and the
 * agent's note muted. The row opens the preview; the trailing button shows
 * the diff. A deleted file, or one with no preview, shows the diff instead.
 */
function OutputRow({
  file,
  target,
  deleted,
  onShowFile,
  onPreviewFile,
}: {
  file: OutcomeFileLine;
  target: string | null;
  deleted: boolean;
  onShowFile: (path: string) => void;
  onPreviewFile?: (path: string) => void;
}) {
  const tOutcome = useTranslations('hardcodedUi.reviewOutcome');
  const { name, dir } = splitPath(file.path);
  const body = (
    <>
      <FileTypeIcon name={name} className="mt-0.5 size-4" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="min-w-0 truncate text-sm">
          <span className="text-foreground font-medium">{name}</span>
          {dir ? <span className="text-muted-foreground ml-1.5">{dir}</span> : null}
        </span>
        {file.description ? (
          <span className="text-muted-foreground mt-0.5 text-sm text-pretty">{file.description}</span>
        ) : null}
      </span>
    </>
  );
  const preview = target && !deleted && onPreviewFile ? target : null;
  if (preview && target) {
    return (
      <li
        data-output-file={file.path}
        data-file-icon={fileTypeKind(name)}
        title={file.path}
        className="flex items-stretch"
      >
        <button
          type="button"
          data-output-preview=""
          aria-label={tOutcome('previewFile', { name })}
          onClick={() => onPreviewFile?.(preview)}
          className={cn(OUTPUT_ROW, 'flex-1', ROW_HOVER)}
        >
          {body}
        </button>
        <button
          type="button"
          aria-label={tOutcome('showChanges', { name })}
          title={tOutcome('showChanges', { name })}
          onClick={() => onShowFile(target)}
          className={cn('text-muted-foreground hover:text-foreground flex w-10 shrink-0 items-start justify-center pt-2.5', ROW_HOVER)}
        >
          <GitDiff aria-hidden className="size-4" />
        </button>
      </li>
    );
  }
  return (
    <li data-output-file={file.path} data-file-icon={fileTypeKind(name)} title={file.path}>
      {target ? (
        <button
          type="button"
          aria-label={tOutcome('showChanges', { name })}
          onClick={() => onShowFile(target)}
          className={cn(OUTPUT_ROW, ROW_HOVER)}
        >
          {body}
        </button>
      ) : (
        <div className={OUTPUT_ROW}>{body}</div>
      )}
    </li>
  );
}

/** The agent's preview link: a link glyph and the host it opens. */
function PreviewLinkRow({ url }: { url: string }) {
  const host = new URL(url).host;
  return (
    <li data-output-link={host}>
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className={cn(
          OUTPUT_ROW,
          'hover:bg-hover duration-fast focus-visible:ring-ring items-center transition-colors focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset',
        )}
      >
        <LinkSimple aria-hidden className="text-muted-foreground size-4 shrink-0" />
        <span className="text-foreground min-w-0 flex-1 truncate text-sm font-medium">{host}</span>
        <ArrowUpRight aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
      </a>
    </li>
  );
}

/**
 * Changes, the diff list, mounted when it nears the viewport: the diff text
 * renders only for a reader who scrolls to it. The query behind it already
 * ran for the counts, so mounting costs no request. A file row that asks for
 * a file mounts it at once.
 */
function LazyChangeFiles({
  crId,
  focus,
  onPreviewFile,
  include,
}: {
  crId: string;
  focus: ChangeFileFocus | null;
  onPreviewFile?: (path: string) => void;
  include?: (file: { path: string; status: string }) => boolean;
}) {
  const tOutcome = useTranslations('hardcodedUi.reviewOutcome');
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const el = ref.current;
    if (near || !el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setNear(true);
          io.disconnect();
        }
      },
      { rootMargin: '600px 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [near]);
  return (
    <div ref={ref} data-pane-part="changes">
      {near || focus ? (
        <ChangeFiles crId={crId} focus={focus} onPreviewFile={onPreviewFile} include={include} />
      ) : (
        <h2 className="text-foreground text-sm font-medium">{tOutcome('changes')}</h2>
      )}
    </div>
  );
}

/**
 * A change, outcome first (contract C3): the risk and what to do about it,
 * what it made, what the agent checked, then Changes, the diff list. The
 * title, refs, counts and properties sit above it in `ReviewDetail`.
 */
/** What the pane adds to a change in Review v2: the agent's choices and comments on outputs. */
interface ChangeTalk {
  choices: { label: string; recommended: boolean }[];
  onChoose: (index: number) => void;
  /** Comments on outputs can be sent: the change has a session to reply to. */
  canComment: boolean;
  sendComments: (anchors: ChangeRequestReplyAnchor[]) => Promise<unknown>;
}

function ChangeBody({
  item,
  actions,
  onClose,
  conflicts,
  talk,
}: {
  item: Extract<ReviewItem, { kind: 'change' }>;
  actions: ReviewActions;
  onClose: () => void;
  conflicts: string[];
  talk?: ChangeTalk;
}) {
  const tComments = useTranslations('hardcodedUi.reviewV2.comments');
  const comments = useOutputComments();
  const [sendingComments, setSendingComments] = useState(false);
  const sendComments = () => {
    if (!talk) return;
    const anchors = commentAnchors(comments.comments);
    if (anchors.length === 0) return;
    // Optimistic: the drafts leave the rail now and come back if the send fails.
    const drafts = comments.comments;
    comments.clear();
    setSendingComments(true);
    talk
      .sendComments(anchors)
      .then(
        () => successToast(tComments('sent', { count: anchors.length })),
        () => comments.restore(drafts),
      )
      .finally(() => setSendingComments(false));
  };
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  const tOutcome = useTranslations('hardcodedUi.reviewOutcome');
  const d = item.detail;
  const verification = d.verification ?? [];
  const checked = d.checked ?? [];
  const requested = d.requestedChanges ?? [];
  const recovering = actions.recoveringCrId === d.crId;
  const waiting = item.status === 'needs_you';
  const translate = (key: string, values?: Record<string, string | number>) =>
    tRisk(key as never, values as never);
  // Not rated yet: the server has not sent its reasons.
  const rated = d.riskReasons !== undefined;
  const blocker = riskBlockerLine(d, translate);
  // Shared with the counts and `ChangeFiles` (same query key): no extra request.
  const diff = useChangeRequestDiff(d.crId ?? null);
  const diffFiles: DiffFile[] = diff.data?.files ?? d.advanced.files;
  const [focus, setFocus] = useState<ChangeFileFocus | null>(null);
  // The outputs a reviewer can open: every file the change leaves at its head.
  const projectId = useProjectContext()?.projectId ?? '';
  const headRef = diff.data?.head_sha || d.advanced.headSha || d.advanced.headRef;
  const outputs = diffFiles.filter((f) => f.status !== 'deleted' && f.status !== 'D').map((f) => f.path);
  const [preview, setPreview] = useState<{ paths: string[]; index: number } | null>(null);
  const openPreview =
    projectId && headRef
      ? (path: string) => {
          const paths = outputs.includes(path) ? outputs : [path, ...outputs];
          setPreview({ paths, index: paths.indexOf(path) });
        }
      : undefined;
  return (
    <>
      <ChangeOutputPreview
        projectId={projectId}
        headRef={headRef}
        paths={preview?.paths ?? []}
        index={preview?.index ?? null}
        onIndexChange={(index) => setPreview((prev) => (prev ? { ...prev, index } : prev))}
        onClose={() => setPreview(null)}
        comments={
          talk?.canComment ? { state: comments, onSend: sendComments, sending: sendingComments } : undefined
        }
      />
      {rated || blocker ? (
        <div data-pane-part="risk">
          <RiskSummary
            risk={rated ? item.risk : null}
            reasons={riskReasonLines(d, translate)}
            blockers={blocker ? [blocker] : []}
            pending={waiting}
          />
        </div>
      ) : null}

      {talk && talk.choices.length > 0 ? (
        <ReviewChoices choices={talk.choices} onChoose={talk.onChoose} />
      ) : null}

      {requested.length > 0 && (
        <Item variant="outline" size="sm">
          <ItemContent>
            <ItemTitle>{tI18nComplete.raw('textb0eabce39690')}</ItemTitle>
            <ul className="text-foreground list-disc space-y-1 pl-5 text-sm">
              {requested.map((r) => (
                <li key={r.at ?? r.text} className="text-pretty">
                  {r.text}
                </li>
              ))}
            </ul>
            <ItemDescription>{tI18nComplete.raw('texte648ea58ae80')}</ItemDescription>
          </ItemContent>
          {item.sessionId && actions.openSession ? (
            <ItemActions>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  actions.openSession?.(item.sessionId as string);
                  onClose();
                }}
              >
                {tI18nComplete.raw('textd1636c646e66')}
              </Button>
            </ItemActions>
          ) : null}
        </Item>
      )}

      {conflicts.length > 0 && (
        <Item variant="warning" size="sm">
          <ItemContent>
            <ItemTitle>
              {tI18nComplete.raw('text62e2514edc8d')} {conflicts.length}{' '}
              {conflicts.length === 1 ? 'file' : 'files'}
            </ItemTitle>
            <ItemDescription>{tI18nComplete.raw('text0ffc4db692f7')}</ItemDescription>
          </ItemContent>
          {/* The fix stands in for Merge, so it follows the merge verdict. */}
          {actions.allows(item, 'approve') ? (
            <ItemActions>
              <Button
                size="sm"
                disabled={recovering}
                onClick={() => {
                  if (actions.recoverChange) {
                    actions.recoverChange(item, conflicts);
                  } else {
                    actions.resolve(item.id, 'waiting', tI18nComplete.raw('text92bb0a437a39'));
                    onClose();
                  }
                }}
              >
                {recovering ? <Loading className="size-3.5 shrink-0" /> : null}
                {tI18nComplete.raw('text30afafe4c16e')}
              </Button>
            </ItemActions>
          ) : null}
        </Item>
      )}

      <WhatChanged
        // With no report and no description, the SDK falls back to the API
        // row's summary (`#128 · <head> → main`): that names no output, and
        // the refs already show above. Such a change lists the files it adds.
        lines={(d.whatChanged ?? []).filter(
          (line) => line !== `#${d.number} · ${d.advanced.headRef} → ${d.advanced.baseRef}`,
        )}
        impact={d.impact}
        previewUrl={httpUrl(d.previewUrl)}
        diffFiles={diffFiles}
        onShowFile={(path) => setFocus((prev) => ({ path, seq: (prev?.seq ?? 0) + 1 }))}
        onPreviewFile={openPreview}
        projectId={projectId}
        headRef={headRef ?? ''}
      />

      {(checked.length > 0 || verification.length > 0) && (
        <section data-pane-part="checked" className="space-y-2">
          <div className="flex items-baseline gap-2">
            <h2 className="text-foreground text-sm font-medium">{tOutcome('checked')}</h2>
            <span className="text-muted-foreground text-xs">{tOutcome('reportedByAgent')}</span>
          </div>
          {checked.length > 0 && (
            <ul className="text-muted-foreground list-disc space-y-1 pl-5 text-sm">
              {checked.map((line) => (
                <li key={line} className="text-pretty">
                  {line}
                </li>
              ))}
            </ul>
          )}
          {verification.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {verification.map((v) => (
                <Badge key={v.label} variant={VERIFICATION_BADGE[v.tone]}>
                  {v.label}
                </Badge>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Changes lists only what reads as a diff: text and code. Documents,
          slides, sheets, pages and images are pictures in What changed. */}
      {d.crId && diffFiles.some(notPreviewed) ? (
        <LazyChangeFiles crId={d.crId} focus={focus} onPreviewFile={openPreview} include={notPreviewed} />
      ) : null}
    </>
  );
}

// ── approval ──────────────────────────────────────────────────────────────
// Connector calls never reach this page: the inbox opens them in
// `ApprovalDecisionPane`. What is left here is the native multi-action approval.
function ApprovalActionRow({
  action,
  connected,
  pending,
  readOnly,
  onApprove,
  onDeny,
  onOpenSession,
}: {
  action: ApprovalAction;
  connected?: boolean;
  /** 'approve' | 'deny' while this row's own mutation is in flight. */
  pending?: 'approve' | 'deny' | null;
  /** Display-only row — the decision lives elsewhere (the whole-item bar for
   *  connected multi-action approvals, where one verdict covers every row). */
  readOnly?: boolean;
  onApprove: () => void;
  onDeny: () => void;
  onOpenSession?: () => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const Icon = APPROVAL_ACTION_ICON[action.icon];
  const safe = isSafeRisk(action.risk);
  const args = action.argsPreview ?? [];
  const busy = !!pending;
  return (
    <div className="bg-popover rounded-md border px-4 py-3">
      <div className="flex items-start gap-3">
        <span
          className={cn(
            'flex size-9 shrink-0 items-center justify-center rounded-sm',
            safe ? 'bg-kortix-green/15' : 'bg-kortix-orange/15',
          )}
        >
          <Icon className={cn('size-5', safe ? 'text-kortix-green' : 'text-kortix-orange')} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-foreground text-sm font-medium">{action.title}</span>
          </div>
          <div className="text-muted-foreground mt-0.5 text-sm text-pretty">
            {action.consequence}
          </div>
          {/* The concrete arguments — recipients, amount, command — so the human
              decides on the real thing, not just the verb. */}
          {args.length > 0 && (
            <dl className="border-border mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-t pt-2 text-xs">
              {args.map((a) => (
                <div key={a.key} className="col-span-2 grid grid-cols-subgrid">
                  <dt className="text-muted-foreground font-mono">{a.key}</dt>
                  <dd className="text-foreground truncate font-mono" title={a.value}>
                    {a.value}
                  </dd>
                </div>
              ))}
            </dl>
          )}
          <div className="text-muted-foreground mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
            <span className="font-mono">
              {action.connector} · {action.action}
            </span>
            <span>{tI18nComplete.raw('text3b9453dad42b')}</span>
            <span>{action.policySource}</span>
          </div>
        </div>
        <div className="shrink-0">
          {action.decided ? (
            <Badge variant={action.decided === 'approved' ? 'success' : 'destructive'}>
              {action.decided === 'approved' ? 'Approved' : 'Denied'}
            </Badge>
          ) : readOnly ? null : (
            <div className="flex flex-col items-end gap-1.5">
              <div className="flex items-center gap-1.5">
                <Button variant="ghost" size="sm" disabled={busy} onClick={onDeny}>
                  {pending === 'deny' ? <Loading className="size-3.5 shrink-0" /> : null}
                  {tI18nComplete.raw('text05a2d7332eb9')}
                </Button>
                <Button size="sm" disabled={busy} onClick={onApprove}>
                  {pending === 'approve' ? (
                    <Loading className="size-3.5 shrink-0" />
                  ) : (
                    <Check className="size-3.5" />
                  )}
                  {tI18nComplete.raw('text6007acbe30b2')}
                </Button>
              </div>
              {connected && onOpenSession ? (
                <button
                  type="button"
                  onClick={onOpenSession}
                  className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 text-xs underline-offset-2 hover:underline"
                >
                  {tI18nComplete.raw('textf42e280577fb')}
                  <ArrowUpRight className="size-3" />
                </button>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function ApprovalBody({
  item,
  actions,
  onResolved,
}: {
  item: Extract<ReviewItem, { kind: 'approval' }>;
  actions: ReviewActions;
  /** The item got its verdict: the inbox moves on to the next row. */
  onResolved: () => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const list = item.detail.actions ?? [];
  const openSession =
    actions.openSession && item.sessionId
      ? () => actions.openSession?.(item.sessionId as string)
      : undefined;
  return (
    <>
      {/* Native multi-action approvals resolve as one item. */}
      {(() => {
        const wholeItem = !!actions.connected && list.filter((a) => !a.decided).length > 1;
        const busy = actions.connected && actions.pendingId === item.id;
        // Approve and deny assert the same leaves on a native item.
        const decides = actions.allows(item, 'approve');
        return (
          <>
            <div className="space-y-2">
              {list.map((a) => (
                <ApprovalActionRow
                  key={a.id}
                  action={a}
                  connected={actions.connected}
                  readOnly={wholeItem || !decides}
                  pending={busy && !wholeItem ? (actions.pendingDecision ?? 'approve') : null}
                  onOpenSession={openSession}
                  onApprove={() => {
                    if (actions.connected) {
                      actions.resolve(item.id, 'approved', `Approved · ${a.title}`);
                      onResolved();
                      return;
                    }
                    actions.decideAction(item.id, a.id, 'approved');
                    successToast(tI18nComplete('text6ef671b81187', { value0: a.title }));
                  }}
                  onDeny={() => {
                    if (actions.connected) {
                      actions.resolve(item.id, 'rejected', `Denied · ${a.title}`);
                      onResolved();
                      return;
                    }
                    actions.decideAction(item.id, a.id, 'denied');
                    infoToast(tI18nComplete('text6ef671b81187', { value0: a.title }));
                  }}
                />
              ))}
            </div>
            {wholeItem && decides && (
              <div className="bg-popover flex items-center justify-between gap-3 rounded-md border px-4 py-3">
                <p className="text-muted-foreground min-w-0 text-sm text-pretty">
                  {tI18nComplete.raw('text91273d498d36')} {list.length}{' '}
                  {tI18nComplete.raw('text9a24d7803caa')}
                </p>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      actions.resolve(item.id, 'rejected', `Denied all ${list.length} actions`);
                      onResolved();
                    }}
                  >
                    {busy && actions.pendingDecision === 'deny' ? (
                      <Loading className="size-3.5 shrink-0" />
                    ) : null}
                    {tI18nComplete.raw('text5a41803b2dd1')}
                  </Button>
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      actions.resolve(item.id, 'approved', `Approved all ${list.length} actions`);
                      onResolved();
                    }}
                  >
                    {busy && actions.pendingDecision === 'approve' ? (
                      <Loading className="size-3.5 shrink-0" />
                    ) : (
                      <Check className="size-3.5" />
                    )}
                    {tI18nComplete.raw('textae067b687107')}
                  </Button>
                </div>
              </div>
            )}
          </>
        );
      })()}
    </>
  );
}

/**
 * An agent-supplied link, only when it is http(s). A `javascript:` or `data:`
 * URL in a review item's detail must never become a clickable href.
 */
export function httpUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

// ── output ────────────────────────────────────────────────────────────────
/** File kinds an output draws inline. Everything else is a row that opens it. */
const INLINE_MEDIA = new Set(['image', 'video', 'audio']);

/** One file of an output: its label and name, and when it can be read, a
 *  button that opens it in the file preview. */
function OutputFileRow({
  file,
  readable,
}: {
  file: { path: string; note?: string };
  readable: boolean;
}) {
  const name = file.path.split('/').pop() || file.path;
  const body = (
    <>
      {getFileIcon(name, { className: 'text-muted-foreground size-4 shrink-0' })}
      <span className="text-foreground truncate text-sm">{file.note ?? name}</span>
      {file.note ? (
        <span className="text-muted-foreground truncate font-mono text-xs">{name}</span>
      ) : null}
    </>
  );
  return (
    <li title={file.path}>
      {readable ? (
        <button
          type="button"
          onClick={() => useFilePreviewStore.getState().openPreview(file.path)}
          className="hover:bg-hover duration-fast focus-visible:ring-ring flex w-full min-w-0 items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors focus-visible:ring-2 focus-visible:outline-none"
        >
          {body}
        </button>
      ) : (
        <div className="flex min-w-0 items-center gap-2.5 px-2 py-1.5">{body}</div>
      )}
    </li>
  );
}

/**
 * The agent's note, then what it made: the first image, video or sound drawn
 * inline, its text, and every other file as a row. Nothing it made, no section.
 *
 * A `/drives/…` path reads through the item's session: its mounts name the
 * drive behind each path (`SessionDriveFilesScope`), exactly as in the
 * session. A workspace path needs a running box, which the inbox does not
 * have, so it is listed and not opened.
 */
export function OutputBody({ item }: { item: Extract<ReviewItem, { kind: 'output' }> }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const projectId = useProjectContext()?.projectId;
  const sessionId = item.sessionId;
  const d = item.detail;
  const files = d.files ?? [];
  const readable = (path: string) =>
    !!projectId && !!sessionId && sessionDriveMountPath(path) !== null;
  const media = files.find(
    (f) => readable(f.path) && INLINE_MEDIA.has(getShowFileCategory(f.path)),
  );
  const rest = files.filter((f) => f !== media);
  const video = !!media && getShowFileCategory(media.path) === 'video';
  return (
    <>
      {projectId && sessionId ? (
        <SessionDriveFilesScope projectId={projectId} sessionId={sessionId} />
      ) : null}
      {d.note ? (
        <p className="text-foreground text-sm whitespace-pre-wrap text-pretty">{d.note}</p>
      ) : null}
      {media ? (
        // A video takes a 16:9 box: the inline card's fixed height bars a
        // landscape cut top and bottom, worst on a phone.
        <div className={cn('overflow-hidden rounded-md border', video && 'aspect-video')}>
          <ShowContentRenderer type="file" path={media.path} fill={video} />
        </div>
      ) : null}
      {d.preview ? (
        <section>
          <SectionLabel>{tI18nComplete.raw('text526e0087cc3f')}</SectionLabel>
          <p className="text-foreground text-sm whitespace-pre-wrap text-pretty">{d.preview}</p>
        </section>
      ) : null}
      {rest.length > 0 ? (
        <section>
          <SectionLabel>{tI18nComplete.raw('textabc7e9892806')}</SectionLabel>
          <ul className="-mx-2 space-y-0.5">
            {rest.map((f) => (
              <OutputFileRow key={f.path} file={f} readable={readable(f.path)} />
            ))}
          </ul>
        </section>
      ) : null}
      {httpUrl(d.previewUrl) ? (
        <Button variant="outline" size="sm" className="gap-1.5" asChild>
          <a href={httpUrl(d.previewUrl)} target="_blank" rel="noopener noreferrer">
            {tI18nComplete.raw('textf7afe3dde18c')}
            <ArrowUpRight className="size-3.5 shrink-0" />
          </a>
        </Button>
      ) : null}
    </>
  );
}

// ── decision ──────────────────────────────────────────────────────────────
function DecisionBody({
  item,
  actions,
  onClose,
}: {
  item: Extract<ReviewItem, { kind: 'decision' }>;
  actions: ReviewActions;
  onClose: () => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const d = item.detail;
  // Answered already, or this viewer may not answer: the options only read.
  const locked = item.status !== 'needs_you' || !actions.allows(item, 'answer');
  return (
    <>
      <Panel>
        <div className="text-foreground text-sm font-medium">{d.question}</div>
        {d.context && (
          <div className="text-muted-foreground mt-1.5 text-sm text-pretty">{d.context}</div>
        )}
      </Panel>
      <div className="space-y-2">
        {[...(d.options ?? [])]
          .sort((a, b) => (b.recommended ? 1 : 0) - (a.recommended ? 1 : 0))
          .map((opt) => (
            <button
              key={opt.id}
              type="button"
              disabled={locked}
              onClick={() => {
                actions.resolve(item.id, 'done', `Answered · ${opt.label} — agent resumed`);
                onClose();
              }}
              className={cn(
                'focus-visible:ring-kortix-blue w-full rounded-md border px-4 py-3 text-left transition-colors focus-visible:ring-2 focus-visible:outline-none',
                opt.recommended ? 'border-primary/40 bg-primary/[0.03]' : 'bg-popover',
                !locked && 'hover:border-primary/40 hover:bg-primary/[0.05] active:scale-[0.99]',
                locked && 'opacity-60',
              )}
            >
              <div className="flex items-center gap-2">
                <span className="text-foreground text-sm font-medium">{opt.label}</span>
                {opt.recommended && (
                  <Badge variant="kortix">
                    {tI18nComplete.raw('textd70604e84304')}
                  </Badge>
                )}
              </div>
              {opt.description && (
                <div className="text-muted-foreground mt-0.5 text-sm text-pretty">
                  {opt.description}
                </div>
              )}
            </button>
          ))}
      </div>
    </>
  );
}

// ── batch ─────────────────────────────────────────────────────────────────
function BatchBody({ item }: { item: Extract<ReviewItem, { kind: 'batch' }> }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const d = item.detail;
  const children = d.children ?? [];
  const needsReview = children.filter((c) => c.status === 'needs_review').length;
  return (
    <>
      <Panel>
        <div className="text-foreground text-sm text-pretty">{d.note}</div>
      </Panel>
      <div>
        <SectionLabel>
          {children.length} {tI18nComplete.raw('texte97caf2c8a6f')} {needsReview}{' '}
          {tI18nComplete.raw('text967458798444')}
        </SectionLabel>
        <ul className="bg-popover divide-border max-h-72 divide-y overflow-y-auto rounded-md border">
          {children.map((c) => (
            <li key={c.id} className="flex items-center gap-2.5 px-4 py-2">
              {c.status === 'done' ? (
                <CheckCircleSolid weight="fill" className="text-kortix-green size-4 shrink-0" />
              ) : (
                <Eye className="text-kortix-yellow size-4 shrink-0" />
              )}
              <span className="text-foreground min-w-0 flex-1 truncate text-sm">{c.title}</span>
              {c.status === 'needs_review' && (
                <Badge variant="warning">
                  {tI18nComplete.raw('texta0de5719f595')}
                </Badge>
              )}
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}

// ── actions ─────────────────────────────────────────────────────────────────
/** Optional free-text feedback returned to the agent when asking for changes. */
function FeedbackComposer({
  onCancel,
  onSend,
}: {
  onCancel: () => void;
  onSend: (text: string) => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const [text, setText] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return (
    <div className="bg-popover space-y-2 rounded-md border px-4 py-3">
      <textarea
        ref={ref}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault();
            onSend(text.trim());
          }
        }}
        rows={3}
        aria-label={tI18nComplete.raw('text2534e74d5120')}
        placeholder={tI18nComplete.raw('text2534e74d5120')}
        className="placeholder:text-muted-foreground w-full resize-none bg-transparent text-sm outline-none"
      />
      <div className="flex items-center justify-end gap-2">
        <span className="text-muted-foreground mr-auto text-xs">
          <Kbd>⌘</Kbd>
          <Kbd>↵</Kbd> {tI18nComplete.raw('text1044b2d7aa48')}
        </span>
        <Button variant="outline-ghost" size="sm" onClick={onCancel}>
          {tI18nComplete.raw('text19766ed6ccb2')}
        </Button>
        <Button size="sm" onClick={() => onSend(text.trim())}>
          {tI18nComplete.raw('text77a860cbc585')}
        </Button>
      </div>
    </div>
  );
}

/** The header's right-hand group: what you can do to this item right now. */
function ActionBar({
  item,
  actions,
  onBack,
  conflicts,
  nothingToMerge,
  composing,
  setComposing,
  replyAvailable = false,
  dismiss,
  revert,
  onMerge,
}: {
  item: ReviewItem;
  actions: ReviewActions;
  onBack: () => void;
  conflicts: string[];
  /** A change's Merge: the pane's own path, which asks first on medium or high risk. */
  onMerge?: () => void;
  /** The change is already in its base: a merge would be refused. */
  nothingToMerge: boolean;
  composing: boolean;
  setComposing: (v: boolean) => void;
  /** The docked composer asks for changes: no separate button for it. */
  replyAvailable?: boolean;
  /** The Dismiss question's open state, shared with the `d` key. */
  dismiss?: { open: boolean; setOpen: (open: boolean) => void };
  /** A merged change request's Revert, for a viewer who may merge. */
  revert?: React.ReactNode;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  // Decisions and native approvals decide inside their body, with their own session link.
  if (item.kind === 'decision' || item.kind === 'approval') {
    return item.status === 'needs_you' ? null : (
      <span className="text-muted-foreground text-xs">
        {reviewStatusLabel(item.status, tI18nComplete)} · {formatItemAgeLong(item.createdAt)}
      </span>
    );
  }
  // The session that produced this item is where its reasoning lives. A
  // change keeps it, with Dismiss, in its ⋯ menu.
  const openSession =
    item.kind !== 'change' && item.sessionId && actions.openSession ? (
      <Button
        variant="ghost"
        size="sm"
        onClick={() => actions.openSession?.(item.sessionId as string)}
      >
        {tI18nComplete.raw('textb205bb47f81a')}
      </Button>
    ) : null;
  const overflow =
    item.kind === 'change' ? (
      <ChangeOverflowMenu item={item} actions={actions} onBack={onBack} dismiss={dismiss} />
    ) : null;
  if (item.status !== 'needs_you') {
    // A change names its state in the body's property row.
    return (
      <div className="flex flex-wrap items-center justify-end gap-2">
        {item.kind === 'change' ? null : (
          <span className="text-muted-foreground text-xs">
            {reviewStatusLabel(item.status, tI18nComplete)} · {formatItemAgeLong(item.createdAt)}
          </span>
        )}
        {openSession}
        {overflow}
        {revert}
      </div>
    );
  }

  // change · output · batch. Each control shows only for a verdict the viewer
  // may give (KRTX-1720). One primary (Merge), one secondary (Ask for
  // changes); the rest of a change sits in its ⋯ menu. The conflict fix
  // stands in for Merge, so it follows the same verdict.
  const secondaryLabel = item.secondaryAction;
  const hasConflicts = item.kind === 'change' && conflicts.length > 0;
  const showPrimary = actions.allows(item, 'approve');

  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {openSession}
      {overflow}
      {secondaryLabel && !composing && !replyAvailable && actions.allows(item, 'changes') && (
        <Button variant="secondary" size="sm" onClick={() => setComposing(true)}>
          {secondaryLabel}
        </Button>
      )}
      {!showPrimary ? null : hasConflicts && item.kind === 'change' ? (
        <Button
          size="sm"
          disabled={actions.recoveringCrId === item.detail.crId}
          onClick={() => {
            if (actions.recoverChange) {
              actions.recoverChange(item, conflicts);
            } else {
              actions.resolve(item.id, 'waiting', tI18nComplete.raw('text92bb0a437a39'));
              onBack();
            }
          }}
        >
          {actions.recoveringCrId === item.detail.crId ? (
            <Loading className="size-3.5 shrink-0" />
          ) : (
            <SparklesSolid weight="fill" className="size-3.5 shrink-0" />
          )}
          {tI18nComplete.raw('text30afafe4c16e')}
        </Button>
      ) : (
        <Button
          size="sm"
          // Ready to merge reads as success. Only high risk keeps the brake.
          // The conflict check does not hold Merge: the server checks again and
          // a conflict comes back as "Solve with agent" (latency, not safety).
          variant={item.risk === 'high' ? 'danger' : 'success'}
          disabled={nothingToMerge}
          aria-keyshortcuts={item.kind === 'change' ? 'M' : undefined}
          onClick={() => {
            if (onMerge) {
              onMerge();
              return;
            }
            actions.resolve(item.id, 'approved', `${item.primaryAction} · done`);
            onBack();
          }}
        >
          {item.primaryAction}
          {item.kind === 'change' ? (
            <KeyCap className="bg-background/20 text-current">M</KeyCap>
          ) : null}
        </Button>
      )}
    </div>
  );
}

/**
 * A change's quiet actions: Open session, and Dismiss with what it does.
 * Dismiss closes the request: the work is kept, the inbox's toast offers
 * Undo, and the D key does the same. Nothing to offer, no menu.
 */
function ChangeOverflowMenu({
  item,
  actions,
  onBack,
  dismiss,
}: {
  item: Extract<ReviewItem, { kind: 'change' }>;
  actions: ReviewActions;
  onBack: () => void;
  dismiss?: { open: boolean; setOpen: (open: boolean) => void };
}) {
  const tOutcome = useTranslations('hardcodedUi.reviewOutcome');
  const sessionId = item.sessionId;
  const canOpen = Boolean(sessionId && actions.openSession);
  const canDismiss = item.status === 'needs_you' && actions.allows(item, 'dismiss');
  if (!canOpen && !canDismiss) return null;
  const asks = Boolean(canDismiss && actions.dismissChange && dismiss);
  const menu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={tOutcome('moreActions')}
          data-testid="change-overflow"
          className="text-muted-foreground hover:text-foreground"
        >
          <DotsThree weight="bold" className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-76">
        {canOpen ? (
          <DropdownMenuItem
            className="items-start gap-2.5 py-1.5"
            onSelect={() => actions.openSession?.(sessionId as string)}
          >
            <ArrowUpRight className="text-muted-foreground mt-0.5 size-4 shrink-0" />
            <span className="text-foreground text-sm font-[550]">{tOutcome('openSession')}</span>
          </DropdownMenuItem>
        ) : null}
        {canDismiss ? (
          <DropdownMenuItem
            data-testid="change-dismiss"
            className="items-start gap-2.5 py-1.5"
            onSelect={() => {
              if (asks && dismiss) {
                // After the menu has closed and handed focus back.
                requestAnimationFrame(() => dismiss.setOpen(true));
                return;
              }
              actions.resolve(item.id, 'dismissed');
              onBack();
            }}
          >
            <XCircle className="text-muted-foreground mt-0.5 size-4 shrink-0" />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="text-foreground text-sm font-[550]">{tOutcome('dismiss')}</span>
              <span className="text-muted-foreground mt-0.5 text-xs font-normal text-pretty">
                {tOutcome('dismissHint')}
              </span>
            </span>
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  if (!asks || !dismiss) return menu;
  return (
    <DismissReasonPopover
      open={dismiss.open}
      onOpenChange={dismiss.setOpen}
      returnFocus={() => document.querySelector<HTMLElement>('[data-testid="change-overflow"]')?.focus()}
      onDismiss={(input) => {
        dismiss.setOpen(false);
        actions.dismissChange?.(item, input);
        onBack();
      }}
    >
      <span className="inline-flex">{menu}</span>
    </DismissReasonPopover>
  );
}

/** A ref as a quiet secondary badge (fill, no ring), mono; a long one is cut, with the full value on hover. */
function RefBadge({ value, part }: { value: string; part: 'base' | 'head' }) {
  const badge = (
    <Badge
      variant="secondary"
      size="sm"
      data-ref={part}
      className="h-5 max-w-48 min-w-0 justify-start px-1.5 font-mono text-xs font-normal tracking-normal ring-0"
    >
      <span className="min-w-0 truncate">{value}</span>
    </Badge>
  );
  return value.length > 24 ? (
    <Hint label={value} side="bottom" align="start" sideOffset={6} alignOffset={0}>
      {badge}
    </Hint>
  ) : (
    badge
  );
}

/**
 * The refs as two quiet badges (`main` ← head), then the counts
 * (`3 files +38 −2`): the tail of the property row. The live diff query is
 * shared with the body (same key), so this costs no extra request.
 */
function ChangeMeta({ item }: { item: Extract<ReviewItem, { kind: 'change' }> }) {
  const tOutcome = useTranslations('hardcodedUi.reviewOutcome');
  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  const adv = item.detail.advanced;
  const diff = useChangeRequestDiff(item.detail.crId ?? null);
  const files = diff.data?.files_changed ?? item.detail.filesChanged ?? adv.files.length;
  const additions = diff.data?.additions ?? adv.additions;
  const deletions = diff.data?.deletions ?? adv.deletions;
  const hasRefs = Boolean(adv.baseRef || adv.headRef);
  const hasCounts = files > 0 || additions > 0 || deletions > 0;
  if (!hasRefs && !hasCounts) return null;
  return (
    <>
      {hasRefs ? (
        <span data-testid="change-refs" className={PROPERTY}>
          <RefBadge value={adv.baseRef || '—'} part="base" />
          <ArrowLeft
            role="img"
            aria-label={tOutcome('into')}
            className="text-muted-foreground size-3.5 shrink-0"
          />
          <RefBadge value={adv.headRef || '—'} part="head" />
        </span>
      ) : null}
      {hasCounts ? (
        <span data-testid="change-counts" className={cn(PROPERTY, 'tabular-nums')}>
          {files > 0 ? <span>{tRisk('files', { count: files })}</span> : null}
          <DiffStat additions={additions} deletions={deletions} />
        </span>
      ) : null}
    </>
  );
}

/**
 * The full time of an instant in the reader's locale and time zone:
 * "1 Dec 2026, 14:02 UTC+5:30". Null for a value that is not a date.
 */
export function formatFullTimestamp(iso: string, locale?: string, timeZone?: string): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  // Date and time apart, joined by a comma: one combined format puts "at"
  // between them in some engines.
  const day = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric', timeZone }).format(date);
  const time = new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'shortOffset',
    timeZone,
  })
    .format(date)
    .replace(/\bGMT(?=[+-]|$)/, 'UTC');
  return `${day}, ${time}`;
}

/** A status the pane names: open, merged, merge undone, dismissed. */
type ChangeStatusGlyph = 'open' | 'merged' | 'undone' | 'dismissed';

/**
 * The status as one 14 px glyph. Open: a thin blue ring. Merged: a green disc
 * with a check. Dismissed: a muted disc with an x. Merge undone: a muted disc
 * with a curved arrow back.
 */
function StatusGlyph({ status }: { status: ChangeStatusGlyph }) {
  if (status === 'open') {
    return (
      <svg viewBox="0 0 16 16" aria-hidden className="text-kortix-blue size-3.5 shrink-0">
        <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" />
      </svg>
    );
  }
  const tone = status === 'merged' ? 'text-kortix-green' : 'text-muted-foreground';
  const mark =
    status === 'merged'
      ? 'M5.25 8.25 7.1 10 10.75 6.25'
      : status === 'dismissed'
        ? 'M5.75 5.75l4.5 4.5M10.25 5.75l-4.5 4.5'
        : 'M6.5 5 4.75 6.75 6.5 8.5M4.75 6.75h4a2.25 2.25 0 0 1 0 4.5H7';
  return (
    <svg viewBox="0 0 16 16" aria-hidden className={cn('size-3.5 shrink-0', tone)}>
      <circle cx="8" cy="8" r="7" fill="currentColor" />
      <path
        d={mark}
        fill="none"
        stroke="var(--background)"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * A change's one property row under its title: status, risk and time (each
 * an icon and a word, muted, no border), the refs and the counts, then how a
 * merge landed when it says more than "Merged". The time shows the full
 * timestamp on hover.
 */
function ChangeProperties({
  item,
  mergeLine,
  onSetRisk,
}: {
  item: Extract<ReviewItem, { kind: 'change' }>;
  mergeLine: string | null;
  onSetRisk?: (level: SettableRisk) => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tOutcome = useTranslations('hardcodedUi.reviewOutcome');
  const tChange = useTranslations('sessionUi.changeRequest');
  const undone = item.status === 'approved' && !!item.detail.revertedAt;
  const glyph: ChangeStatusGlyph | null =
    item.status === 'needs_you'
      ? 'open'
      : undone
        ? 'undone'
        : item.status === 'approved'
          ? 'merged'
          : item.status === 'dismissed'
            ? 'dismissed'
            : null;
  const label =
    glyph === 'open'
      ? tOutcome('status.open')
      : glyph === 'undone'
        ? tChange('reverted')
        : glyph === 'merged'
          ? tOutcome('status.merged')
          : glyph === 'dismissed'
            ? tOutcome('status.dismissed')
            : reviewStatusLabel(item.status, tI18nComplete);
  const fallback = ROW_STATUS_GLYPH[item.status];
  const waiting = item.status === 'needs_you';
  const fullTime = formatFullTimestamp(item.createdAt);
  // The status already says "Reverted": the note would repeat it.
  const note = undone ? null : mergeLine;
  return (
    <div data-pane-part="properties" className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <span data-testid="change-status" data-status={glyph ?? item.status} className={PROPERTY}>
        {glyph ? (
          <StatusGlyph status={glyph} />
        ) : (
          <fallback.icon className={cn('size-3.5 shrink-0', fallback.className)} />
        )}
        {label}
      </span>
      <RiskMenu item={item} onSetRisk={onSetRisk} />
      {fullTime ? (
        <Hint label={fullTime} side="bottom" align="start" sideOffset={6} alignOffset={0}>
          <time
            data-testid="change-time"
            dateTime={item.createdAt}
            tabIndex={0}
            className={cn(PROPERTY, 'focus-visible:ring-ring rounded-sm focus-visible:ring-2 focus-visible:outline-none')}
          >
            <Clock aria-hidden className="size-3.5 shrink-0" />
            {formatItemAgeLong(item.createdAt)}
          </time>
        </Hint>
      ) : (
        <span data-testid="change-time" className={PROPERTY}>
          <Clock aria-hidden className="size-3.5 shrink-0" />
          {formatItemAgeLong(item.createdAt)}
        </span>
      )}
      <ChangeMeta item={item} />
      {note ? (
        <span data-testid="merge-note" className="text-muted-foreground text-xs">
          {note}
        </span>
      ) : null}
    </div>
  );
}

/** The plain-language body for the item's kind: the page's and the modal's. */
function KindBody({
  item,
  actions,
  onClose,
  conflicts,
  talk,
}: {
  item: ReviewItem;
  actions: ReviewActions;
  onClose: () => void;
  conflicts: string[];
  talk?: ChangeTalk;
}) {
  switch (item.kind) {
    case 'change':
      return <ChangeBody item={item} actions={actions} onClose={onClose} conflicts={conflicts} talk={talk} />;
    case 'approval':
      return <ApprovalBody item={item} actions={actions} onResolved={onClose} />;
    case 'output':
      return <OutputBody item={item} />;
    case 'decision':
      return <DecisionBody item={item} actions={actions} onClose={onClose} />;
    case 'batch':
      return <BatchBody item={item} />;
  }
}

/** "Ask for changes" with an optional note, sent back to the agent. */
function ChangesComposer({
  item,
  actions,
  onCancel,
  onSent,
}: {
  item: ReviewItem;
  actions: ReviewActions;
  onCancel: () => void;
  onSent: () => void;
}) {
  return (
    <FeedbackComposer
      onCancel={onCancel}
      onSend={(text) => {
        actions.resolve(
          item.id,
          'changes_requested',
          text ? `Sent to the agent: “${text}”` : `${item.secondaryAction} — sent to the agent`,
          text || undefined,
        );
        onSent();
      }}
    />
  );
}

/**
 * Leaves the open item. On a narrow inbox it is Back to the list; with both
 * panes it is Close, which brings the empty pane (and the asks deck) back.
 * `part` renders one of the two where a toolbar places them apart.
 */
export function ClosePaneButton({
  onClick,
  part = 'both',
}: {
  onClick: () => void;
  part?: 'back' | 'close' | 'both';
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  return (
    <>
      {part !== 'close' ? (
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onClick}
          aria-label={tI18nComplete.raw('text76900f1bfd16')}
          className="text-muted-foreground -ml-1.5 @3xl/inbox:hidden"
        >
          <ArrowLeft className="size-4" />
        </Button>
      ) : null}
      {part !== 'back' ? (
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onClick}
          aria-label={tI18nComplete.raw('text7d9eb7acb13e')}
          className="text-muted-foreground -mr-1.5 hidden @3xl/inbox:inline-flex"
        >
          <X className="size-4" />
        </Button>
      ) : null}
    </>
  );
}

/**
 * One review item in the inbox's detail pane. A sticky toolbar names the kind
 * and state and holds the verdicts; below it the title, the facts, the body
 * and (for a change) the file diffs. Every kind but a connector call renders
 * here; a connector call renders `ApprovalDecisionPane`.
 *
 * `onBack` returns to the list on a narrow inbox (the Back button shows only
 * below the two-pane width). `onResolved` runs after a verdict: the inbox
 * moves on to the next row.
 */
export function ReviewDetail({
  item,
  actions,
  onBack,
  onResolved,
  paneRef,
}: {
  item: ReviewItem;
  actions: ReviewActions;
  onBack: () => void;
  onResolved: () => void;
  /** The inbox's keys (`a`, `e`, `d`, `1`–`3`) act on the open pane through this. */
  paneRef?: React.Ref<PaneHandle>;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tChange = useTranslations('sessionUi.changeRequest');
  const tV2 = useTranslations('hardcodedUi.reviewV2');
  const crId = item.kind === 'change' ? (item.detail.crId ?? null) : null;
  // A settled change has nothing left to preview: its merge state is final.
  const mergePreview = useChangeRequestMergePreview(crId, Boolean(crId) && item.status === 'needs_you');
  // The request itself: the review item does not carry auto-merge or revert.
  const record = useChangeRequest(crId).data?.change_request ?? null;
  const [composing, setComposing] = useState(false);

  const previewHasConflicts = Boolean(
    mergePreview.data && !mergePreview.data.is_up_to_date && !mergePreview.data.can_merge,
  );
  const conflicts =
    item.kind === 'change'
      ? crId
        ? previewHasConflicts
          ? (mergePreview.data?.conflicts ?? [])
          : []
        : (item.detail.conflicts ?? [])
      : [];
  const tile = ROW_TILE[item.kind];
  const number = item.kind === 'change' ? item.detail.number : undefined;
  // Mounted for every merged request, so a refused revert's dialog stays
  // when the read after it turns `canRevert` false (another person reverted it).
  const revert =
    record?.status === 'merged' ? (
      <ChangeRequestRevertButton
        cr={record}
        canRevert={canRevertChangeRequest(record, actions.allows(item, 'approve'))}
        size="sm"
      />
    ) : null;
  const secondaryLabel = item.secondaryAction;
  // The item's facts, or the request's own (`revert`, `merge_mode`) once it is read.
  const merged =
    item.kind === 'change' && item.status === 'approved'
      ? mergeNote(record ? changeRequestMergeFacts(record) : item.detail, (key, values) => tChange(key as never, values as never))
      : null;

  const change = item.kind === 'change' ? item : null;

  // ── Review v2: reply, choices, risk, Dismiss with a reason ──
  // The server answered 409 CR_NO_SESSION: the change has no session to reply to.
  const [noSession, setNoSession] = useState(false);
  const [sent, setSent] = useState(false);
  const [composerRequest, setComposerRequest] = useState<{ mode: ChangeRequestReplyMode; seq: number } | null>(null);
  // The level picked in the risk menu, shown before the server answers.
  const [pendingRisk, setPendingRisk] = useState<SettableRisk | null>(null);
  const [dismissOpen, setDismissOpen] = useState(false);
  const replyAvailable = Boolean(change && actions.reply && canReplyOn(item) && !noSession);
  const canAskChanges = Boolean(change && actions.allows(item, 'changes'));
  const choices = changeChoices(item);
  const nothingToMerge = Boolean(crId) && mergePreview.data?.is_up_to_date === true;

  const sendReply = useCallback(
    async (mode: ChangeRequestReplyMode, text: string, anchors?: ChangeRequestReplyAnchor[]) => {
      if (!change || !actions.reply) throw new Error('No reply path');
      // Optimistic: the sent line shows on the click frame.
      setSent(true);
      try {
        await actions.reply(change, {
          mode,
          text,
          ...(anchors && anchors.length > 0 ? { anchors } : {}),
          client_message_id: `review-${globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36)}`,
        });
        setSent(true);
      } catch (error) {
        setSent(false);
        const { code } = readMergeError(error);
        if (code === 'CR_NO_SESSION') {
          setNoSession(true);
          infoToast(tV2('composer.noSession'));
        } else if (code === 'CR_NOT_OPEN') {
          infoToast(tV2('composer.notOpen'));
        } else {
          errorToast(tV2('composer.failed'));
        }
        throw error;
      }
    },
    [change, actions, tV2],
  );

  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  // Medium or high risk asks first; low risk merges at once and keeps Undo.
  const [confirmMerge, setConfirmMerge] = useState(false);
  const runMerge = () => {
    actions.resolve(item.id, 'approved', `${item.primaryAction} · done`);
    onResolved();
  };
  const merge = () => {
    if (!actions.allows(item, 'approve') || nothingToMerge || conflicts.length > 0) return false;
    if (mergeNeedsConfirm(shownChange ?? item)) {
      setConfirmMerge(true);
      return true;
    }
    runMerge();
    return true;
  };

  const choose = (index: number) => {
    const choice = choices[index];
    if (!choice) return;
    if (isMergeChoice(choice.label)) {
      if (!merge()) infoToast(tV2('choices.cannotMerge'));
      return;
    }
    if (replyAvailable && canAskChanges) {
      void sendReply('changes', choice.label).catch(() => undefined);
      return;
    }
    if (!canAskChanges) return;
    // No session to reply to: the old Ask for changes carries the choice.
    actions.resolve(item.id, 'changes_requested', tV2('choices.sentFallback'), choice.label);
    onResolved();
  };

  const setRisk =
    change && actions.setRisk && change.status === 'needs_you' && actions.allows(change, 'approve')
      ? (level: SettableRisk) => {
          // Optimistic: the chip shows the new level now; a refusal puts the old one back.
          setPendingRisk(level);
          void Promise.resolve(actions.setRisk?.(change, level)).then(
            // The refetched item carries the level from here on.
            () => setPendingRisk(null),
            (error: unknown) => {
              setPendingRisk(null);
              const { code, data } = readMergeError(error);
              if (code === 'CR_RISK_OVERRIDE_REFUSED') infoToast(tV2(riskRefusalKey(data.reason)));
              else if (code === 'CR_HEAD_MOVED') infoToast(tV2('riskRefused.headMoved'));
              else errorToast(tV2('riskRefused.generic'));
            },
          );
        }
      : undefined;
  const shownChange: typeof change =
    change && pendingRisk
      ? {
          ...change,
          risk: pendingRisk,
          detail: { ...change.detail, riskOverride: { ...change.detail.riskOverride, level: pendingRisk } },
        }
      : change;

  const confirmChange = shownChange ?? change;
  const confirmReason = confirmChange
    ? riskReasonLines(confirmChange.detail, (key, values) => tRisk(key as never, values as never))[0]
    : undefined;
  const confirmLevel = confirmChange?.risk === 'high' ? 'high' : 'medium';

  // The inbox's keys, called from its keydown handler.
  const requestSeq = useRef(0);
  useImperativeHandle(paneRef, () => ({
    compose: (mode) => {
      if (!replyAvailable) return;
      requestSeq.current += 1;
      setComposerRequest({ mode, seq: requestSeq.current });
    },
    dismiss: () => setDismissOpen(true),
    choose,
    merge,
  }));

  const talk: ChangeTalk | undefined = change
    ? {
        choices,
        onChoose: choose,
        canComment: replyAvailable && canAskChanges,
        sendComments: (anchors) =>
          sendReply('changes', tV2('comments.requestText', { count: anchors.length }), anchors),
      }
    : undefined;

  return (
    <article className="flex min-h-full w-full flex-col">
      {/* The pane's toolbar: what this is on the left, what you can do on the
          right, and Close apart from the actions. It stays put while the body
          scrolls. */}
      <header className="border-border bg-background sticky top-0 z-10 flex h-11 shrink-0 items-center gap-2 border-b px-4">
        <ClosePaneButton onClick={onBack} part="back" />
        {change ? (
          // A change reads as a breadcrumb: its number, then its title.
          <div data-testid="pane-crumb" className="flex min-w-0 flex-1 items-center gap-1.5 text-sm">
            {number != null ? (
              <span className="text-muted-foreground shrink-0 tabular-nums">#{number}</span>
            ) : null}
            <span className="text-foreground min-w-0 truncate" title={change.title}>
              {change.title}
            </span>
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <span
              className={cn(
                'flex size-6 shrink-0 items-center justify-center rounded-sm',
                item.status === 'needs_you' ? tile.tint : ROW_TILE_NEUTRAL,
              )}
            >
              <tile.icon className="size-3.5" />
            </span>
            <span className="text-muted-foreground truncate text-sm">
              {reviewKindLabel(item.kind, tI18nComplete)}
            </span>
            <Badge variant={STATUS_META[item.status].badge}>
              {reviewStatusLabel(item.status, tI18nComplete)}
            </Badge>
          </div>
        )}
        <div className="flex shrink-0 items-center gap-2">
          <ActionBar
            item={item}
            actions={actions}
            onBack={onResolved}
            conflicts={conflicts}
            nothingToMerge={nothingToMerge}
            composing={composing}
            setComposing={setComposing}
            replyAvailable={replyAvailable && canAskChanges}
            dismiss={{ open: dismissOpen, setOpen: setDismissOpen }}
            revert={revert}
            onMerge={change ? () => void merge() : undefined}
          />
          {/* Close is not an action: a rule sets it apart from the group. */}
          <span aria-hidden className="bg-border hidden h-4 w-px @3xl/inbox:block" />
          <ClosePaneButton onClick={onBack} part="close" />
        </div>
      </header>

      <div className="mx-auto w-full max-w-4xl px-6 pt-6 pb-10">
        <div className="space-y-2">
          {/* A change leads with its result in one sentence (C3): the agent's
              summary, else the title. */}
          <h1 className="text-foreground text-xl font-semibold tracking-tight text-pretty wrap-anywhere">
            {change ? (change.detail.outcomeSummary ?? change.title) : item.title}
          </h1>
          {change ? (
            <>
              {change.detail.outcomeSummary && change.detail.outcomeSummary !== change.title ? (
                <p className="text-muted-foreground text-sm text-pretty">{change.title}</p>
              ) : null}
              <ChangeProperties item={shownChange ?? change} mergeLine={merged} onSetRisk={setRisk} />
            </>
          ) : (
            <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm">
              <span>{item.agent}</span>
              <span>{formatItemAgeLong(item.createdAt)}</span>
            </div>
          )}
        </div>

        <div className="mt-8 space-y-8">
          {composing && secondaryLabel && item.kind !== 'approval' && (
            <ChangesComposer
              item={item}
              actions={actions}
              onCancel={() => setComposing(false)}
              onSent={onResolved}
            />
          )}

          {item.kind === 'change' ? (
            <div className="space-y-6">
              {record ? <ChangeRequestOutcomeNote cr={record} /> : null}
              <KindBody item={item} actions={actions} onClose={onResolved} conflicts={conflicts} talk={talk} />
            </div>
          ) : (
            <section className="space-y-3">
              <h2 className="text-foreground text-sm font-medium">
                {tI18nComplete.raw('text526e0087cc3f')}
              </h2>
              <div className="space-y-4">
                <KindBody item={item} actions={actions} onClose={onResolved} conflicts={conflicts} />
              </div>
            </section>
          )}
        </div>
      </div>

      {replyAvailable && change ? (
        // Docked: it stays at the bottom of the pane while the change scrolls under it.
        <div className="bg-background sticky bottom-0 z-10 mt-auto">
          <div className="mx-auto w-full max-w-4xl px-6 pt-2 pb-4">
            <ReviewComposer
              canAskChanges={canAskChanges}
              onSend={(mode, text) => sendReply(mode, text)}
              onOpenSession={
                change.sessionId && actions.openSession
                  ? () => actions.openSession?.(change.sessionId as string)
                  : undefined
              }
              request={composerRequest}
              sent={sent}
              onTyping={() => setSent(false)}
            />
          </div>
        </div>
      ) : null}

      {confirmChange ? (
        <ConfirmDialog
          open={confirmMerge}
          onOpenChange={setConfirmMerge}
          title={
            confirmChange.detail.number != null
              ? tV2('mergeConfirm.title', { number: confirmChange.detail.number })
              : tV2('mergeConfirm.titleNoNumber')
          }
          description={
            confirmReason
              ? tV2(`mergeConfirm.${confirmLevel}`, { reason: confirmReason })
              : tV2(`mergeConfirm.${confirmLevel}NoReason`)
          }
          confirmLabel={tV2('mergeConfirm.merge')}
          cancelLabel={tV2('mergeConfirm.cancel')}
          onConfirm={() => {
            setConfirmMerge(false);
            runMerge();
          }}
        />
      ) : null}
    </article>
  );
}
