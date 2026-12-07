/**
 * CAPTCHA solving in every Kortix browser: Platinum solves inside the browser
 * when it is created with `captcha: {solve: "auto"}` (granted per Platinum org;
 * ./platinum.ts createBrowser drops the field when Platinum refuses it, and
 * remembers a not-granted refusal for at most a minute, forgotten as soon as a
 * create answer shows captcha auto). Platinum caps the solves per browser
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

/**
 * The browser's CAPTCHA state, read from Platinum. `reportCall`: the browser's captcha report, already asked
 * for while the browser itself was read (a status reads both at once); it is used only when the browser
 * has captcha auto.
 */
export async function captchaViewOf(
  browser: Pick<platinum.PlatinumBrowser, 'id' | 'captcha'>,
  reportCall?: Promise<platinum.CaptchaReport | null>,
): Promise<CaptchaView> {
  if (browser.captcha?.solve !== 'auto') return { mode: 'off', solved: 0, last: null };
  const report = await (reportCall ?? platinum.captchaReport(browser.id));
  return { mode: 'auto', solved: report?.solved ?? 0, last: report?.last ?? null };
}

/**
 * The CAPTCHA fields of the connector's `open` and `status` answers: what the agent reads, as text
 * (it cannot see the page's images). Nothing while the session has no running browser.
 */
/**
 * What the agent does with captcha auto. A solve puts its answer into the page and leaves the widget
 * as it looks (the box unticked, a picture grid open if the agent clicked it): an agent that waits
 * for the captcha to disappear waits forever, and one that clicks the box opens the grid. Dev,
 * 2026-12-07: both runs of the reCAPTCHA demo were solved and still handed to the person; without
 * the click, Submit answered "Verification Success".
 */
function autoNote(last: CaptchaView['last']): string {
  const base = 'The browser solves captchas itself, billed per solve. Never click a captcha, its box or its pictures: carry on with the task (submit the form, press its button); a solved captcha can still look unticked.';
  if (last?.status === 'pending') return `${base} It is solving one now (10 to 30 s): run status again in 15 s, then carry on.`;
  if (last?.status === 'failed') return `${base} The latest one failed${last.code ? ` (${last.code})` : ''}: call request_human.`;
  if (last?.status === 'solved' || last?.status === 'passed') return `${base} The latest one is solved: carry on now.`;
  return `${base} If the page refuses after that, run status: pending, wait 15 s and try again; failed, call request_human.`;
}

export function captchaForAgent(view: CaptchaView | null): Record<string, unknown> {
  if (!view) return {};
  return {
    captcha: view.mode,
    captcha_note:
      view.mode === 'auto'
        ? autoNote(view.last)
        : `Captcha solving is not on for this workspace, and a captcha is never yours to solve: call request_human at once and tell the person, in one line: "${CAPTCHA_OFF_LINE}"`,
    ...(view.last ? { captcha_last: { type: view.last.type, status: view.last.status, ...(view.last.code ? { code: view.last.code } : {}) } } : {}),
  };
}
