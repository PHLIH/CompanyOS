/**
 * CAPTCHA solving in every Kortix browser: Platinum solves inside the browser
 * when it is created with `captcha: {solve: "auto"}` (granted per Platinum org;
 * ./platinum.ts createBrowser drops the field when Platinum refuses it, and
 * remembers the refusal for 10 minutes). Platinum caps the solves per browser
 * and per org; Kortix keeps no count of its own. The agent does nothing: it
 * reads the state here, as text, and asks its person (`request_human`) for a
 * captcha that stays up.
 */
import * as platinum from './platinum';

/** What the agent tells its person when captcha solving is off: the workspace, not the browser, has it off. */
const CAPTCHA_OFF_LINE = "Captcha solving isn't on for this workspace yet, so it's over to you: tick the box on the card and press Done.";

/** Solves one browser may use: Platinum's per-browser cap, asked for at create. */
const BROWSER_CAPTCHA_SOLVES = 25;

/** The create field every Kortix browser sends. */
export const CAPTCHA_CREATE_FIELD: Readonly<Record<string, unknown>> = Object.freeze({
  captcha: Object.freeze({ solve: 'auto', max_solves: BROWSER_CAPTCHA_SOLVES }),
});

export interface CaptchaView {
  /** `auto`: the browser solves CAPTCHAs itself. `off`: it does not (Platinum refused, or has no solving); the person is asked. */
  mode: 'auto' | 'off';
  /** What this browser solved (Platinum's report). */
  solved: number;
  /** The latest challenge the browser met: its type and `solved`, `passed`, `pending` or `failed` (with its code). */
  last: platinum.CaptchaReport['last'];
}

/** The browser's CAPTCHA state, read from Platinum. */
export async function captchaViewOf(browser: Pick<platinum.PlatinumBrowser, 'id' | 'captcha'>): Promise<CaptchaView> {
  if (browser.captcha?.solve !== 'auto') return { mode: 'off', solved: 0, last: null };
  const report = await platinum.captchaReport(browser.id);
  return { mode: 'auto', solved: report?.solved ?? 0, last: report?.last ?? null };
}

/**
 * The CAPTCHA fields of the connector's `open` and `status` answers: what the agent reads, as text
 * (it cannot see the page's images). Nothing while the session has no running browser.
 */
export function captchaForAgent(view: CaptchaView | null): Record<string, unknown> {
  if (!view) return {};
  return {
    captcha: view.mode,
    captcha_note:
      view.mode === 'auto'
        ? 'The browser solves captchas itself, billed per solve. When one shows, wait up to 30 s and look again; if it stays up, call request_human. A captcha is never yours to solve.'
        : `Captcha solving is not on for this workspace, and a captcha is never yours to solve: call request_human at once and tell the person, in one line: "${CAPTCHA_OFF_LINE}"`,
    ...(view.last ? { captcha_last: { type: view.last.type, status: view.last.status, ...(view.last.code ? { code: view.last.code } : {}) } } : {}),
  };
}
