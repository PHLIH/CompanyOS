import type { ExpressionName } from './expressions';

/** A line of the call, as the voice relay reports it: who said it and what. */
export interface CallLine {
  role?: string;
  text?: string;
}

/** What a line means to her: the face it calls for, and whether it insults her or makes amends. */
export interface LineFeeling {
  face: ExpressionName | null;
  /** Said at her: anger builds with each one (see mood.ts). */
  insult?: boolean;
  /** An apology: it lets anger go. */
  apology?: boolean;
  /** A face that holds through her answer, not a glance. */
  holds?: boolean;
  /** How strongly it is meant, above 1 (capitals, "!", "so"): stronger anger, warmer thanks. */
  intensity?: number;
}

const SLURS = String.raw`(?:stupid|idiot|dumb|moron|useless|trash|garbage|worthless|pathetic|annoying|retard\w*|bitch|a joke|an idiot|a moron|an? (?:stupid|dumb|useless) \w+)`;
const FILLER = String.raw`(?:(?:so|really|such|fucking|totally|being|very|just|completely)\s+){0,3}`;
// At her: "you're useless", "you suck", "you idiot", "shut up", "fuck you". Swearing at the world, or a word
// near "you" ("can you fix this annoying bug"), is not swearing at her.
const INSULT = new RegExp(
  [
    String.raw`\b(?:you'?re|youre|you are|ur|u r)\s+${FILLER}${SLURS}\b`,
    String.raw`\byou\s+${FILLER}(?:suck|stink)\b`,
    String.raw`\b(?:you|u)\s+(?:fucking\s+)?(?:stupid|dumb|useless|worthless|pathetic|idiot|moron|bitch|retard\w*)\b`,
    String.raw`\b(?:shut up|stfu|hate you|screw you|fuck (?:you|off)|piss off|get lost)\b`,
    String.raw`^(?:idiot|moron|stupid|dumb)\b`,
  ].join('|'),
);
const APOLOGY = /\b(sorry|my bad|apologi[sz]e|didn'?t mean (it|that)|i was rude|forgive me)\b/;
// Her work found wanting: she takes it to heart.
const CRITICISM = /\b(that'?s|this is|it'?s|that is|that was|this was)\b[^.!?]{0,16}\b(wrong|useless|garbage|trash|terrible|awful|bad|shit|crap|broken)\b|\byou('?re| are) wrong\b/;
const SWEARING = /\b(fuck\w*|shit\w*|wtf|damn\w*|crap)\b/;
const BAD_NEWS =
  /\b(died|passed away|lost my|sick|hospital|cancer|depressed|lonely|i'?m sad|so sad|fired|laid off|broke up|divorce|stressed|anxious|exhausted|bad day|terrible day|worried|scared|hurts?)\b/;
const GOOD_NEWS =
  /\b(promoted|(got|get) (a|the) promotion|(got|get) the job|(got|get) hired|we won|i won|engaged|married|pregnant|launched|we shipped|i shipped|raised|closed (the|a) (deal|round)|graduated|finally (works|did it)|it works|we did it|i did it)\b/;
const LOVE = /\b(love (it|you|this|that|her)|(you'?re|you are) (the best|amazing|awesome|incredible)|adore you)\b/;
const THANKS = /\b(thanks|thank you|thx|awesome|perfect|great job|well done|nice one|nice work|good job|brilliant|cool)\b/;
const JOKE = /\b(haha+|ha ha|lol|lmao|kidding|just joking|a joke|jk|tell me a joke)\b/;

const SORRY = /\b(sorry|apologi[sz]e|unfortunately|i can'?t (do|help|find|access|see|reach)|i cannot|couldn'?t|failed|an error)\b/;
const WOW = /\b(wow|whoa|no way|incredible|congrat\w*)\b/;
const GLAD = /(\b(done|great|awesome|perfect|glad|happy|success\w*|fixed|shipped|good news|love)\b)|!/;
const WORKING = /\b(let me|one (sec|second|moment)|checking|looking (into|at)|hmm|working on|give me a)\b/;

// What changes a cue's meaning, after VADER (Hutto & Gilbert 2014, "VADER: A parsimonious rule-based model for
// sentiment analysis of social media text"): a negator within three words before it flips or cancels it; the clause
// after "but" outweighs the one before; capitals, exclamation marks and intensifiers make it stronger.
// Contractions also count typed without the apostrophe ("didnt"), but only these: "went" and "want" are not negators.
const NEGATOR =
  /^(not|no|never|nothing|nobody|none|hardly|without|neither|nor|cannot|\w+n't|(do|does|did|is|are|was|were|ca|could|would|should|wo|ai|have|has|had|need|must)nt)$/;
const BUT = /\b(?:but|however|though|although)\b/;
const INTENSIFIER = /\b(so|really|very|extremely|totally|completely|absolutely|fucking|super|incredibly)\b/;
// Wanting something to go right, said in the negative: "it's not working", "this isn't helpful".
const LETDOWN = /\b(working|helpful|helping|good|great|right|happy|better|fixed)\b/;

/** Whether `re` matches `text` somewhere not negated by one of the three words before it. */
function said(re: RegExp, text: string): boolean {
  return matches(re, text).some((negated) => !negated);
}

/** Whether `re` matches `text` only in the negative ("not sad", "didn't get promoted"). */
function denied(re: RegExp, text: string): boolean {
  const found = matches(re, text);
  return found.length > 0 && found.every((negated) => negated);
}

function matches(re: RegExp, text: string): boolean[] {
  const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  const words = (part: string) => part.split(/[^\p{L}']+/u).filter(Boolean);
  return [...text.matchAll(global)].map((match) => {
    // Only words in the same clause: "No, you're useless" is not negated.
    const clause = text.slice(0, match.index).split(/[,.;:!?]/).pop() ?? '';
    // And words inside a phrase before its last word: "that's not wrong".
    const inside = words(match[0]).slice(0, -1);
    return [...words(clause).slice(-3), ...inside].some((word) => NEGATOR.test(word));
  });
}

/**
 * How strongly a line is meant, 1 to 2: capitals ("YOU ARE USELESS"), exclamation marks and intensifiers ("so",
 * "really") each add to it. VADER's boosts: an all-caps word +0.73, each "!" +0.29 (up to 4), an intensifier +0.29.
 */
export function intensityOf(original: string): number {
  const words = original.match(/\p{L}{2,}/gu) ?? [];
  const caps = words.filter((word) => word === word.toUpperCase() && word !== word.toLowerCase()).length;
  const shouting = words.length > 0 && caps >= Math.max(1, words.length / 2) ? 0.73 : caps > 0 ? 0.3 : 0;
  const bangs = Math.min(4, (original.match(/!/g) ?? []).length) * 0.29;
  const boost = INTENSIFIER.test(original.toLowerCase()) ? 0.29 : 0;
  return Math.min(2, 1 + (shouting + bangs + boost) / 2);
}

/**
 * What a line of the call does to her face. Her caller's words land at once (the relay reports them as the turn
 * ends, before she answers): insults anger her, bad news concerns her, good news excites her, thanks please her.
 * Her own lines arrive after she has said them, so they only colour the moment after. Words, not a model: it runs
 * on every line, instantly, with nothing to load; the relay's model-judged tone (mood.ts) covers what words miss.
 */
export function feelingOf(line: CallLine): LineFeeling {
  const original = (line.text ?? '').trim().replace(/[\u2018\u2019]/g, "'");
  const text = original.toLowerCase();
  if (!text) return { face: null };
  if (line.role !== 'user') return agentFeeling(text);
  const intensity = intensityOf(original);
  // "Thanks, but that's wrong": the clause after "but" decides, unless it says nothing.
  const parts = text.split(BUT);
  const last = parts.length > 1 ? userFeeling(parts[parts.length - 1].trim()) : null;
  const feeling = last && last.face ? last : userFeeling(text);
  // "Sorry. My dog died." is an apology and news at once: it lets anger go and still concerns her.
  const apology = said(APOLOGY, text);
  return { ...feeling, ...(apology && !feeling.insult ? { apology: true } : {}), ...(intensity > 1 ? { intensity } : {}) };
}

function userFeeling(text: string): LineFeeling {
  if (said(INSULT, text)) return { face: 'mad', insult: true };
  if (said(CRITICISM, text)) return { face: 'sad', holds: true };
  if (said(BAD_NEWS, text)) return { face: 'concerned', holds: true };
  // Good news in the negative is bad news: "I didn't get promoted".
  if (denied(GOOD_NEWS, text)) return { face: 'concerned', holds: true };
  // A laugh takes back what follows it: "haha, kidding about the promotion" is a joke, not news.
  if (said(JOKE, text)) return { face: 'wink' };
  if (said(GOOD_NEWS, text)) return { face: 'excited', holds: true };
  if (denied(LOVE, text)) return { face: 'sad', holds: true };
  if (said(LOVE, text)) return { face: 'love', holds: true };
  if (said(THANKS, text)) return { face: 'happy', holds: true };
  // Something not going right: "it's not working". She is concerned for you.
  if (denied(LETDOWN, text)) return { face: 'concerned' };
  // Frustration in the air, not at her: she notices.
  if (SWEARING.test(text)) return { face: 'concerned' };
  if (text.endsWith('?')) return { face: 'curious' };
  return { face: null };
}

function agentFeeling(text: string): LineFeeling {
  if (said(JOKE, text)) return { face: 'wink' };
  if (SORRY.test(text)) return { face: 'sad' };
  if (said(WOW, text)) return { face: 'surprised' };
  // A question asks before it celebrates: "what do you need done?" is curious, not good news.
  if (text.endsWith('?')) return { face: 'curious' };
  // "Not done yet" is not good news.
  if (said(GLAD, text) && !denied(/\b(done|fixed|shipped|working)\b/, text)) return { face: 'happy' };
  if (WORKING.test(text)) return { face: 'thinking' };
  return { face: null };
}

/** The face a line calls for, or null: `feelingOf` without the detail. */
export function emotionOf(line: CallLine): ExpressionName | null {
  return feelingOf(line).face;
}
