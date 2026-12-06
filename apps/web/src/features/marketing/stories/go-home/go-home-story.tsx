'use client';

import Footer from '@/components/home/footer';
import { cn } from '@kortix/ui';
import { useEffect, useRef, useState } from 'react';

import { MorningGlow, MorningPhone, OutcomePrompt, Spark, StageShades } from '../art/go-home-props';
import { GoHomeRoom } from '../art/go-home-room';
import { mountGoHomeScene } from '../art/go-home-scene';
import { StoryActions, StoryBar } from '../story-chrome';
import { goHome } from './content';

/**
 * "Tonight, go home": one evening at the office, lived twice, told by scroll.
 * The section is nine screens tall; its stage sticks to the viewport and
 * `mountGoHomeScene` draws every frame from the scroll position.
 *
 * The story is night, then morning: its words and buttons take the dark
 * tokens until dawn, then the light ones. The site footer below follows the
 * visitor's own theme.
 */
export function GoHomeStory() {
  const ref = useRef<HTMLElement>(null);
  const [sky, setSky] = useState<'night' | 'day'>('night');

  useEffect(() => {
    if (!ref.current) return;
    return mountGoHomeScene(ref.current, { outcome: goHome.outcome, onSky: setSky });
  }, []);

  return (
    <>
      <div className={cn(sky === 'night' && 'dark')} data-theme-preview={sky === 'day' ? 'pure-light' : undefined}>
        <section ref={ref} aria-label="Tonight, go home: a short story" className="relative h-[1000vh] supports-[height:100svh]:h-[1000svh]">
          <div data-part="stage" className="bg-background sticky top-0 h-svh overflow-hidden">
            <StoryBar slug="go-home" />
            <canvas data-part="city" aria-hidden className="absolute inset-0 block size-full" />
            <div data-part="room" aria-hidden className="invisible absolute inset-0 opacity-0">
              <GoHomeRoom cards={goHome.cards} />
            </div>
            <StageShades />
            <OutcomePrompt />
            <Spark />
            <MorningPhone copy={goHome.phone} />

            <ol className="m-0 list-none p-0">
              {goHome.captions.map((c) => (
                <li
                  key={c.line}
                  data-part="caption"
                  className="pointer-events-none absolute inset-x-4 bottom-20 mx-auto max-w-3xl text-center opacity-0 sm:bottom-24"
                >
                  <p className="text-foreground text-3xl font-medium tracking-tight text-balance transition-colors duration-slower md:text-5xl">
                    {c.line}
                  </p>
                  {'sub' in c ? (
                    <p className="text-muted-foreground mt-3 text-base text-balance transition-colors duration-slower md:text-lg">
                      {c.sub}
                    </p>
                  ) : null}
                </li>
              ))}
            </ol>

            <div data-part="final" inert className="invisible absolute inset-x-4 top-1/3 isolate mx-auto max-w-3xl -translate-y-1/2 text-center opacity-0">
              <MorningGlow />
              <h1 className="text-foreground text-5xl font-medium tracking-tight text-balance md:text-7xl">{goHome.final.title}</h1>
              <p className="text-muted-foreground mx-auto mt-4 max-w-md text-base text-balance md:text-lg">{goHome.final.lead}</p>
              <StoryActions slug="go-home" place="end" className="mt-7 flex-col justify-center sm:flex-row" />
              <p className="text-muted-foreground mt-5 text-xs text-balance md:text-sm">{goHome.final.trust}</p>
            </div>

            <span
              data-part="time"
              aria-hidden
              className="text-muted-foreground absolute bottom-5 left-4 text-sm whitespace-nowrap tabular-nums sm:left-6"
            />
            <span
              data-part="hint"
              className="text-muted-foreground absolute bottom-5 left-1/2 hidden -translate-x-1/2 text-sm whitespace-nowrap sm:block"
            >
              {goHome.hint} ↓
            </span>
            <div aria-hidden className="absolute top-1/2 right-2 grid -translate-y-1/2 gap-2.5 sm:right-4">
              {Array.from({ length: goHome.captions.length + 1 }, (_, i) => (
                <i
                  key={i}
                  data-part="dot"
                  className="bg-muted-foreground data-[on=true]:bg-foreground block size-1.5 rounded-full opacity-40 transition-[opacity,background-color] duration-normal data-[on=true]:opacity-100"
                />
              ))}
            </div>
          </div>
        </section>
      </div>
      <Footer />
    </>
  );
}
