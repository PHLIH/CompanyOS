---
name: kortix-browser-accounts
description: "Use a website as a specific account, signed in, in a cloud browser: each account of the Browser connector is a browser profile a person signed in to one site (LinkedIn, a vendor portal, any web app without an API), on the same machine and network country every time. Load when a task needs you to act on a website as a person's or the company's account, or when a Browser account is signed out."
metadata:
  kortix-feature-flag: browser_accounts
---

<skill name="kortix-browser-accounts">

<overview>
The **Browser** connector holds websites as accounts. Each account is one
cloud browser profile that a person signed in to one site, once: its cookies
and site storage, the machine the site sees, and the country its traffic
leaves from. You open that browser signed in, drive it, and close it. You
never see the password, and your connection cannot read its cookies.

Each account is named by its person, for example "LinkedIn (alice@acme)".
List them: `kortix connectors accounts kortix-browser`. With several, pass
`--account "<label>"` on every call. You reach only the accounts shared with
you or your person. When none fits, ask a person to add one (Connectors →
Browser → Add account).

One browser per account at a time. If another session holds it, `open`
answers `browser_account_busy` with the time it frees up.

The workspace's rules decide whether `open` needs a person's approval (Allow,
Ask, Block). When a call answers with an approval link, give the link to a
person and stop; Kortix resumes you after the decision.
</overview>

<use>
1. Open it and keep the CDP URL out of the transcript:
   `kortix connectors call kortix-browser open --account "<label>" --secrets-to /tmp/browser-account.json`
   (add `'{"minutes":60}'` for a longer task; default 30, at most 240).
2. Connect your browser driver to it:
   `agent-browser connect "$(jq -r .cdp_url /tmp/browser-account.json)"`, then
   `agent-browser open <url>`, `agent-browser snapshot -i`, `agent-browser click @eN`.
   Playwright: `chromium.connectOverCDP(url)` and use `browser.contexts()[0]`:
   it holds the sign-in. A new context starts signed out.
3. Do the task on the site.
4. Close it when done, so the account keeps what changed:
   `kortix connectors call kortix-browser close --account "<label>"`.
   After a mistake that signed the browser out, close with `'{"save":false}'`.
</use>

<signed_out>
The site shows its sign-in page instead of the account:
1. `kortix connectors call kortix-browser report_signed_out --account "<label>" '{"note":"<what you saw>"}'`.
2. `kortix connectors call kortix-browser close --account "<label>" '{"save":false}'`.
3. Tell the person the account needs them to connect it again, with the
   `person_url` from the answer, and stop the part of the task that needs it.
</signed_out>

<rules>
- Act on the site only as far as the task needs. The account is a real person
  or company: posts, messages, purchases and settings changes are theirs.
- Never print, store or send the CDP URL. It drives the signed-in browser.
- Never type a password, a two-factor code or a recovery answer for the
  account. When the site wants one, use report_signed_out.
- Do not sign out, change the account's password, or turn off its two-factor.
- Always close the browser when the task is done. An open browser is billed
  to the workspace by the minute, and its traffic per GB.
</rules>

</skill>
