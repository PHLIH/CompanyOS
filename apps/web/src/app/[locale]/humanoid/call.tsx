'use client';

import { useCallBox } from '@kortix/ui/session/voice/use-call-box';
import { useVoiceCall, type VoiceRelayMessage, type VoiceSpectrum } from '@kortix/ui/session/voice/use-voice-call';
import type { CallState } from '@kortix/ui/session/voice/voice-call-state';
import { type RefObject, useEffect, useState } from 'react';

import type { CallLine } from './emotion';
import type { ExpressionName } from './expressions';
import type { Mood, MoodEvent } from './mood';

/** What the call tells the figure, every frame and without rendering React: the voices and her feelings. */
export interface CallSignals {
  /** The agent's voice level (RMS), 0 when silent. */
  levelRef: RefObject<number>;
  /** The caller's microphone level (RMS), 0 when silent or muted. */
  micLevelRef: RefObject<number>;
  /** Reads her voice's spectrum now, for lip sync; null without a call's speaker. */
  spectrumRef: RefObject<(() => VoiceSpectrum | null) | null>;
  /** When the speech received so far finishes playing (`performance.now() / 1000`): when her turn will end. */
  speechEndRef: RefObject<number>;
  /** The agent's voice is audible now. */
  speakingRef: RefObject<boolean>;
  /** Shows an expression over her mood for a few seconds; set by the scene once the figure exists. */
  reactRef: RefObject<((expression: ExpressionName, seconds: number) => void) | null>;
  /** Her feelings on the call: the call feeds it, the scene reads it every frame. */
  mood: Mood;
}

/**
 * Where a call is, as the page shows it: `booting` creates the session and waits for its box, `dialing` reaches the
 * box's voice relay, `live` and `thinking` are the call itself.
 */
export type CallPhase = 'booting' | 'dialing' | 'live' | 'thinking' | 'ended' | 'failed';

export interface CallReport {
  phase: CallPhase;
  line: (CallLine & { who?: string }) | null;
  micBlocked: boolean;
  /** The caller's microphone is muted. */
  muted: boolean;
}

/** What the page can do to a live call. */
export interface CallControls {
  toggleMute: () => void;
}

/** Her agent's work that never reports back stops showing as work after this. */
const WORK_MS = 180_000;

/**
 * A call with the session `sessionId`, run without any card: the session's box is started, the voice relay is
 * dialled by the shared call hook, and what happens is reported to the page and the figure.
 */
export function HumanoidCall({
  projectId,
  sessionId,
  signals,
  onReport,
  controlsRef,
}: {
  projectId: string;
  sessionId: string;
  signals: CallSignals;
  onReport: (report: Partial<CallReport>) => void;
  /** Set while the call is live: mute and the like, for the page's controls. */
  controlsRef: RefObject<CallControls | null>;
}) {
  const box = useCallBox(projectId, sessionId);
  useEffect(() => {
    if (box.failed) onReport({ phase: 'failed' });
  }, [box.failed, onReport]);
  if (!box.sandboxId) return null;
  return <LiveCall sessionId={sessionId} sandboxId={box.sandboxId} signals={signals} onReport={onReport} controlsRef={controlsRef} />;
}

/** The mood event a relay message carries, or null (packages/voice/src/server.ts lists the messages). */
export function moodEventOf(message: VoiceRelayMessage): MoodEvent | null {
  switch (message.type) {
    case 'ready':
      return { type: 'ready' };
    case 'clear':
      return { type: 'interrupted' };
    case 'result':
      return { type: 'result', text: message.text };
    case 'text':
      return { type: 'line', role: message.role, text: message.text };
    case 'event':
      if (message.kind === 'tone') return { type: 'tone', tone: message.tone };
      if (message.kind === 'unsure') return { type: 'unsure' };
      return null;
    default:
      return null;
  }
}

function LiveCall({
  sessionId,
  sandboxId,
  signals,
  onReport,
  controlsRef,
}: {
  sessionId: string;
  sandboxId: string;
  signals: CallSignals;
  onReport: (report: Partial<CallReport>) => void;
  controlsRef: RefObject<CallControls | null>;
}) {
  const { levelRef, micLevelRef, spectrumRef, speechEndRef, speakingRef, mood } = signals;
  // Her agent at work: from its tool starting until its result comes back.
  const [workingSince, setWorkingSince] = useState<number | null>(null);
  const { state, muted, toggleMute } = useVoiceCall(sessionId, sandboxId, {
    levelRef,
    micLevelRef,
    spectrumRef,
    speechEndRef,
    onMessage: (message: VoiceRelayMessage) => {
      const event = moodEventOf(message);
      if (event) mood.on(event, performance.now() / 1000);
      if (message.type === 'tool') setWorkingSince(Date.now());
      if (message.type === 'result') setWorkingSince(null);
    },
  });

  useEffect(() => {
    mood.reset();
    return () => {
      mood.reset();
      speakingRef.current = false;
    };
  }, [mood, speakingRef]);

  useEffect(() => {
    speakingRef.current = state.speaking;
  }, [speakingRef, state.speaking]);

  useEffect(() => {
    controlsRef.current = { toggleMute };
    return () => void (controlsRef.current = null);
  }, [controlsRef, toggleMute]);

  useEffect(() => {
    if (workingSince === null) return;
    const timer = setTimeout(() => setWorkingSince(null), WORK_MS - (Date.now() - workingSince));
    return () => clearTimeout(timer);
  }, [workingSince]);

  useEffect(() => {
    const phase = phaseOf(state);
    onReport({ phase: phase === 'live' && workingSince !== null ? 'thinking' : phase, line: state.line, micBlocked: state.micBlocked, muted });
  }, [state, workingSince, muted, onReport]);
  return null;
}

function phaseOf(state: CallState): CallPhase {
  if (state.phase === 'ended') return state.end === 'closed' ? 'ended' : 'failed';
  if (state.phase === 'live') return 'live';
  return 'dialing';
}
