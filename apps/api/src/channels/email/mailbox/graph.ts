/**
 * A Microsoft 365 / Outlook mailbox as an Email channel inbox, on Microsoft
 * Graph with the account's own delegated token (`Mail.ReadWrite`,
 * `Mail.Send`).
 *
 * New mail: a Graph subscription on the Inbox posts each new message's id to
 * the API (`/v1/webhooks/email/microsoft`); the API then reads the inbox from
 * its stored receive time (sync.ts). A subscription lives under 7 days, so
 * the mailbox job renews it every day.
 */
import { htmlToText } from '../../../connectors/google/gmail-message';
import {
  addressOf,
  MailboxApiError,
  type MailboxApi,
  type MailboxArrival,
  type MailboxAttachment,
  type MailboxEmail,
  type MailboxPage,
  type MailboxThread,
  type OutgoingEmail,
  type OutgoingFile,
} from './types';

export const GRAPH = 'https://graph.microsoft.com/v1.0';
export type GraphFetch = (input: string, init: RequestInit) => Promise<Response>;

const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const BACKOFF_MS = [500, 1_500];
const MAX_RETRY_WAIT_MS = 5_000;
/** Graph takes a file up to 3 MB in one request; a larger one goes through an upload session. */
const INLINE_ATTACHMENT_BYTES = 3 * 1024 * 1024;
/** Upload session chunks: a multiple of 320 KiB, under Graph's 60 MiB. */
const UPLOAD_CHUNK_BYTES = 320 * 1024 * 10;
/** A mail subscription lives at most 10,080 minutes; Kortix asks for a day less. */
export const GRAPH_SUBSCRIPTION_TTL_MS = 6 * 24 * 60 * 60 * 1000;

const EMAIL_FIELDS =
  'id,conversationId,from,toRecipients,ccRecipients,bccRecipients,replyTo,subject,internetMessageId,body,receivedDateTime,webLink,isDraft';
const LIST_FIELDS = 'id,conversationId,from,subject,bodyPreview,receivedDateTime';
const ARRIVAL_FIELDS = 'id,conversationId,from,toRecipients,subject,receivedDateTime,isDraft,internetMessageHeaders';
const ATTACHMENTS = 'attachments($select=id,name,contentType,size,isInline)';

/** The Email channel's folder names as Graph's well-known folders. */
const FOLDERS: Record<string, string> = {
  inbox: 'inbox',
  sent: 'sentitems',
  spam: 'junkemail',
  trash: 'deleteditems',
  archive: 'archive',
};

interface GraphRecipient {
  emailAddress?: { name?: string; address?: string };
}

interface GraphMessage {
  id?: string;
  conversationId?: string;
  from?: GraphRecipient;
  toRecipients?: GraphRecipient[];
  ccRecipients?: GraphRecipient[];
  bccRecipients?: GraphRecipient[];
  replyTo?: GraphRecipient[];
  subject?: string | null;
  bodyPreview?: string;
  internetMessageId?: string;
  body?: { contentType?: string; content?: string };
  receivedDateTime?: string;
  webLink?: string;
  isDraft?: boolean;
  internetMessageHeaders?: Array<{ name?: string; value?: string }>;
  attachments?: Array<{ id?: string; name?: string; contentType?: string; size?: number; isInline?: boolean }>;
}

function recipient(r: GraphRecipient | undefined): string {
  const address = r?.emailAddress?.address?.trim() ?? '';
  const name = r?.emailAddress?.name?.trim() ?? '';
  if (!address) return name;
  return name && name.toLowerCase() !== address.toLowerCase() ? `${name} <${address}>` : address;
}

function recipients(list: GraphRecipient[] | undefined): string[] {
  return (list ?? []).map(recipient).filter(Boolean);
}

/** `a@b` or `Name <a@b>` → Graph's recipient. */
export function toRecipient(value: string): GraphRecipient {
  const match = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(value);
  if (match) return { emailAddress: { address: match[2]!.trim(), ...(match[1]!.trim() ? { name: match[1]!.trim() } : {}) } };
  return { emailAddress: { address: value.trim() } };
}

/** One Graph message as the channel's email. */
export function graphEmail(message: GraphMessage, mailbox: string): MailboxEmail {
  const from = recipient(message.from);
  const html = message.body?.contentType?.toLowerCase() === 'html' ? (message.body.content ?? '') : null;
  return {
    id: message.id ?? '',
    thread_id: message.conversationId ?? '',
    direction: addressOf(from) === mailbox ? 'outbound' : 'inbound',
    from,
    to: recipients(message.toRecipients),
    cc: recipients(message.ccRecipients),
    bcc: recipients(message.bccRecipients),
    reply_to: recipients(message.replyTo),
    subject: message.subject ?? null,
    message_id: message.internetMessageId ?? null,
    text: html !== null ? htmlToText(html) : (message.body?.content ?? ''),
    html: html || null,
    attachments: (message.attachments ?? [])
      .filter((a) => a.id && !a.isInline)
      .map((a) => ({ id: a.id!, filename: a.name ?? null, content_type: a.contentType ?? null, size: a.size ?? null })),
    received_at: message.receivedDateTime ?? '',
    web_url: message.webLink ?? null,
  };
}

/** Messages newest first → one row per conversation, in that order. */
function threadsOf(messages: GraphMessage[], limit: number): MailboxThread[] {
  const threads = new Map<string, MailboxThread>();
  for (const m of messages) {
    const id = m.conversationId;
    if (!id || threads.has(id)) continue;
    threads.set(id, {
      id,
      subject: m.subject ?? null,
      from: recipient(m.from) || null,
      snippet: m.bodyPreview ?? null,
      email_count: null,
      received_at: m.receivedDateTime ?? null,
      matched_email_id: m.id,
    });
    if (threads.size >= limit) break;
  }
  return [...threads.values()];
}

/** An OData string literal: one quote doubled. */
const odata = (value: string) => `'${value.replace(/'/g, "''")}'`;

function headerValue(message: GraphMessage, name: string): string | null {
  const lower = name.toLowerCase();
  return message.internetMessageHeaders?.find((h) => h.name?.toLowerCase() === lower)?.value ?? null;
}

async function errorFrom(response: Response): Promise<MailboxApiError> {
  const text = await response.text().catch(() => '');
  let message = text.slice(0, 600);
  let code: string | null = null;
  try {
    const parsed = JSON.parse(text) as { error?: { code?: string; message?: string } };
    if (parsed.error?.message) message = parsed.error.message;
    if (parsed.error?.code) code = parsed.error.code;
  } catch {
    // Not JSON.
  }
  return new MailboxApiError(response.status, `Microsoft Graph answered ${response.status}: ${message || 'no message'}`, code);
}

export class GraphMailbox implements MailboxApi {
  readonly provider = 'microsoft' as const;
  private readonly fetchImpl: GraphFetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly token: string,
    readonly address: string,
    options: { fetchImpl?: GraphFetch; sleep?: (ms: number) => Promise<void> } = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** One Graph request. Only `graph.microsoft.com` gets the token; 429 and 5xx retry twice. */
  private async request(method: string, pathOrUrl: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    const url = new URL(pathOrUrl.startsWith('https://') ? pathOrUrl : `${GRAPH}${pathOrUrl}`);
    if (url.protocol !== 'https:' || url.hostname !== 'graph.microsoft.com') {
      throw new MailboxApiError(400, `Kortix sends Graph requests only to https://graph.microsoft.com, not ${url.origin}`);
    }
    const init: RequestInit = {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    };
    for (let attempt = 0; ; attempt++) {
      const response = await this.fetchImpl(url.href, init);
      if (response.ok) return response;
      if (attempt < BACKOFF_MS.length && RETRY_STATUSES.has(response.status)) {
        const after = Number(response.headers.get('retry-after'));
        await response.body?.cancel().catch(() => {});
        await this.sleep(Number.isFinite(after) && after >= 0 ? Math.min(after * 1000, MAX_RETRY_WAIT_MS) : BACKOFF_MS[attempt]!);
        continue;
      }
      throw await errorFrom(response);
    }
  }

  private async json<T>(method: string, pathOrUrl: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
    const response = await this.request(method, pathOrUrl, body, headers);
    const text = await response.text();
    return (text ? JSON.parse(text) : null) as T;
  }

  async profile() {
    const me = await this.json<{ id?: string; mail?: string | null; userPrincipalName?: string; displayName?: string }>(
      'GET',
      '/me?$select=id,mail,userPrincipalName,displayName',
    );
    const address = (me?.mail || me?.userPrincipalName || '').trim().toLowerCase();
    if (!address || !me?.id) throw new MailboxApiError(502, 'Microsoft Graph did not name the mailbox');
    return { address, providerUserId: me.id, displayName: me.displayName?.trim() || null };
  }

  async getEmail(emailId: string): Promise<MailboxEmail> {
    const message = await this.json<GraphMessage>(
      'GET',
      `/me/messages/${encodeURIComponent(emailId)}?$select=${EMAIL_FIELDS}&$expand=${ATTACHMENTS}`,
    );
    return graphEmail(message, this.address);
  }

  async threadEmails(threadId: string, options: { limit: number; after: string | null }): Promise<MailboxPage<MailboxEmail>> {
    const filter = encodeURIComponent(`conversationId eq ${odata(threadId)}`);
    const page = await this.json<{ value?: GraphMessage[] }>(
      'GET',
      `/me/messages?$filter=${filter}&$select=${EMAIL_FIELDS}&$expand=${ATTACHMENTS}&$top=100`,
    );
    const all = (page?.value ?? [])
      .map((m) => graphEmail(m, this.address))
      .sort((a, b) => a.received_at.localeCompare(b.received_at));
    const start = options.after ? all.findIndex((e) => e.id === options.after) + 1 : 0;
    const data = all.slice(start, start + options.limit);
    const hasMore = start + options.limit < all.length;
    return { data, has_more: hasMore, next_cursor: hasMore ? (data[data.length - 1]?.id ?? null) : null };
  }

  async listThreads(options: { folders: string[]; limit: number; after: string | null }): Promise<MailboxPage<MailboxThread>> {
    const folders = options.folders.map((f) => FOLDERS[f]).filter((f): f is string => Boolean(f));
    const query = `$top=${Math.min(options.limit * 3, 100)}&$orderby=receivedDateTime desc&$select=${LIST_FIELDS}`;
    if (options.after || folders.length <= 1) {
      const page = await this.json<{ value?: GraphMessage[]; '@odata.nextLink'?: string }>(
        'GET',
        options.after ?? `/me/mailFolders/${folders[0] ?? 'inbox'}/messages?${query}`,
      );
      const next = page?.['@odata.nextLink'] ?? null;
      return { data: threadsOf(page?.value ?? [], options.limit), has_more: Boolean(next), next_cursor: next };
    }
    // Several folders: the newest of each, merged. No next page across folders.
    const pages = await Promise.all(
      folders.map((f) => this.json<{ value?: GraphMessage[] }>('GET', `/me/mailFolders/${f}/messages?${query}`)),
    );
    const merged = pages
      .flatMap((p) => p?.value ?? [])
      .sort((a, b) => (b.receivedDateTime ?? '').localeCompare(a.receivedDateTime ?? ''));
    return { data: threadsOf(merged, options.limit), has_more: false, next_cursor: null };
  }

  async search(options: { query: string; from: string | null; startDate: string | null; limit: number }): Promise<MailboxPage<MailboxThread>> {
    const terms = [options.query.replace(/"/g, ' ').trim()];
    if (options.from) terms.push(...options.from.split(',').map((f) => f.trim()).filter(Boolean).map((f) => `from:${f}`));
    if (options.startDate) terms.push(`received>=${options.startDate}`);
    const search = encodeURIComponent(`"${terms.filter(Boolean).join(' ')}"`);
    const page = await this.json<{ value?: GraphMessage[] }>(
      'GET',
      `/me/messages?$search=${search}&$top=${Math.min(options.limit * 3, 250)}&$select=${LIST_FIELDS}`,
    );
    return { data: threadsOf(page?.value ?? [], options.limit), has_more: false, next_cursor: null };
  }

  private async addAttachments(messageId: string, files: OutgoingFile[]): Promise<void> {
    for (const file of files) {
      if (file.data.byteLength <= INLINE_ATTACHMENT_BYTES) {
        await this.request('POST', `/me/messages/${encodeURIComponent(messageId)}/attachments`, {
          '@odata.type': '#microsoft.graph.fileAttachment',
          name: file.filename,
          contentType: file.contentType,
          contentBytes: Buffer.from(file.data).toString('base64'),
        });
        continue;
      }
      const session = await this.json<{ uploadUrl?: string }>(
        'POST',
        `/me/messages/${encodeURIComponent(messageId)}/attachments/createUploadSession`,
        { AttachmentItem: { attachmentType: 'file', name: file.filename, size: file.data.byteLength, contentType: file.contentType } },
      );
      if (!session?.uploadUrl) throw new MailboxApiError(502, 'Microsoft Graph did not open an upload session');
      // The upload URL carries its own authorization: no bearer token goes with it.
      for (let start = 0; start < file.data.byteLength; start += UPLOAD_CHUNK_BYTES) {
        const chunk = file.data.subarray(start, Math.min(start + UPLOAD_CHUNK_BYTES, file.data.byteLength));
        const response = await this.fetchImpl(session.uploadUrl, {
          method: 'PUT',
          headers: {
            'Content-Length': String(chunk.byteLength),
            'Content-Range': `bytes ${start}-${start + chunk.byteLength - 1}/${file.data.byteLength}`,
          },
          body: chunk as BodyInit,
        });
        if (!response.ok) throw await errorFrom(response);
        await response.body?.cancel().catch(() => {});
      }
    }
  }

  private body(email: OutgoingEmail) {
    return email.html
      ? { contentType: 'HTML', content: email.html }
      : { contentType: 'Text', content: email.text ?? '' };
  }

  async send(email: OutgoingEmail) {
    const draft = await this.json<GraphMessage>('POST', '/me/messages', {
      subject: email.subject,
      body: this.body(email),
      toRecipients: email.to.map(toRecipient),
      ccRecipients: email.cc.map(toRecipient),
      bccRecipients: email.bcc.map(toRecipient),
    });
    if (!draft?.id) throw new MailboxApiError(502, 'Microsoft Graph did not create the draft');
    await this.addAttachments(draft.id, email.attachments);
    await this.request('POST', `/me/messages/${encodeURIComponent(draft.id)}/send`);
    return { id: null, thread_id: draft.conversationId ?? '' };
  }

  /**
   * Reply in the email's conversation. Graph addresses it (the sender, or
   * Reply-To) and quotes the original below the agent's text, as Outlook does.
   */
  async reply(emailId: string, email: OutgoingEmail) {
    const html = email.html ?? (email.text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r?\n/g, '<br>');
    const message: Record<string, unknown> = {};
    if (email.cc.length) message.ccRecipients = email.cc.map(toRecipient);
    if (email.bcc.length) message.bccRecipients = email.bcc.map(toRecipient);
    if (email.subject) message.subject = email.subject;
    const draft = await this.json<GraphMessage>('POST', `/me/messages/${encodeURIComponent(emailId)}/createReply`, {
      comment: html,
      ...(Object.keys(message).length ? { message } : {}),
    });
    if (!draft?.id) throw new MailboxApiError(502, 'Microsoft Graph did not create the reply');
    await this.addAttachments(draft.id, email.attachments);
    await this.request('POST', `/me/messages/${encodeURIComponent(draft.id)}/send`);
    return { id: null, thread_id: draft.conversationId ?? '' };
  }

  async attachment(emailId: string, attachmentId: string): Promise<MailboxAttachment & { data: Uint8Array }> {
    const path = `/me/messages/${encodeURIComponent(emailId)}/attachments/${encodeURIComponent(attachmentId)}`;
    const meta = await this.json<{ id?: string; name?: string; contentType?: string; size?: number }>(
      'GET',
      `${path}?$select=id,name,contentType,size`,
    );
    const raw = await this.request('GET', `${path}/$value`);
    const data = new Uint8Array(await raw.arrayBuffer());
    return {
      id: meta?.id ?? attachmentId,
      filename: meta?.name ?? null,
      content_type: meta?.contentType ?? 'application/octet-stream',
      size: data.byteLength,
      data,
    };
  }

  // ─── New mail (sync.ts) ───────────────────────────────────────────────────

  /**
   * Inbox messages received at or after `since`, oldest first, and the
   * newest receive time among them. Reads at most `maxPages` pages of 50.
   */
  async inboxSince(since: string, maxPages = 10): Promise<{ arrivals: MailboxArrival[]; newest: string | null }> {
    const filter = encodeURIComponent(`receivedDateTime ge ${since}`);
    let url: string | null =
      `/me/mailFolders/inbox/messages?$filter=${filter}&$orderby=receivedDateTime asc&$top=50&$select=${ARRIVAL_FIELDS}`;
    const arrivals: MailboxArrival[] = [];
    let newest: string | null = null;
    for (let page = 0; url && page < maxPages; page++) {
      const answer: { value?: GraphMessage[]; '@odata.nextLink'?: string } | null = await this.json('GET', url);
      for (const m of answer?.value ?? []) {
        if (!m.id) continue;
        const from = recipient(m.from);
        arrivals.push({
          id: m.id,
          threadId: m.conversationId ?? m.id,
          from,
          to: recipients(m.toRecipients),
          subject: m.subject ?? null,
          receivedAt: m.receivedDateTime ?? new Date().toISOString(),
          headers: { autoSubmitted: headerValue(m, 'Auto-Submitted'), precedence: headerValue(m, 'Precedence') },
          skip: m.isDraft === true || addressOf(from) === this.address,
        });
        if (m.receivedDateTime && (!newest || m.receivedDateTime > newest)) newest = m.receivedDateTime;
      }
      url = answer?.['@odata.nextLink'] ?? null;
    }
    return { arrivals, newest };
  }

  /** Subscribe `notificationUrl` to new Inbox messages. Graph validates the URL before it answers. */
  async subscribe(notificationUrl: string, clientState: string, now = Date.now()): Promise<{ id: string; expiresAt: string }> {
    const created = await this.json<{ id?: string; expirationDateTime?: string }>('POST', '/subscriptions', {
      changeType: 'created',
      notificationUrl,
      resource: "me/mailFolders('Inbox')/messages",
      expirationDateTime: new Date(now + GRAPH_SUBSCRIPTION_TTL_MS).toISOString(),
      clientState,
    });
    if (!created?.id) throw new MailboxApiError(502, 'Microsoft Graph did not create the subscription');
    return { id: created.id, expiresAt: created.expirationDateTime ?? new Date(now + GRAPH_SUBSCRIPTION_TTL_MS).toISOString() };
  }

  async renew(subscriptionId: string, now = Date.now()): Promise<string> {
    const renewed = await this.json<{ expirationDateTime?: string }>('PATCH', `/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      expirationDateTime: new Date(now + GRAPH_SUBSCRIPTION_TTL_MS).toISOString(),
    });
    return renewed?.expirationDateTime ?? new Date(now + GRAPH_SUBSCRIPTION_TTL_MS).toISOString();
  }

  async unsubscribe(subscriptionId: string): Promise<void> {
    try {
      await this.request('DELETE', `/subscriptions/${encodeURIComponent(subscriptionId)}`);
    } catch (err) {
      if (err instanceof MailboxApiError && err.status === 404) return;
      throw err;
    }
  }
}
