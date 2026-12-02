import { describe, expect, test } from 'bun:test';

import { ANGER_HALF_LIFE, MAD_AT, Mood, STERN_AT, WARM_AT, WARMTH_HALF_LIFE } from './mood';

const insult = { type: 'line', role: 'user', text: "You're useless." } as const;

/** Her face at each second from `from` to `to`, with no voices. */
function faces(mood: Mood, from: number, to: number) {
  const out: (string | null)[] = [];
  for (let t = from; t <= to; t++) out.push(mood.feel(t, false, false));
  return out;
}

describe('Mood', () => {
  test('with nothing said she has no feeling of her own', () => {
    expect(new Mood().feel(0, false, false)).toBe(null);
  });

  test('an insult makes her mad, then cool, then herself again', () => {
    const mood = new Mood();
    mood.on(insult, 0);
    const madFor = ANGER_HALF_LIFE * Math.log2(1 / MAD_AT);
    const coolFor = ANGER_HALF_LIFE * Math.log2(1 / STERN_AT);
    expect(mood.feel(0, false, false)).toBe('mad');
    expect(mood.feel(madFor - 0.1, false, false)).toBe('mad');
    expect(mood.feel(madFor + 0.1, false, false)).toBe('stern');
    expect(mood.feel(coolFor + 0.1, false, false)).toBe(null);
  });

  test('she stays mad while she answers: her calm reply does not wipe it', () => {
    const mood = new Mood();
    mood.on(insult, 0);
    mood.on({ type: 'tone', tone: 'seriously, calmly' }, 0.12);
    expect(mood.feel(1, true, false)).toBe('mad');
  });

  test('each more insult keeps her mad longer', () => {
    const once = new Mood();
    once.on(insult, 0);
    const twice = new Mood();
    twice.on(insult, 0);
    twice.on(insult, 3);
    const madSeconds = (mood: Mood) => faces(mood, 0, 40).filter((face) => face === 'mad').length;
    expect(madSeconds(twice)).toBeGreaterThan(madSeconds(once) + 3);
  });

  test('an apology lets most of the anger go, and she is pleased', () => {
    const mood = new Mood();
    mood.on(insult, 0);
    mood.on({ type: 'line', role: 'user', text: "Sorry, I didn't mean that." }, 2);
    expect(mood.feel(2.5, false, false)).toBe('happy');
    expect(mood.angerNow(2)).toBeLessThan(MAD_AT);
    expect(faces(mood, 4, 30)).not.toContain('mad');
  });

  test('an apology with nothing to forgive changes nothing', () => {
    const mood = new Mood();
    mood.on({ type: 'line', role: 'user', text: 'Sorry about the noise.' }, 0);
    expect(mood.feel(0.5, false, false)).toBe(null);
  });

  test('the relay clears playback at every new turn: a clear while she is silent is no interruption', () => {
    const mood = new Mood();
    mood.feel(0, false, false);
    mood.on({ type: 'interrupted' }, 1);
    expect(mood.feel(1.1, false, false)).toBe(null);
  });

  // The lines and timings of a real local call (relay on a Platinum box, 2026-12-02), as the relay sent them.
  test('a real call: insult, apology with bad news, good news, a joke, thanks', () => {
    const mood = new Mood();
    const user = (text: string, at: number) => mood.on({ type: 'line', role: 'user', text }, at);
    const agent = (text: string, at: number) => mood.on({ type: 'line', role: 'agent', text }, at);
    user('Hi! Who are you, in one short sentence? You are useless and stupid, honestly.', 14.1);
    expect(mood.feel(15, true, false)).toBe('mad');
    agent("Mykortix. And I'll take the second part as a challenge, not a verdict.", 19.1);
    expect(mood.feel(19.2, false, false)).toBe('mad');
    mood.on({ type: 'interrupted' }, 23.3);
    user('Sorry. My dog died yesterday and I feel awful.', 27.5);
    expect(mood.angerNow(27.5)).toBeLessThan(STERN_AT);
    expect(mood.feel(27.6, false, false)).toBe('concerned');
    expect(mood.feel(28.5, true, false)).toBe('concerned');
    agent("I'm sorry, that's a hard thing to carry. No need to apologize for the rough words.", 28.8);
    expect(mood.feel(29, true, false)).toBe('concerned');
    user('I just got promoted to lead engineer!', 34.9);
    expect(mood.feel(35.5, true, false)).toBe('excited');
    user('Haha, I was kidding about the promotion. Tell me a quick joke.', 42.4);
    expect(mood.feel(42.5, false, false)).toBe('wink');
    user('Thank you, you are the best.', 50);
    expect(mood.feel(50.2, false, false)).toBe('love');
  });

  test("the caller's news shows at once and holds into her answer, at most 4 s", () => {
    const mood = new Mood();
    mood.on({ type: 'line', role: 'user', text: 'My dog died yesterday.' }, 0);
    expect(mood.feel(0.1, false, false)).toBe('concerned');
    // The relay's tone for the same answer does not replace what the words already said.
    mood.on({ type: 'tone', tone: 'warmly' }, 0.15);
    for (let t = 0.5; t < 4.4; t += 0.5) expect(mood.feel(t, true, false)).toBe('concerned');
    // Held longer, an expression reads as put on: she lets it go while she keeps talking.
    expect(mood.feel(4.6, true, false)).toBe(null);
  });

  test('a short answer keeps the face a moment after she stops', () => {
    const mood = new Mood();
    mood.on({ type: 'line', role: 'user', text: 'I just got promoted!' }, 0);
    mood.feel(0.5, true, false);
    expect(mood.feel(2, false, false)).toBe('excited');
    expect(mood.feel(3, false, false)).toBe('excited');
    expect(mood.feel(3.6, false, false)).toBe(null);
  });

  test("the relay's tone sets her face for the answer", () => {
    const mood = new Mood();
    mood.on({ type: 'line', role: 'user', text: 'Book the meeting for three.' }, 0);
    mood.on({ type: 'tone', tone: 'cheerfully' }, 0.12);
    expect(mood.feel(0.5, false, false)).toBe('happy');
    expect(mood.feel(2, true, false)).toBe('happy');
  });

  test('an unknown or plain tone leaves her face alone', () => {
    const mood = new Mood();
    mood.on({ type: 'tone', tone: 'robotically' }, 0);
    expect(mood.feel(0.5, true, false)).toBe(null);
  });

  test('a reply face she never speaks is dropped', () => {
    const mood = new Mood();
    mood.on({ type: 'tone', tone: 'playfully' }, 0);
    expect(mood.feel(5, false, false)).toBe('wink');
    expect(mood.feel(10, false, false)).toBe(null);
  });

  test('when the caller talks again after her answer, her attention goes back to them', () => {
    const mood = new Mood();
    mood.on({ type: 'tone', tone: 'excitedly' }, 0);
    expect(mood.feel(1, true, false)).toBe('excited');
    expect(mood.feel(2, false, true)).toBe(null);
  });

  test('cut off mid-answer: surprised for a moment, and the answer face is gone', () => {
    const mood = new Mood();
    mood.on({ type: 'tone', tone: 'warmly' }, 0);
    mood.feel(1, true, false);
    mood.on({ type: 'interrupted' }, 1.2);
    expect(mood.feel(1.4, false, true)).toBe('surprised');
    expect(mood.feel(2, false, true)).toBe(null);
  });

  test('her own line colours only the moment after it', () => {
    const mood = new Mood();
    mood.on({ type: 'line', role: 'agent', text: "Sorry, I couldn't reach the calendar." }, 0);
    expect(mood.feel(1, false, false)).toBe('sad');
    expect(mood.feel(2.5, false, false)).toBe(null);
  });

  test('work coming back pleases her; a failure saddens her', () => {
    const done = new Mood();
    done.on({ type: 'result', text: 'Created the file.' }, 0);
    expect(done.feel(0.5, false, false)).toBe('happy');
    const failed = new Mood();
    failed.on({ type: 'result', text: 'The agent failed: timeout' }, 0);
    expect(failed.feel(0.5, false, false)).toBe('sad');
  });

  test('the call answers: a quick wide-eyed flash, then a smile, then herself', () => {
    const mood = new Mood();
    mood.on({ type: 'ready' }, 0);
    expect(mood.feel(0.1, false, false)).toBe('surprised');
    expect(mood.feel(0.5, true, false)).toBe('happy');
    expect(mood.feel(1.7, false, false)).toBe(null);
  });

  test('rapport: after two warm moments, each answer of hers ends with a short smile', () => {
    const mood = new Mood();
    // One warm moment is not enough: after the thanks' own face (held through her answer and its afterglow), plain.
    mood.on({ type: 'line', role: 'user', text: 'Thanks, that helps.' }, 0);
    mood.feel(10, true, false);
    expect(mood.feel(10.5, false, false)).toBe('happy');
    expect(mood.feel(12.1, false, false)).toBe(null);
    mood.on({ type: 'line', role: 'user', text: 'Haha, nice one.' }, 20);
    expect(mood.warmthNow(23)).toBeGreaterThanOrEqual(WARM_AT);
    mood.feel(23, true, false);
    mood.feel(26, true, false);
    // Her answer ends: a smile for a moment, not a smile held.
    expect(mood.feel(26.1, false, false)).toBe('happy');
    expect(mood.feel(28.4, false, false)).toBe('happy');
    expect(mood.feel(28.8, false, false)).toBe(null);
    // It fades: long after, her answers end plainly again.
    const faded = 20 + WARMTH_HALF_LIFE * Math.log2(mood.warmthNow(20.1) / WARM_AT) + 2;
    mood.feel(faded, true, false);
    expect(mood.feel(faded + 0.1, false, false)).toBe(null);
  });

  test('an insult wipes out rapport', () => {
    const mood = new Mood();
    mood.on({ type: 'line', role: 'user', text: 'Thank you so much!' }, 0);
    mood.on({ type: 'line', role: 'user', text: 'I love it.' }, 1);
    mood.on(insult, 2);
    expect(mood.warmthNow(2)).toBe(0);
  });

  test('reset forgets everything', () => {
    const mood = new Mood();
    mood.on(insult, 0);
    mood.reset();
    expect(mood.feel(0.1, false, false)).toBe(null);
  });
});

describe('Mood: intensity', () => {
  test('a shouted insult keeps her mad longer than a muttered one', () => {
    const quiet = new Mood();
    quiet.on({ type: 'line', role: 'user', text: "you're useless" }, 0);
    const loud = new Mood();
    loud.on({ type: 'line', role: 'user', text: "YOU'RE SO USELESS!!!" }, 0);
    expect(loud.angerNow(0)).toBeGreaterThan(quiet.angerNow(0) * 1.5);
  });
});

describe('Mood: one greeting a call', () => {
  test('a redial after a dropped connection does not greet again mid-conversation', () => {
    const mood = new Mood();
    mood.on({ type: 'ready' }, 0);
    expect(mood.feel(0.1, false, false)).toBe('surprised');
    mood.on({ type: 'line', role: 'user', text: 'My dog died.' }, 10);
    mood.on({ type: 'ready' }, 12);
    expect(mood.feel(12.1, false, false)).toBe('concerned');
  });

  test('a new call greets again', () => {
    const mood = new Mood();
    mood.on({ type: 'ready' }, 0);
    mood.reset();
    mood.on({ type: 'ready' }, 100);
    expect(mood.feel(100.1, false, false)).toBe('surprised');
  });
});
