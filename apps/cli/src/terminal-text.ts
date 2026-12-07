/**
 * Text someone else chose, shown in the terminal: a server path, a version
 * message, a patch, a workspace name, git's own output. Escape sequences are
 * dropped; every other control character but tab and newline, and the bidi
 * overrides, become '?'. Nothing in the text can recolor the terminal, move
 * the cursor, set the window title or reorder what the reader sees.
 * `token-denial.ts` `terminalSafe` is the one-line form (newlines too).
 */
export function terminalText(text: string): string {
  return text
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, '?');
}
