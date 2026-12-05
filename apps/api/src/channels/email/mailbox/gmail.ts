/**
 * A Gmail (Google Workspace) mailbox as an Email channel inbox, on the Gmail
 * REST API with the account's own token (`gmail.modify`).
 *
 * New mail: `users.watch` publishes to Kortix's Pub/Sub topic, whose push
 * subscription calls the API; the API then reads `history.list` from the
 * inbox's stored history id (sync.ts). The push carries no mail, only the
 * address and a history id.
 */
import { createGoogleClient, GoogleApiError, type GoogleClient, type GoogleFetch } from '../../../connectors/google/client';
import {
  attachmentList,
  decodeBase64Url,
  header,
  messageHtml,
  messageText,
  messageUrl,
  timestamp,
  type GmailMessage,
  type GmailPart,
} from '../../../connectors/google/gmail-message';
import { rawMessage } from '../../../connectors/google/gmail-mime';
import { mapLimit } from '../../../connectors/google/tool';
import {
  addressOf,
  MailboxApiError,
  replySubject,
  type MailboxApi,
  type MailboxArrival,
  type MailboxEmail,
  type MailboxPage,
  type MailboxThread,
  type OutgoingEmail,
} from './types';

const G = 'https://gmail.googleapis.com/gmail/v1/users/me';
const USERINFO = 'https://openidconnect.googleapis.com/v1/userinfo';
const DETAIL_CONCURRENCY = 8;
const ARRIVAL_HEADERS = ['From', 'To', 'Subject', 'Auto-Submitted', 'Precedence'];
const LIST_HEADERS = ['From', 'Subject'];

/** The Email channel's folder names as Gmail search terms. */
const FOLDER_QUERY: Record<string, string> = {
  inbox: 'in:inbox',
  sent: 'in:sent',
  spam: 'in:spam',
  trash: 'in:trash',
  archive: '(-in:inbox -in:sent -in:spam -in:trash -in:drafts)',
};

/** Addresses of a header: `a@b, "Name, X" <c@d>` → each one as written. */
export function splitAddresses(value: string): string[] {
  const out: string[] = [];
  let current = '';
  let quoted = false;
  let angle = false;
  for (const ch of value) {
    if (ch === '"') quoted = !quoted;
    else if (ch === '<') angle = true;
    else if (ch === '>') angle = false;
    if (ch === ',' && !quoted && !angle) {
      if (current.trim()) out.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function gmailError(err: unknown): never {
  if (err instanceof GoogleApiError) throw new MailboxApiError(err.status, err.message, err.reason);
  throw err;
}

/** One Gmail message as the channel's email. Attachments are named by their part id: Gmail's attachment ids change per read. */
export function gmailEmail(message: GmailMessage, mailbox: string): MailboxEmail {
  const payload = message.payload;
  const from = header(payload, 'From');
  const labels = message.labelIds ?? [];
  const outbound = labels.includes('SENT') || addressOf(from) === mailbox;
  return {
    id: message.id ?? '',
    thread_id: message.threadId ?? '',
    direction: outbound ? 'outbound' : 'inbound',
    from,
    to: splitAddresses(header(payload, 'To')),
    cc: splitAddresses(header(payload, 'Cc')),
    bcc: splitAddresses(header(payload, 'Bcc')),
    reply_to: splitAddresses(header(payload, 'Reply-To')),
    subject: header(payload, 'Subject') || null,
    message_id: header(payload, 'Message-ID') || header(payload, 'Message-Id') || null,
    text: messageText(payload),
    html: messageHtml(payload) || null,
    attachments: attachmentList(payload).map((a) => ({
      id: a.partId ?? a.attachmentId,
      filename: a.filename || null,
      content_type: a.mimeType,
      size: a.size,
    })),
    received_at: timestamp(message.internalDate),
    web_url: message.id ? messageUrl(message.id) : null,
  };
}

function findPart(part: GmailPart | undefined, attachmentId: string): GmailPart | null {
  if (!part) return null;
  if (part.body?.attachmentId && (part.partId === attachmentId || part.body.attachmentId === attachmentId)) return part;
  for (const child of part.parts ?? []) {
    const found = findPart(child, attachmentId);
    if (found) return found;
  }
  return null;
}

function threadSummary(thread: { id?: string; snippet?: string; messages?: GmailMessage[] }): MailboxThread {
  const messages = thread.messages ?? [];
  const first = messages[0];
  const last = messages[messages.length - 1];
  return {
    id: thread.id ?? '',
    subject: header(first?.payload, 'Subject') || null,
    from: header(last?.payload, 'From') || null,
    snippet: last?.snippet ?? thread.snippet ?? null,
    email_count: messages.length || null,
    received_at: timestamp(last?.internalDate) || null,
  };
}

export class GmailMailbox implements MailboxApi {
  readonly provider = 'gmail' as const;
  readonly client: GoogleClient;

  constructor(
    token: string,
    /** The mailbox address, lower case: decides which emails are outbound. */
    readonly address: string,
    fetchImpl?: GoogleFetch,
  ) {
    this.client = createGoogleClient({ token, ...(fetchImpl ? { fetchImpl } : {}) });
  }

  async profile() {
    const profile = await this.client.json<{ emailAddress?: string }>({ url: `${G}/profile` }).catch(gmailError);
    const address = (profile?.emailAddress ?? '').trim().toLowerCase();
    if (!address) throw new MailboxApiError(502, 'Gmail did not name the mailbox address');
    const info = await this.client.json<{ name?: string }>({ url: USERINFO }).catch(() => null);
    return { address, providerUserId: null, displayName: info?.name?.trim() || null };
  }

  /** The mailbox's current history id: new mail after it is new. */
  async historyId(): Promise<string> {
    const profile = await this.client.json<{ historyId?: string }>({ url: `${G}/profile` }).catch(gmailError);
    if (!profile?.historyId) throw new MailboxApiError(502, 'Gmail did not answer a history id');
    return profile.historyId;
  }

  async getEmail(emailId: string): Promise<MailboxEmail> {
    const message = await this.client
      .json<GmailMessage>({ url: `${G}/messages/${encodeURIComponent(emailId)}`, query: { format: 'full' } })
      .catch(gmailError);
    return gmailEmail(message, this.address);
  }

  async threadEmails(threadId: string, options: { limit: number; after: string | null }): Promise<MailboxPage<MailboxEmail>> {
    const thread = await this.client
      .json<{ messages?: GmailMessage[] }>({ url: `${G}/threads/${encodeURIComponent(threadId)}`, query: { format: 'full' } })
      .catch(gmailError);
    const all = (thread?.messages ?? []).map((m) => gmailEmail(m, this.address));
    const start = options.after ? all.findIndex((e) => e.id === options.after) + 1 : 0;
    const data = all.slice(start, start + options.limit);
    const hasMore = start + options.limit < all.length;
    return { data, has_more: hasMore, next_cursor: hasMore ? (data[data.length - 1]?.id ?? null) : null };
  }

  private async threadsFor(ids: string[]): Promise<MailboxThread[]> {
    return mapLimit(ids, DETAIL_CONCURRENCY, async (id) =>
      threadSummary(
        await this.client
          .json<{ id?: string; snippet?: string; messages?: GmailMessage[] }>({
            url: `${G}/threads/${encodeURIComponent(id)}`,
            query: { format: 'metadata', metadataHeaders: LIST_HEADERS },
          })
          .catch(gmailError),
      ),
    );
  }

  async listThreads(options: { folders: string[]; limit: number; after: string | null }): Promise<MailboxPage<MailboxThread>> {
    const terms = options.folders.map((f) => FOLDER_QUERY[f]).filter((t): t is string => Boolean(t));
    const q = terms.length > 1 ? `{${terms.join(' ')}}` : (terms[0] ?? 'in:inbox');
    const page = await this.client
      .json<{ threads?: Array<{ id: string }>; nextPageToken?: string }>({
        url: `${G}/threads`,
        query: {
          q,
          maxResults: options.limit,
          pageToken: options.after ?? undefined,
          includeSpamTrash: options.folders.some((f) => f === 'spam' || f === 'trash'),
        },
      })
      .catch(gmailError);
    const data = await this.threadsFor((page?.threads ?? []).map((t) => t.id));
    return { data, has_more: Boolean(page?.nextPageToken), next_cursor: page?.nextPageToken ?? null };
  }

  async search(options: { query: string; from: string | null; startDate: string | null; limit: number }): Promise<MailboxPage<MailboxThread>> {
    const terms = [options.query.trim()];
    if (options.from) terms.push(...options.from.split(',').map((f) => `from:${f.trim()}`).filter((t) => t !== 'from:'));
    if (options.startDate) terms.push(`after:${options.startDate.replace(/-/g, '/')}`);
    const page = await this.client
      .json<{ messages?: Array<{ id: string; threadId: string }> }>({
        url: `${G}/messages`,
        query: { q: terms.filter(Boolean).join(' '), maxResults: options.limit },
      })
      .catch(gmailError);
    const matched = new Map<string, string>();
    for (const m of page?.messages ?? []) if (!matched.has(m.threadId)) matched.set(m.threadId, m.id);
    const threads = await this.threadsFor([...matched.keys()]);
    return {
      data: threads.map((t) => ({ ...t, matched_email_id: matched.get(t.id)! })),
      has_more: false,
      next_cursor: null,
    };
  }

  private async sendRaw(raw: string, threadId?: string) {
    const sent = await this.client
      .json<{ id?: string; threadId?: string }>({
        method: 'POST',
        url: `${G}/messages/send`,
        body: { raw, ...(threadId ? { threadId } : {}) },
      })
      .catch(gmailError);
    return { id: sent?.id ?? null, thread_id: sent?.threadId ?? threadId ?? '' };
  }

  async send(email: OutgoingEmail, from: { address: string; name: string | null }) {
    return this.sendRaw(
      rawMessage({
        from: from.name ? `${from.name} <${from.address}>` : from.address,
        to: email.to,
        cc: email.cc,
        bcc: email.bcc,
        subject: email.subject,
        body: email.html ?? email.text ?? '',
        isHtml: Boolean(email.html),
        attachments: email.attachments.map((f) => ({ filename: f.filename, mimeType: f.contentType, data: f.data })),
      }),
    );
  }

  /**
   * Reply in the email's thread: to its Reply-To or sender (to its recipients
   * when the mailbox sent it), with the threading headers mail clients read.
   */
  async reply(emailId: string, email: OutgoingEmail, from: { address: string; name: string | null }) {
    const original = await this.client
      .json<GmailMessage>({
        url: `${G}/messages/${encodeURIComponent(emailId)}`,
        query: { format: 'metadata', metadataHeaders: ['Subject', 'From', 'To', 'Reply-To', 'Message-ID', 'References'] },
      })
      .catch(gmailError);
    const payload = original.payload;
    const sender = header(payload, 'From');
    const outbound = (original.labelIds ?? []).includes('SENT') || addressOf(sender) === this.address;
    const to = outbound ? splitAddresses(header(payload, 'To')) : splitAddresses(header(payload, 'Reply-To') || sender);
    const messageId = header(payload, 'Message-ID') || header(payload, 'Message-Id');
    const references = [header(payload, 'References'), messageId].filter(Boolean).join(' ').trim();
    return this.sendRaw(
      rawMessage({
        from: from.name ? `${from.name} <${from.address}>` : from.address,
        to,
        cc: email.cc,
        bcc: email.bcc,
        subject: email.subject || replySubject(header(payload, 'Subject') || null),
        body: email.html ?? email.text ?? '',
        isHtml: Boolean(email.html),
        attachments: email.attachments.map((f) => ({ filename: f.filename, mimeType: f.contentType, data: f.data })),
        ...(messageId ? { inReplyTo: messageId } : {}),
        ...(references ? { references } : {}),
      }),
      original.threadId,
    );
  }

  async attachment(emailId: string, attachmentId: string) {
    const message = await this.client
      .json<GmailMessage>({ url: `${G}/messages/${encodeURIComponent(emailId)}`, query: { format: 'full' } })
      .catch(gmailError);
    const part = findPart(message.payload, attachmentId);
    if (!part?.body?.attachmentId) throw new MailboxApiError(404, 'Attachment not found');
    const body = await this.client
      .json<{ data?: string; size?: number }>({
        url: `${G}/messages/${encodeURIComponent(emailId)}/attachments/${encodeURIComponent(part.body.attachmentId)}`,
      })
      .catch(gmailError);
    const data = body?.data ? decodeBase64Url(body.data) : new Uint8Array();
    return {
      id: attachmentId,
      filename: part.filename || null,
      content_type: part.mimeType ?? 'application/octet-stream',
      size: data.byteLength,
      data,
    };
  }

  // ─── New mail (sync.ts) ───────────────────────────────────────────────────

  /** Ask Gmail to publish inbox changes to `topic`. */
  async watch(topic: string): Promise<{ historyId: string; expiration: string }> {
    const answer = await this.client
      .json<{ historyId?: string; expiration?: string }>({
        method: 'POST',
        url: `${G}/watch`,
        body: { topicName: topic, labelIds: ['INBOX'], labelFilterBehavior: 'INCLUDE' },
      })
      .catch(gmailError);
    if (!answer?.historyId || !answer.expiration) throw new MailboxApiError(502, 'Gmail did not confirm the watch');
    return { historyId: answer.historyId, expiration: new Date(Number(answer.expiration)).toISOString() };
  }

  async stopWatch(): Promise<void> {
    await this.client.json({ method: 'POST', url: `${G}/stop` }).catch(gmailError);
  }

  /**
   * The ids of messages added to the inbox after `startHistoryId`, and the
   * history id to start from next time. Null: the history id is too old
   * (Gmail keeps about a week), so the caller starts over.
   */
  async inboxAdditions(startHistoryId: string, maxPages = 10): Promise<{ ids: string[]; historyId: string } | null> {
    const ids: string[] = [];
    let historyId = startHistoryId;
    let pageToken: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      let answer: {
        history?: Array<{ messagesAdded?: Array<{ message?: { id?: string; labelIds?: string[] } }> }>;
        historyId?: string;
        nextPageToken?: string;
      };
      try {
        answer = await this.client.json({
          url: `${G}/history`,
          query: { startHistoryId, historyTypes: 'messageAdded', labelId: 'INBOX', maxResults: 500, pageToken },
        });
      } catch (err) {
        if (err instanceof GoogleApiError && err.status === 404) return null;
        gmailError(err);
      }
      for (const entry of answer?.history ?? []) {
        for (const added of entry.messagesAdded ?? []) {
          const id = added.message?.id;
          if (id && !ids.includes(id)) ids.push(id);
        }
      }
      if (answer?.historyId) historyId = answer.historyId;
      pageToken = answer?.nextPageToken;
      if (!pageToken) break;
    }
    return { ids, historyId };
  }

  /** Inbox messages of the last day: the catch-up when the history id expired. */
  async recentInbox(): Promise<string[]> {
    const page = await this.client
      .json<{ messages?: Array<{ id: string }> }>({ url: `${G}/messages`, query: { q: 'in:inbox newer_than:1d', maxResults: 100 } })
      .catch(gmailError);
    return (page?.messages ?? []).map((m) => m.id);
  }

  /** The headers a sync stores for one new message. */
  async arrival(id: string): Promise<MailboxArrival | null> {
    let message: GmailMessage;
    try {
      message = await this.client.json<GmailMessage>({
        url: `${G}/messages/${encodeURIComponent(id)}`,
        query: { format: 'metadata', metadataHeaders: ARRIVAL_HEADERS },
      });
    } catch (err) {
      // Deleted between the history and this read.
      if (err instanceof GoogleApiError && err.status === 404) return null;
      gmailError(err);
    }
    const payload = message.payload;
    const labels = message.labelIds ?? [];
    const from = header(payload, 'From');
    return {
      id,
      threadId: message.threadId ?? id,
      from,
      to: splitAddresses(header(payload, 'To')),
      subject: header(payload, 'Subject') || null,
      receivedAt: timestamp(message.internalDate) || new Date().toISOString(),
      headers: { autoSubmitted: header(payload, 'Auto-Submitted') || null, precedence: header(payload, 'Precedence') || null },
      skip:
        !labels.includes('INBOX') ||
        labels.some((l) => l === 'SENT' || l === 'DRAFT' || l === 'SPAM' || l === 'TRASH') ||
        addressOf(from) === this.address,
    };
  }
}
