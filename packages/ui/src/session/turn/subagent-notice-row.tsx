'use client';

import { useProjectSession } from '@kortix/sdk/react';
import { workflowResultMarkdown } from '../tool/tools/workflow-result-text';
import { useState } from 'react';
import { useTranslations } from '../../i18n';
import { agentDisplayName } from '../../internal/components/agent-mark';
import { useSessionIds } from '../../providers/session-ids';
import { SubagentDialog } from '../agents/subagent-view';
import { AgentRowScope, AgentStatus, AgentTrigger } from '../agents/agent-surface';
import { BasicTool } from '../tool/shared/infrastructure';
import { peerMessagePreview } from '@kortix/sdk';
import { peerHandleLabel, type PeerMessagePromptInfo } from '@kortix/shared';
import { firstLine, type NoticeBatchItem, type SubagentNotice } from './subagent-notice';

/** A workflow's report arrives wrapped in `<workflow_result>`: the person reads what is inside. */
const RESULT_TAG = /<\/?workflow_?result>/gi;

export function readableReport(text: string): string {
  // A JSON result reads as its document (a JSON object of prose), never as the JSON source.
  return workflowResultMarkdown(text).replace(RESULT_TAG, '').trim();
}

/** A run's own name carries " (workflow)"; the line names the run, the glyph says what it is. */
export const WORKFLOW_SUFFIX = /\s*\(workflow\)\s*$/i;

export const NOTICE_GLYPH: Record<SubagentNotice['status'], 'done' | 'failed' | 'stopped'> = {
  completed: 'done',
  failed: 'failed',
  stopped: 'stopped',
};

/** A first line that only says it is done repeats the state word. */
const ONLY_DONE = /^(done|finished|completed?|all done|ok(ay)?)[.!]*$/i;
/** A sandbox path in a one-line summary reads as its file name: `/workspace/out/review.md` → `review.md`. */
const SANDBOX_PATH = /\/workspace\/(?:[\w.-]+\/)*([\w.-]+)/g;

/** Who the notice is from: the handle its parent gave it, else the kind of agent, else the task. */
function useNoticeName(notice: SubagentNotice): { name: string; face: string } {
  const t = useTranslations('multiAgent.notice');
  const ids = useSessionIds();
  const child = useProjectSession(ids.projectId, notice.sessionId, { enabled: !!ids.projectId && !!notice.sessionId });
  const handle = child.data?.agent_handle?.trim() || notice.handle;
  const name = (handle || (notice.agent ? agentDisplayName(notice.agent) : '') || notice.title || t('fallbackName')).replace(WORKFLOW_SUFFIX, '');
  return { name, face: handle || notice.agent || 'general' };
}

/**
 * A background sub-agent or workflow run this session started has ended, and
 * the API delivered its notice as a prompt. Nobody typed it, so it is never a
 * bubble: it is one agent row, the same row as the call that started it.
 *
 *   [face] pricing-scout  Three of five competitors raised prices…   ✓ Finished  >
 *
 * A click opens the agent's session beside the chat, in the side panel, where its
 * report is the last reply; without a panel, in the agent dialog.
 */
/** The notice's one line under its name: what the report says first, else the task. */
function useNoticeSubtitle(notice: SubagentNotice): string | undefined {
  const t = useTranslations('multiAgent.notice');
  const failed = notice.status === 'failed';
  const first = firstLine(readableReport(notice.result))?.replace(SANDBOX_PATH, '$1');
  return notice.ownedTasks
    ? t('ownsTasks', { tasks: notice.ownedTasks })
    : failed
      ? (notice.title ?? undefined)
      : first && !ONLY_DONE.test(first)
        ? first
        : (notice.title ?? undefined);
}

const NO_NOTICE: SubagentNotice = { sessionId: '', status: 'completed', result: '' } as SubagentNotice;

/**
 * A report as one quiet line ("agent-p · P done", "agent-p · Failed"), the closed row a finished
 * report reads as in the transcript (KRTX-5238). Names and the report's own words only.
 */
export function useReportLine(content: {
  subagentNotice?: SubagentNotice | null;
  peerMessage?: PeerMessagePromptInfo | null;
  noticeBatch?: NoticeBatchItem[] | null;
}): string | undefined {
  const t = useTranslations('multiAgent.notice');
  const notice = content.subagentNotice ?? NO_NOTICE;
  const { name } = useNoticeName(notice);
  const subtitle = useNoticeSubtitle(notice);
  if (content.noticeBatch?.length) {
    // The same naming as one notice (`useNoticeName`, without its read), each name once: "Writer ×2".
    const counts = new Map<string, number>();
    for (const item of content.noticeBatch) {
      const name =
        item.kind === 'peer_idle'
          ? peerHandleLabel(item.info.from).replace(/^@/, '')
          : (item.notice.handle || (item.notice.agent ? agentDisplayName(item.notice.agent) : '') || item.notice.title || t('fallbackName')).replace(WORKFLOW_SUFFIX, '');
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return [...counts].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name)).join(', ');
  }
  if (content.peerMessage) {
    const preview = peerMessagePreview(content.peerMessage);
    const handle = peerHandleLabel(content.peerMessage.from).replace(/^@/, '');
    return preview ? `${handle} · ${preview}` : handle;
  }
  if (!content.subagentNotice) return undefined;
  const words = notice.status === 'completed' ? subtitle : t(`state.${notice.status}`);
  return words ? `${name} · ${words}` : name;
}

export function SubagentNoticeRow({ notice }: { notice: SubagentNotice; defaultOpen?: boolean }) {
  const t = useTranslations('multiAgent.notice');
  const { name, face } = useNoticeName(notice);
  const [viewing, setViewing] = useState(false);
  const failed = notice.status === 'failed';
  const result = readableReport(notice.result);
  const subtitle = useNoticeSubtitle(notice);

  return (
    <div data-testid="subagent-notice" data-notice-status={notice.status} data-child-session={notice.sessionId} className="min-w-0">
      <AgentRowScope>
        <BasicTool
          trigger={<AgentTrigger handle={face} title={name} subtitle={subtitle} sessionId={notice.sessionId} />}
          triggerAction={<AgentStatus status={NOTICE_GLYPH[notice.status]} label={t(`state.${notice.status}`)} opens />}
          onClick={() => setViewing(true)}
        />
      </AgentRowScope>
      <SubagentDialog open={viewing} onOpenChange={setViewing} sessionId={notice.sessionId} title={name} handle={face} task={subtitle} failure={failed ? result || t('failedSentence') : undefined} />
    </div>
  );
}
