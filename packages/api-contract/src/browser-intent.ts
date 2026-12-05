/**
 * Whether a person's prompt asks for a website: the signal that starts the
 * session's cloud browser ahead of the agent (the API's prewarm,
 * apps/api/src/connectors/kortix-agent/browser/session.ts) and connects the
 * box's agent-browser to it (kortixd's browser warm). A miss costs one cold start later; a
 * false hit costs one idle browser until its idle timeout. Pure: no database,
 * no network.
 *
 * A prompt asks for a website when it carries a web address (a URL, `www.`,
 * or a host such as `example.com`) or one of the browsing words below. A word
 * matches with one typo (one letter added, dropped, changed, or two swapped:
 * "broswer", "webiste"), because people type prompts fast.
 */

/** Words that name the browser or a website. Each is matched as a whole word, with one typo when it has 6+ letters. */
const WORDS = [
  'browser',
  'browsers',
  'browse',
  'browsing',
  'website',
  'websites',
  'webpage',
  'webpages',
  'web page',
  'web pages',
  'site',
  'sites',
  'screenshot',
  'screenshots',
  'scrape',
  'scraping',
  'visit',
  'url',
] as const;

/** A URL, a `www.` host, or a bare host with a common top-level domain. */
const WEB_ADDRESS =
  /\bhttps?:\/\/\S|\bwww\.[a-z0-9-]+\.|\b[a-z0-9][a-z0-9-]*\.(?:com|org|net|io|dev|ai|app|co|gov|edu|info|me|tv|uk|de|fr|es|it|nl|eu|us|ca|jp|in|au)\b/i;

/** Damerau-Levenshtein distance capped at 2 (enough to tell "one typo" from "another word"). */
function typoDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 1) return 2;
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d: number[][] = Array.from({ length: rows }, (_, i) => Array.from({ length: cols }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, d[i - 2]![j - 2]! + 1);
      d[i]![j] = v;
    }
  }
  return Math.min(2, d[a.length]![b.length]!);
}

/** True when the prompt asks for a website (see the module doc). */
export function asksForWebsite(text: string): boolean {
  if (!text) return false;
  const sample = text.slice(0, 4_000);
  if (WEB_ADDRESS.test(sample)) return true;
  const tokens = sample.toLowerCase().match(/[a-z]+/g) ?? [];
  for (let i = 0; i < tokens.length; i++) {
    const one = tokens[i]!;
    const two = i + 1 < tokens.length ? `${one} ${tokens[i + 1]}` : null;
    for (const word of WORDS) {
      const candidate = word.includes(' ') ? two : one;
      if (!candidate) continue;
      if (candidate === word) return true;
      if (word.length >= 6 && !word.includes(' ') && typoDistance(candidate, word) <= 1) return true;
    }
  }
  return false;
}
