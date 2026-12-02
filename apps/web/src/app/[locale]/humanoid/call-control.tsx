'use client';

import { createProjectSession, type KortixProject } from '@kortix/sdk';
import { useFeatureFlag, useProjects } from '@kortix/sdk/react';
import { MicrophoneIcon, MicrophoneSlashIcon, PhoneIcon, PhoneXIcon } from '@phosphor-icons/react';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';

import { useAuth } from '@/features/providers/auth-provider';

import { type CallControls, type CallReport, type CallSignals, HumanoidCall } from './call';

const IDLE: CallReport = { phase: 'ended', line: null, micBlocked: false, muted: false };

/**
 * A call made again within this long goes to the same session: her box is still warm (she answers sooner, and no
 * second box starts), and her agent remembers what was said.
 */
const RECALL_MS = 20 * 60_000;
const RECALL_KEY = 'kortix.humanoid.call.';

/** The session of the last call in `projectId`, if it ended recently enough to call back. */
function recall(projectId: string): string | null {
  try {
    const last = JSON.parse(localStorage.getItem(RECALL_KEY + projectId) ?? 'null') as { sessionId?: string; at?: number } | null;
    return last?.sessionId && Date.now() - (last.at ?? 0) < RECALL_MS ? last.sessionId : null;
  } catch {
    return null;
  }
}

/** Notes `sessionId` as the last call in `projectId` (now), or forgets it (null). */
function remember(projectId: string, sessionId: string | null) {
  try {
    if (sessionId) localStorage.setItem(RECALL_KEY + projectId, JSON.stringify({ sessionId, at: Date.now() }));
    else localStorage.removeItem(RECALL_KEY + projectId);
  } catch {
    // Storage blocked (private window): every call is a new one.
  }
}

/** The workspace a call goes to: the one used most recently. */
function newest(projects: KortixProject[] | undefined): KortixProject | undefined {
  const stamp = (p: KortixProject) => Date.parse((p as { updated_at?: string }).updated_at ?? (p as { created_at?: string }).created_at ?? '') || 0;
  return projects?.slice().sort((a, b) => stamp(b) - stamp(a))[0];
}

/**
 * The call button, the call itself and its caption. A call is a fresh session in the person's most recent workspace:
 * its agent answers, and the figure wears the call: asleep while the box boots, awake when it answers, its voice on
 * her mouth and its words on her face. `onActive` tells the page the call's phase, or null without a call.
 */
export function CallControl({ signals, onActive }: { signals: CallSignals; onActive: (report: CallReport | null) => void }) {
  const router = useRouter();
  const { user, isLoading: authLoading } = useAuth();
  const projects = useProjects(undefined, { enabled: !!user });
  const project = newest(projects.data);
  const voice = useFeatureFlag(project?.project_id ?? null, 'voice_call');
  const [call, setCall] = useState<{ projectId: string; sessionId: string } | null>(null);
  const callIdRef = useRef<string | null>(null);
  useEffect(() => {
    callIdRef.current = call?.sessionId ?? null;
  }, [call]);
  const [report, setReport] = useState<CallReport>(IDLE);
  const [caption, setCaption] = useState<CallReport['line']>(null);

  const captionTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // The call reports its latest line with every change of state; only a new line is a new caption.
  const lastLineRef = useRef<CallReport['line']>(null);
  const onReport = useCallback((next: Partial<CallReport>) => {
    setReport((prev) => ({ ...prev, ...next }));
    // The last line said stays up for a few seconds, then the stage is empty again.
    if (!next.line?.text || next.line === lastLineRef.current) return;
    lastLineRef.current = next.line;
    setCaption(next.line);
    clearTimeout(captionTimer.current);
    captionTimer.current = setTimeout(() => setCaption(null), 6000);
  }, []);
  useEffect(() => () => clearTimeout(captionTimer.current), []);

  useEffect(() => onActive(call ? report : null), [call, report, onActive]);

  // The call's session stays the one to call back while it lasts, and for RECALL_MS after; a failed one never.
  const failedRef = useRef(false);
  useEffect(() => {
    if (!call) return;
    failedRef.current = false;
    remember(call.projectId, call.sessionId);
    return () => remember(call.projectId, failedRef.current ? null : call.sessionId);
  }, [call]);

  // A finished or failed call clears itself; a failure shows on her face first, and is not called back.
  useEffect(() => {
    if (!call || (report.phase !== 'ended' && report.phase !== 'failed')) return;
    if (report.phase === 'failed') {
      signals.reactRef.current?.('dead', 3);
      failedRef.current = true;
    }
    const timer = setTimeout(() => setCall(null), report.phase === 'failed' ? 3000 : 1200);
    return () => clearTimeout(timer);
  }, [call, report.phase, signals]);

  const start = useCallback(() => {
    if (!user) return router.push(`/auth?redirect=${encodeURIComponent('/humanoid')}`);
    if (!project || !voice.enabled) return;
    const again = recall(project.project_id);
    const sessionId = again ?? crypto.randomUUID();
    setReport({ phase: 'booting', line: null, micBlocked: false, muted: false });
    setCaption(null);
    setCall({ projectId: project.project_id, sessionId });
    // The box is polled from now; a new session's row lands a moment later, as on the agent page's Call. A create
    // that fails late fails only its own call, not one started after it.
    if (!again)
      void createProjectSession(project.project_id, { session_id: sessionId }).catch(() => {
        if (callIdRef.current === sessionId) onReport({ phase: 'failed' });
      });
  }, [user, project, voice.enabled, router, onReport]);

  const end = useCallback(() => setCall(null), []);

  // A fresh box can take minutes to boot where no warm one waits (138 s on a PR preview): the wait shows its
  // length instead of a status that never changes.
  const waiting = call !== null && (report.phase === 'booting' || report.phase === 'dialing');
  const [waited, setWaited] = useState(0);
  useEffect(() => {
    if (!waiting) return;
    const started = Date.now();
    const timer = setInterval(() => setWaited(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => {
      clearInterval(timer);
      setWaited(0);
    };
  }, [waiting]);
  const clock = `${Math.floor(waited / 60)}:${String(waited % 60).padStart(2, '0')}`;
  const controlsRef = useRef<CallControls | null>(null);
  const toggleMute = useCallback(() => controlsRef.current?.toggleMute(), []);
  const live = call !== null && (report.phase === 'live' || report.phase === 'thinking');

  // M mutes and unmutes, as in most call apps; not while typing in a field.
  useEffect(() => {
    if (!live) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== 'm' || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
      toggleMute();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [live, toggleMute]);

  const notice = !user
    ? null
    : projects.isLoading || voice.isLoading
      ? null
      : !project
        ? 'Create a workspace to join a call.'
        : !voice.enabled
          ? `Voice calls are off in ${project.name}. Turn them on in its settings.`
          : report.micBlocked && call
            ? 'Your microphone is blocked: she can speak, but cannot hear you.'
            : waiting && waited >= 10
              ? 'Her computer is starting. A fresh one can take up to two minutes.'
              : null;
  const status = !call
    ? null
    : report.phase === 'booting'
      ? 'Waking up'
      : report.phase === 'dialing'
        ? 'Connecting'
        : report.phase === 'thinking'
        ? 'Working'
        : report.phase === 'failed'
          ? 'Call failed'
          : report.phase === 'ended'
            ? 'Call ended'
            : 'On call';

  return (
    <div className="flex flex-col items-center gap-3">
      {call && (
        <HumanoidCall
          key={call.sessionId}
          projectId={call.projectId}
          sessionId={call.sessionId}
          signals={signals}
          onReport={onReport}
          controlsRef={controlsRef}
        />
      )}
      <p
        aria-live="polite"
        data-humanoid-caption
        className={`min-h-11 max-w-md text-center text-sm leading-snug text-balance transition-opacity duration-slow ease-out motion-reduce:transition-none ${
          caption ? 'opacity-100' : 'opacity-0'
        } ${caption?.role === 'user' ? 'text-white/55' : 'text-white/85'}`}
      >
        {caption?.text}
      </p>
      {call ? (
        <div className="flex items-center gap-2 rounded-full border border-white/10 bg-black/30 py-1 pr-1 pl-3.5 backdrop-blur-md">
          <span
            className={`size-1.5 rounded-full bg-white ${report.phase === 'booting' || report.phase === 'dialing' ? 'animate-pulse motion-reduce:animate-none' : ''}`}
            aria-hidden
          />
          <span aria-live="polite" className="text-xs tracking-tight text-white/70">
            {report.muted && live ? 'Muted' : status}
            {waiting && waited >= 5 && <span className="tabular-nums text-white/55"> · {clock}</span>}
          </span>
          {live && (
            <button
              type="button"
              onClick={toggleMute}
              aria-pressed={report.muted}
              aria-label={report.muted ? 'Unmute (M)' : 'Mute (M)'}
              title={report.muted ? 'Unmute (M)' : 'Mute (M)'}
              className={`flex size-7 cursor-pointer items-center justify-center rounded-full transition-colors duration-fast ease-out outline-none focus-visible:ring-2 focus-visible:ring-kortix-base ${
                report.muted ? 'bg-white text-black' : 'text-white/70 hover:bg-white/10 hover:text-white'
              }`}
            >
              {report.muted ? <MicrophoneSlashIcon size={14} weight="fill" aria-hidden /> : <MicrophoneIcon size={14} weight="fill" aria-hidden />}
            </button>
          )}
          <button
            type="button"
            onClick={end}
            aria-label="End call"
            className="flex cursor-pointer items-center gap-1.5 rounded-full bg-white px-3 py-1.5 text-xs tracking-tight text-black transition-opacity hover:opacity-85 outline-none focus-visible:ring-2 focus-visible:ring-kortix-base"
          >
            <PhoneXIcon size={13} weight="fill" aria-hidden />
            End
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={start}
          disabled={authLoading || (!!user && (!project || !voice.enabled))}
          className="flex cursor-pointer items-center gap-2 rounded-full bg-white px-5 py-2.5 text-sm font-medium tracking-tight text-black transition-opacity hover:opacity-85 disabled:pointer-events-none disabled:opacity-50 outline-none focus-visible:ring-2 focus-visible:ring-kortix-base"
        >
          <PhoneIcon size={15} weight="fill" aria-hidden />
          {user || authLoading ? 'Join call' : 'Sign in to join'}
        </button>
      )}
      {notice && <p className="max-w-xs text-center text-xs leading-snug text-white/55">{notice}</p>}
    </div>
  );
}
