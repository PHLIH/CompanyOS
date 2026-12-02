import { describe, expect, test } from 'bun:test';

import { emotionOf, feelingOf, intensityOf } from './emotion';

describe('emotionOf', () => {
  test.each([
    // The caller, at her.
    [{ role: 'user', text: 'You are so stupid.' }, 'mad'],
    [{ role: 'user', text: "you're fucking useless" }, 'mad'],
    [{ role: 'user', text: 'You suck at this.' }, 'mad'],
    [{ role: 'user', text: 'shut up' }, 'mad'],
    [{ role: 'user', text: 'Idiot.' }, 'mad'],
    [{ role: 'user', text: 'you idiot, that is not what I asked' }, 'mad'],
    // Near "you", not at her.
    [{ role: 'user', text: 'Can you fix this annoying bug?' }, 'curious'],
    [{ role: 'user', text: 'Do you think the old API is stupid?' }, 'curious'],
    // Swearing at the world: she notices the frustration.
    [{ role: 'user', text: 'wtf is this' }, 'concerned'],
    // Her work found wanting.
    [{ role: 'user', text: "That's wrong, the file is in src." }, 'sad'],
    // News.
    [{ role: 'user', text: 'My dog died yesterday.' }, 'concerned'],
    [{ role: 'user', text: 'I just got promoted to lead engineer!' }, 'excited'],
    [{ role: 'user', text: 'Thank you, that helps.' }, 'happy'],
    [{ role: 'user', text: 'I love it, you are amazing.' }, 'love'],
    [{ role: 'user', text: 'haha, just kidding' }, 'wink'],
    [{ role: 'user', text: 'What is on my calendar?' }, 'curious'],
    [{ role: 'user', text: 'Book the meeting for three.' }, null],
    // Her own lines.
    [{ role: 'agent', text: 'Ha, I was kidding about the deadline.' }, 'wink'],
    [{ role: 'agent', text: "Sorry, I couldn't reach the calendar." }, 'sad'],
    [{ role: 'agent', text: 'Whoa, that is a lot of meetings.' }, 'surprised'],
    [{ role: 'agent', text: 'Done. The report is in your inbox.' }, 'happy'],
    [{ role: 'agent', text: 'Let me check that for you.' }, 'thinking'],
    [{ role: 'agent', text: 'Which project do you mean?' }, 'curious'],
    [{ role: 'agent', text: 'Fair enough. What do you need done?' }, 'curious'],
    [{ role: 'agent', text: 'You have three meetings today.' }, null],
    [{ role: 'agent', text: '   ' }, null],
  ] as const)('%o -> %s', (line, expected) => {
    expect(emotionOf(line)).toBe(expected);
  });

  test('rudeness only counts from the caller: her quoting it is not an insult', () => {
    expect(feelingOf({ role: 'agent', text: "You said you're useless at this." }).insult).toBeUndefined();
    expect(feelingOf({ role: 'user', text: "you're useless" }).insult).toBe(true);
  });

  test('an apology is marked, so anger can let go', () => {
    expect(feelingOf({ role: 'user', text: "Sorry, I didn't mean that." })).toEqual({ face: null, apology: true });
  });

  // Lines from a real local call (2026-12-02) that the first version read wrong.
  test('an apology with news is both', () => {
    expect(feelingOf({ role: 'user', text: 'Sorry. My dog died yesterday and I feel awful.' })).toEqual({
      face: 'concerned',
      holds: true,
      apology: true,
    });
  });

  test('a laugh takes back the news after it', () => {
    expect(emotionOf({ role: 'user', text: 'Haha, I was kidding about the promotion. Tell me a quick joke.' })).toBe('wink');
  });

  test('"you are the best" is love, like "you\'re the best"', () => {
    expect(emotionOf({ role: 'user', text: 'Thank you, you are the best.' })).toBe('love');
  });

  test('news and thanks hold through her answer; a glance does not', () => {
    expect(feelingOf({ role: 'user', text: 'My mom is in the hospital.' }).holds).toBe(true);
    expect(feelingOf({ role: 'user', text: 'Thanks!' }).holds).toBe(true);
    expect(feelingOf({ role: 'user', text: 'Where is it?' }).holds).toBeUndefined();
  });
});

// VADER's rules (Hutto & Gilbert 2014): negation within three words, "but" clauses, intensity.
describe('emotionOf: negation, "but", intensity', () => {
  test.each([
    [{ role: 'user', text: "You're not useless, you're great." }, null],
    [{ role: 'user', text: "I'm not sad at all." }, null],
    [{ role: 'user', text: 'Nobody died, relax.' }, null],
    [{ role: 'user', text: "I didn't get promoted." }, 'concerned'],
    [{ role: 'user', text: 'I didn’t get the job.' }, 'concerned'],
    [{ role: 'user', text: "I don't love it." }, 'sad'],
    [{ role: 'user', text: "It's still not working." }, 'concerned'],
    [{ role: 'user', text: 'No thanks.' }, null],
    [{ role: 'user', text: "That's not wrong." }, null],
    [{ role: 'user', text: 'I didnt get the job.' }, 'concerned'],
    // Words that only end like a contraction are not negators.
    [{ role: 'user', text: 'I went to the hospital last night.' }, 'concerned'],
    [{ role: 'user', text: 'The important client loved it, we won!' }, 'excited'],
    // A negator does not reach across a comma.
    [{ role: 'user', text: "No, you're useless." }, 'mad'],
    // The clause after "but" decides.
    [{ role: 'user', text: "Thanks, but that's wrong." }, 'sad'],
    [{ role: 'user', text: "I'm sorry, but you're useless." }, 'mad'],
    [{ role: 'user', text: 'The demo crashed, but we won the deal!' }, 'excited'],
    // Her own lines.
    [{ role: 'agent', text: "It's not done yet." }, null],
    [{ role: 'agent', text: 'Done! It is live.' }, 'happy'],
  ] as const)('%o -> %s', (line, expected) => {
    expect(emotionOf(line)).toBe(expected);
  });

  test('an apology is never read into an insult', () => {
    expect(feelingOf({ role: 'user', text: "I'm sorry, but you're useless." }).apology).toBeUndefined();
  });

  test('capitals, "!" and intensifiers raise intensity, up to 2', () => {
    expect(intensityOf('you are useless')).toBe(1);
    expect(intensityOf('YOU ARE USELESS')).toBeGreaterThan(1.3);
    expect(intensityOf('YOU ARE SO USELESS!!!!')).toBe(2);
    expect(intensityOf('Thank you so much!')).toBeGreaterThan(1.2);
    expect(feelingOf({ role: 'user', text: 'you are useless' }).intensity).toBeUndefined();
  });
});
