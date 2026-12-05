/** Phone numbers and texts, with no dependencies: E.164, who may reach a number, one-time codes. */

export interface PhoneSenderPolicy {
  mode: 'allow_all' | 'restricted';
  /** E.164 numbers whose texts and calls reach the agent. */
  allowedNumbers: string[];
}

/** `+` then 8 to 15 digits, no leading zero: the E.164 shape. */
const E164 = /^\+[1-9]\d{7,14}$/;

/** The number in E.164 form, or null. Accepts spaces, dashes, dots and parentheses. */
export function normalizeE164(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const compact = value.trim().replace(/[\s().-]/g, '');
  const withPlus = compact.startsWith('+') ? compact : compact.length === 10 ? `+1${compact}` : `+${compact}`;
  return E164.test(withPlus) ? withPlus : null;
}

export function normalizePhoneSenderPolicy(input?: Partial<PhoneSenderPolicy> | null): PhoneSenderPolicy {
  const allowedNumbers = Array.from(
    new Set((Array.isArray(input?.allowedNumbers) ? input.allowedNumbers : []).map(normalizeE164).filter((n): n is string => n !== null)),
  );
  return { mode: input?.mode === 'restricted' || allowedNumbers.length > 0 ? 'restricted' : 'allow_all', allowedNumbers };
}

/** Whether the number's sender policy lets `from` reach the agent. */
export function isPhoneSenderAllowed(from: string, policy: PhoneSenderPolicy): boolean {
  if (policy.mode !== 'restricted') return true;
  const number = normalizeE164(from);
  return number !== null && policy.allowedNumbers.includes(number);
}

/** The one-time codes in a text: 4 to 8 digits, or 6 to 8 letters and digits with a digit. */
export function codesIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b\d{4,8}\b/g)) out.add(m[0]);
  for (const m of text.matchAll(/\b(?=[A-Z0-9]*\d)[A-Z0-9]{6,8}\b/g)) out.add(m[0]);
  return [...out];
}

