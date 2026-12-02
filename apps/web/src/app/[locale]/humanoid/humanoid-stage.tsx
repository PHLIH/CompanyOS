'use client';

import dynamic from 'next/dynamic';
import { type KeyboardEvent as ReactKeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { CallReport, CallSignals } from './call';
import { CallControl } from './call-control';
import { EXPRESSION_KEYBOARD, EXPRESSION_KEYS, type ExpressionName as Expression } from './expressions';
import { Mood } from './mood';
import { JOB_KEYS, JOBS, type Job } from './outfits';

// three touches `document` and is heavy: keep it off the server render and out of the shared bundle.
const HumanoidScene = dynamic(() => import('./humanoid-scene'), {
  ssr: false,
  loading: () => <div className="h-full w-full" aria-hidden />,
});

/** A dark studio sweep: lighter behind the figure, so the clay and its outline read against it. */
const BACKDROP = 'radial-gradient(ellipse 70% 80% at 50% 38%, #2a2a2c 0%, #151516 55%, #0b0b0c 100%)';
const CREDIT = {
  source: 'https://sketchfab.com/3d-models/ball-joint-doll-basemesh-df21b9e5b2f34283aafb8bacee141496',
  license: 'https://creativecommons.org/licenses/by/4.0/',
};

/**
 * The robot is the interface; the one control gives her a job, and she dresses for it. Until a call
 * drives her, the number keys pick an expression and holding Space makes her speak.
 */
export function HumanoidStage() {
  const [expression, setExpression] = useState<Expression>('neutral');
  const [job, setJob] = useState<Job>('none');
  const speakingRef = useRef(false);
  const levelRef = useRef(0);
  const micLevelRef = useRef(0);
  const spectrumRef = useRef<CallSignals['spectrumRef']['current']>(null);
  const speechEndRef = useRef(0);
  const callSpeakingRef = useRef(false);
  const reactRef = useRef<CallSignals['reactRef']['current']>(null);
  const signals = useMemo<CallSignals>(
    () => ({ levelRef, micLevelRef, spectrumRef, speechEndRef, speakingRef: callSpeakingRef, reactRef, mood: new Mood() }),
    [],
  );
  const [call, setCall] = useState<CallReport | null>(null);
  // The figure fades in once loaded (asleep, then she wakes) instead of popping onto the backdrop.
  const [ready, setReady] = useState(false);
  const onReady = useCallback(() => setReady(true), []);
  const onActive = useCallback((report: CallReport | null) => setCall(report), []);
  // A call sets the face under her feelings (mood.ts): asleep while her box boots, loading while the call
  // connects, at work while her agent works, listening otherwise.
  const mood: Expression = !call
    ? expression
    : call.phase === 'booting'
      ? 'sleepy'
      : call.phase === 'dialing'
        ? 'connecting'
        : call.phase === 'thinking'
          ? 'thinking'
          : 'listening';

  // Arrow keys move the job picker's choice and focus with it; Home and End jump to the ends.
  const onJobKey = useCallback((event: ReactKeyboardEvent<HTMLButtonElement>) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    const index = JOB_KEYS.indexOf(job);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? JOB_KEYS.length - 1 : step ? (index + step + JOB_KEYS.length) % JOB_KEYS.length : -1;
    if (next < 0) return;
    event.preventDefault();
    setJob(JOB_KEYS[next]);
    const buttons = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    buttons?.[next]?.focus();
  }, [job]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const down = event.type === 'keydown';
      if (event.code === 'Space' && !(event.target instanceof HTMLButtonElement)) {
        speakingRef.current = down;
        event.preventDefault();
        return;
      }
      // The number row, then q w e r t, picks the expressions in order.
      const picked = EXPRESSION_KEYS[EXPRESSION_KEYBOARD.indexOf(event.key.toLowerCase())];
      if (down && picked) setExpression(picked);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKey);
    };
  }, []);

  return (
    <div className="relative h-full w-full" style={{ background: BACKDROP }}>
      {/* Her entrance on a brand page, seen once per visit: the marketing duration token, and none with reduced motion. */}
      <div
        className={`h-full w-full transition-opacity duration-slower ease-out motion-reduce:transition-none ${ready ? 'opacity-100' : 'opacity-0'}`}
      >
        <HumanoidScene
          expression={mood}
          job={job}
          speakingRef={speakingRef}
          signals={signals}
          onCall={call !== null}
          onReady={onReady}
        />
      </div>
      {/* The body leaves the frame into the dark instead of ending at an edge. */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 bottom-0 h-1/5"
        style={{ background: 'linear-gradient(to top, #0b0b0c 15%, transparent)' }}
      />
      <div className="absolute inset-x-0 bottom-16 flex flex-col items-center gap-4 px-4 sm:bottom-9">
        <CallControl signals={signals} onActive={onActive} />
        <div
          role="radiogroup"
          aria-label="Job"
          className="flex max-w-full overflow-x-auto sm:gap-0.5 rounded-full border border-white/10 bg-black/30 p-1 backdrop-blur-md"
          style={{ scrollbarWidth: 'none' }}
        >
          {JOB_KEYS.map((key) => (
            <button
              key={key}
              type="button"
              role="radio"
              aria-checked={job === key}
              // One tab stop for the group; the arrow keys move the choice (the ARIA radio group pattern).
              tabIndex={job === key ? 0 : -1}
              onClick={() => setJob(key)}
              onKeyDown={onJobKey}
              // Picked by arrow keys as often as by pointer: the change is instant, never animated.
              className={`shrink-0 cursor-pointer rounded-full px-2 py-1.5 text-xs tracking-tight sm:px-3.5 outline-none focus-visible:ring-2 focus-visible:ring-kortix-base ${
                job === key ? 'bg-white text-black' : 'text-white/55 hover:text-white'
              }`}
            >
              {JOBS[key].label}
            </button>
          ))}
        </div>
      </div>
      {/* CC BY 4.0 asks for this credit wherever the work is shown. */}
      <p className="absolute inset-x-4 bottom-3 text-center text-xs leading-tight text-white/50 sm:right-auto sm:text-left">
        Based on{' '}
        <a className="underline-offset-2 hover:underline" href={CREDIT.source} target="_blank" rel="noreferrer">
          Ball Joint Doll Basemesh
        </a>{' '}
        by ChamberSu1996,{' '}
        <a className="whitespace-nowrap underline-offset-2 hover:underline" href={CREDIT.license} target="_blank" rel="noreferrer">
          CC BY 4.0
        </a>
        , modified
      </p>
    </div>
  );
}
