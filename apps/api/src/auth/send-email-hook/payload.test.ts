import { describe, expect, test } from 'bun:test';

import { emailLinkRecipientHash, parseSendEmailHookPayload } from './payload';

const FALLBACK_SITE = 'https://fallback.example.com';

function payload(overrides: Record<string, unknown> = {}) {
  return {
    user: { email: 'user@example.test' },
    email_data: {
      token: '123456',
      token_hash: 'hash-abc',
      redirect_to: 'https://app.example.com/auth/callback?returnUrl=%2Fworkspaces',
      email_action_type: 'magiclink',
      site_url: 'https://app.example.com',
      ...overrides,
    },
  };
}

function link(result: ReturnType<typeof parseSendEmailHookPayload>): URL {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  return new URL(result.email.actionUrl);
}

describe('parseSendEmailHookPayload', () => {
  // A mail scanner opens every link before the recipient does. The link must
  // be a page that spends nothing on GET, never GoTrue's verify URL or a
  // callback that verifies on GET (an enterprise mailbox could never sign in).
  test('every link action type links to the email-link page, never to a URL that verifies on GET', () => {
    for (const type of ['signup', 'invite', 'magiclink', 'recovery', 'email_change', 'email_change_current', 'email_change_new']) {
      const url = link(parseSendEmailHookPayload(payload({ email_action_type: type }), FALLBACK_SITE));
      expect(url.origin).toBe('https://app.example.com');
      expect(url.pathname).toBe('/auth/email-link');
      expect(url.searchParams.get('token_hash')).toBe('hash-abc');
      expect(url.toString()).not.toContain('/auth/v1/verify');
    }
  });

  test('the link carries the verify type, the untouched redirect target and the recipient hash', () => {
    const url = link(parseSendEmailHookPayload(payload(), FALLBACK_SITE));
    expect(url.searchParams.get('type')).toBe('magiclink');
    expect(url.searchParams.get('redirect_to')).toBe('https://app.example.com/auth/callback?returnUrl=%2Fworkspaces');
    expect(url.searchParams.get('e')).toBe(emailLinkRecipientHash('user@example.test'));
    expect(emailLinkRecipientHash(' User@Example.TEST ')).toBe(emailLinkRecipientHash('user@example.test'));
    // The web app's email-link test pins the same value: the page compares them.
    expect(emailLinkRecipientHash('user@example.test')).toBe('5d948c5573e1d347');
  });

  test('both halves of an email change verify as email_change', () => {
    for (const type of ['email_change', 'email_change_current', 'email_change_new']) {
      const url = link(parseSendEmailHookPayload(payload({ email_action_type: type }), FALLBACK_SITE));
      expect(url.searchParams.get('type')).toBe('email_change');
    }
  });

  test('the page opens on the origin the visitor asked from when it is the same site', () => {
    for (const [redirect_to, origin] of [
      ['https://www.app.example.com/auth/callback', 'https://www.app.example.com'],
      ['https://app.example.com/auth/reset-password', 'https://app.example.com'],
      ['http://app.example.com/auth/callback', 'https://app.example.com'],
      ['https://evil.example.org/auth/callback', 'https://app.example.com'],
      ['kortix://auth/callback?state=s', 'https://app.example.com'],
      ['', 'https://app.example.com'],
    ] as const) {
      const url = link(parseSendEmailHookPayload(payload({ redirect_to }), FALLBACK_SITE));
      expect(url.origin).toBe(origin);
      expect(url.searchParams.get('redirect_to')).toBe(redirect_to || null);
    }
  });

  test('a local stack keeps the port the visitor used', () => {
    const url = link(
      parseSendEmailHookPayload(
        payload({ site_url: 'http://localhost:3000', redirect_to: 'http://localhost:13500/auth/callback' }),
        FALLBACK_SITE,
      ),
    );
    expect(url.origin).toBe('http://localhost:13500');
  });

  test('falls back to the configured web app when GoTrue sends no site_url', () => {
    const url = link(parseSendEmailHookPayload(payload({ site_url: '', redirect_to: '' }), FALLBACK_SITE));
    expect(url.origin).toBe(FALLBACK_SITE);
  });

  test('email_change_new addresses the NEW mailbox with its own token', () => {
    const result = parseSendEmailHookPayload(
      {
        user: { email: 'old@example.test', new_email: 'new@example.test' },
        email_data: {
          email_action_type: 'email_change_new',
          token_hash: 'old-hash',
          token_hash_new: 'new-hash',
          token: '111111',
          token_new: '222222',
          site_url: 'https://app.example.com',
        },
      },
      FALLBACK_SITE,
    );
    const url = link(result);
    if (!result.ok) return;
    expect(result.email.recipient).toBe('new@example.test');
    expect(result.email.token).toBe('222222');
    expect(url.searchParams.get('token_hash')).toBe('new-hash');
    expect(url.searchParams.get('e')).toBe(emailLinkRecipientHash('new@example.test'));
  });

  test('reauthentication carries a code and no link', () => {
    const result = parseSendEmailHookPayload(
      payload({ email_action_type: 'reauthentication', token_hash: '' }),
      FALLBACK_SITE,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.email.token).toBe('123456');
    expect(result.email.actionUrl).toBe('');
  });

  test('reports a precise reason for every malformed payload', () => {
    expect(parseSendEmailHookPayload({}, FALLBACK_SITE)).toEqual({ ok: false, reason: 'missing email_data' });
    expect(parseSendEmailHookPayload(payload({ email_action_type: 'nope' }), FALLBACK_SITE)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('unsupported email_action_type'),
    });
    expect(
      parseSendEmailHookPayload({ email_data: { email_action_type: 'magiclink' } }, FALLBACK_SITE),
    ).toEqual({ ok: false, reason: 'missing user email' });
    expect(parseSendEmailHookPayload(payload({ token_hash: '' }), FALLBACK_SITE)).toEqual({
      ok: false,
      reason: 'missing token_hash',
    });
    // No web app to host the page: refuse rather than mail a dead link.
    expect(parseSendEmailHookPayload(payload({ site_url: '' }), '')).toEqual({
      ok: false,
      reason: 'no web app URL configured',
    });
  });
});
