/**
 * A company mailbox as an inbox of the Email channel: a Gmail (Google
 * Workspace) or Microsoft 365 (Outlook) account the person signed in to. The
 * channel is the same as on a Resend inbox: an account of `kortix_email`,
 * sessions per thread, the same agent actions. Only the provider behind the
 * account differs.
 */

/** Where an inbox lives. `resend` is every inbox from before mailboxes. */
export type EmailInboxProvider = 'resend' | 'gmail' | 'microsoft';
export type MailboxProvider = Exclude<EmailInboxProvider, 'resend'>;

export const MAILBOX_PROVIDERS: readonly MailboxProvider[] = ['gmail', 'microsoft'];

export function isMailboxProvider(value: unknown): value is MailboxProvider {
  return value === 'gmail' || value === 'microsoft';
}

/** The account a sign-in authorized. */
export interface MailboxProfile {
  /** The mailbox address, lower case. */
  address: string;
  /** The provider's stable id of the account (Graph user id); null when the address is the id (Gmail). */
  providerUserId: string | null;
  displayName: string | null;
}

/** One received or sent email, in the shape every Email channel action answers with. */
export interface MailboxEmail {
  id: string;
  thread_id: string;
  direction: 'inbound' | 'outbound';
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  reply_to: string[];
  subject: string | null;
  /** The RFC 5322 Message-ID. */
  message_id: string | null;
  text: string;
  html: string | null;
  attachments: MailboxAttachment[];
  received_at: string;
  /** Link to the email in Gmail or Outlook. */
  web_url: string | null;
}

export interface MailboxAttachment {
  id: string;
  filename: string | null;
  content_type: string | null;
  size: number | null;
}

/** One thread as a list shows it. */
export interface MailboxThread {
  id: string;
  subject: string | null;
  from: string | null;
  snippet: string | null;
  email_count: number | null;
  received_at: string | null;
  /** The email the search matched, in a search result. */
  matched_email_id?: string;
}

export interface MailboxPage<T> {
  data: T[];
  has_more: boolean;
  /** Pass as `after` for the next page. */
  next_cursor: string | null;
}

/** A file for an outgoing email. */
export interface OutgoingFile {
  filename: string;
  contentType: string;
  data: Uint8Array;
}

export interface OutgoingEmail {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string | null;
  html: string | null;
  attachments: OutgoingFile[];
}

export interface SentEmail {
  /** The sent email's id. Graph moves a sent draft to Sent Items under a new id: null there. */
  id: string | null;
  thread_id: string;
}

/**
 * New-mail headers that tell an automatic or bulk message (RFC 3834
 * `Auto-Submitted`, `Precedence`): a mailbox never starts a session for one,
 * so an out-of-office reply cannot loop with the agent's own reply.
 */
export interface InboundHeaders {
  autoSubmitted: string | null;
  precedence: string | null;
}

/** A new email a sync found: enough to store the event and gate the sender. */
export interface MailboxArrival {
  id: string;
  threadId: string;
  from: string;
  to: string[];
  subject: string | null;
  receivedAt: string;
  headers: InboundHeaders;
  /** Sent by the mailbox itself, a draft, or outside the inbox. */
  skip: boolean;
}

export interface MailboxListOptions {
  folders: string[];
  limit: number;
  after: string | null;
}

export interface MailboxSearchOptions {
  query: string;
  from: string | null;
  startDate: string | null;
  limit: number;
}

/** What the Email channel needs of a mailbox provider. */
export interface MailboxApi {
  readonly provider: MailboxProvider;
  profile(): Promise<MailboxProfile>;
  getEmail(emailId: string): Promise<MailboxEmail>;
  threadEmails(threadId: string, options: { limit: number; after: string | null }): Promise<MailboxPage<MailboxEmail>>;
  listThreads(options: MailboxListOptions): Promise<MailboxPage<MailboxThread>>;
  search(options: MailboxSearchOptions): Promise<MailboxPage<MailboxThread>>;
  send(email: OutgoingEmail, from: { address: string; name: string | null }): Promise<SentEmail>;
  reply(emailId: string, email: OutgoingEmail, from: { address: string; name: string | null }): Promise<SentEmail>;
  attachment(emailId: string, attachmentId: string): Promise<MailboxAttachment & { data: Uint8Array }>;
}

/** True when a message is automatic or bulk mail (see {@link InboundHeaders}). */
export function isAutomaticMail(headers: InboundHeaders): boolean {
  const auto = headers.autoSubmitted?.trim().toLowerCase();
  if (auto && auto !== 'no') return true;
  const precedence = headers.precedence?.trim().toLowerCase();
  return precedence === 'bulk' || precedence === 'junk' || precedence === 'list';
}

/** `Name <a@b.c>` or `a@b.c` → `a@b.c`, lower case; '' when there is no address. */
export function addressOf(value: string | null | undefined): string {
  const raw = (value ?? '').trim();
  const angle = /<([^>]+)>/.exec(raw);
  return (angle ? angle[1]! : raw).trim().toLowerCase();
}

/** Subject of a reply: `Re: ` once. */
export function replySubject(subject: string | null): string {
  const base = (subject ?? '').trim();
  return /^re:/i.test(base) ? base : `Re: ${base}`.trim();
}

export class MailboxApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = 'MailboxApiError';
  }
}
