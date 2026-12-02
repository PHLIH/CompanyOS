/**
 * The Documenso API v2 calls self-serve DPA signing needs (`dpa.ts`), and
 * nothing else. Documenso is the e-signature service the Kortix team uses for
 * contracts; the DPA is one of its templates.
 *
 * - Auth: the team API token, raw, in `Authorization` (no `Bearer`).
 * - Base: `${DOCUMENSO_URL}/api/v2`. A recipient signs at
 *   `${DOCUMENSO_URL}/sign/<token>`.
 * - Every request body is built from the keys below. Nothing a client sends
 *   is spread into a call (learning 2026-12-02T163638Z).
 *
 * Reference: https://app.documenso.com/api/v2/openapi.json (checked
 * 2026-12-02): `GET /envelope/{id}`, `POST /envelope/use`,
 * `POST /envelope/cancel`, `POST /envelope/delete`,
 * `GET /envelope/item/{id}/download?version=signed`.
 */
import { config } from '../config';

/** One Documenso call may take this long before it fails. */
export const DOCUMENSO_TIMEOUT_MS = 10_000;

export type DocumensoEnvelopeStatus = 'DRAFT' | 'PENDING' | 'COMPLETED' | 'REJECTED' | 'CANCELLED';

export interface DocumensoRecipient {
  id: number;
  email: string;
  name: string;
  token: string;
  role: string;
  signingOrder: number | null;
  signingStatus: string;
  signedAt: string | null;
}

export interface DocumensoField {
  id: number;
  recipientId: number;
  type: string;
  fieldMeta: { label?: string; placeholder?: string } | null;
}

export interface DocumensoEnvelope {
  id: string;
  type: string;
  status: DocumensoEnvelopeStatus;
  externalId: string | null;
  title: string;
  completedAt: string | null;
  recipients: DocumensoRecipient[];
  fields: DocumensoField[];
  envelopeItems: Array<{ id: string; order: number; title: string }>;
}

export interface UseTemplateInput {
  templateId: string;
  externalId: string;
  recipient: { id: number; email: string; name: string };
  /** Text fields of the template to fill, by field id. */
  prefill: Array<{ id: number; value: string }>;
  /** Where Documenso sends the signer after the last signature. */
  redirectUrl: string;
}

export interface UseTemplateResult {
  envelopeId: string;
  /** The signing link of the recipient named in the input. */
  signingUrl: string;
}

export interface DocumensoClient {
  /** The envelope, or null when Documenso has none with this id (404). */
  getEnvelope(envelopeId: string): Promise<DocumensoEnvelope | null>;
  /** A document from the template, sent without email: the caller hands the link to the signer. */
  useTemplate(input: UseTemplateInput): Promise<UseTemplateResult>;
  cancelEnvelope(envelopeId: string, reason: string): Promise<void>;
  deleteEnvelope(envelopeId: string): Promise<void>;
  /** The executed PDF (signatures and audit trail) of one envelope item. */
  downloadSigned(envelopeItemId: string): Promise<Response>;
  signingUrl(token: string): string;
}

export class DocumensoError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
    this.name = 'DocumensoError';
  }
}

interface DocumensoSettings {
  baseUrl: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
}

export function createDocumensoClient(settings: DocumensoSettings): DocumensoClient {
  const base = settings.baseUrl.replace(/\/+$/, '');
  const api = `${base}/api/v2`;
  const doFetch = settings.fetchImpl ?? fetch;

  async function call(path: string, init: RequestInit & { allow404?: boolean } = {}): Promise<Response | null> {
    let response: Response;
    try {
      response = await doFetch(`${api}${path}`, {
        ...init,
        headers: { Authorization: settings.apiKey, ...(init.headers ?? {}) },
        signal: AbortSignal.timeout(DOCUMENSO_TIMEOUT_MS),
      });
    } catch (err) {
      throw new DocumensoError(`Documenso ${path.split('?')[0]} failed: ${(err as Error).name}`, null);
    }
    if (init.allow404 && response.status === 404) return null;
    if (!response.ok) {
      // The body can echo recipient data; keep the status only.
      throw new DocumensoError(`Documenso ${path.split('?')[0]} answered ${response.status}`, response.status);
    }
    return response;
  }

  async function postJson(path: string, body: Record<string, unknown>): Promise<Response> {
    return (await call(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }))!;
  }

  return {
    async getEnvelope(envelopeId) {
      const response = await call(`/envelope/${encodeURIComponent(envelopeId)}`, { allow404: true });
      if (!response) return null;
      return parseEnvelope(await response.json());
    },

    async useTemplate(input) {
      const payload = {
        envelopeId: input.templateId,
        externalId: input.externalId,
        recipients: [{ id: input.recipient.id, email: input.recipient.email, name: input.recipient.name }],
        prefillFields: input.prefill.map((field) => ({ id: field.id, type: 'text', value: field.value })),
        distributeDocument: true,
        override: { distributionMethod: 'NONE', redirectUrl: input.redirectUrl },
      };
      const form = new FormData();
      form.append('payload', JSON.stringify(payload));
      const response = (await call('/envelope/use', { method: 'POST', body: form }))!;
      const body = (await response.json()) as {
        id?: unknown;
        recipients?: Array<{ id?: unknown; email?: unknown; signingUrl?: unknown; token?: unknown }>;
      };
      const envelopeId = typeof body.id === 'string' ? body.id : '';
      const mine = (body.recipients ?? []).find(
        (r) => r.id === input.recipient.id || (typeof r.email === 'string' && sameEmail(r.email, input.recipient.email)),
      );
      const signingUrl =
        typeof mine?.signingUrl === 'string'
          ? mine.signingUrl
          : typeof mine?.token === 'string'
            ? `${base}/sign/${mine.token}`
            : '';
      if (!envelopeId || !signingUrl) {
        throw new DocumensoError('Documenso /envelope/use returned no envelope or signing link', response.status);
      }
      return { envelopeId, signingUrl };
    },

    async cancelEnvelope(envelopeId, reason) {
      await postJson('/envelope/cancel', { envelopeId, reason });
    },

    async deleteEnvelope(envelopeId) {
      await postJson('/envelope/delete', { envelopeId });
    },

    async downloadSigned(envelopeItemId) {
      return (await call(`/envelope/item/${encodeURIComponent(envelopeItemId)}/download?version=signed`))!;
    },

    signingUrl(token) {
      return `${base}/sign/${token}`;
    },
  };
}

export function sameEmail(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function parseEnvelope(raw: unknown): DocumensoEnvelope {
  const e = (raw ?? {}) as Record<string, unknown>;
  const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  const num = (v: unknown): number => (typeof v === 'number' ? v : Number.NaN);
  return {
    id: str(e.id),
    type: str(e.type),
    status: str(e.status) as DocumensoEnvelopeStatus,
    externalId: strOrNull(e.externalId),
    title: str(e.title),
    completedAt: strOrNull(e.completedAt),
    recipients: list(e.recipients).map((r) => ({
      id: num(r.id),
      email: str(r.email),
      name: str(r.name),
      token: str(r.token),
      role: str(r.role),
      signingOrder: typeof r.signingOrder === 'number' ? r.signingOrder : null,
      signingStatus: str(r.signingStatus),
      signedAt: strOrNull(r.signedAt),
    })),
    fields: list(e.fields).map((f) => {
      const meta = f.fieldMeta && typeof f.fieldMeta === 'object' ? (f.fieldMeta as Record<string, unknown>) : null;
      return {
        id: num(f.id),
        recipientId: num(f.recipientId),
        type: str(f.type),
        fieldMeta: meta
          ? {
              label: typeof meta.label === 'string' ? meta.label : undefined,
              placeholder: typeof meta.placeholder === 'string' ? meta.placeholder : undefined,
            }
          : null,
      };
    }),
    envelopeItems: list(e.envelopeItems).map((i) => ({
      id: str(i.id),
      order: typeof i.order === 'number' ? i.order : 0,
      title: str(i.title),
    })),
  };
}

let clientOverride: DocumensoClient | null | undefined;

/** Tests replace the client; `undefined` restores the configured one. */
export function setDocumensoClientForTests(client: DocumensoClient | null | undefined): void {
  clientOverride = client;
}

/** The configured client, or null when this deployment has no Documenso key. */
export function documensoClient(): DocumensoClient | null {
  if (clientOverride !== undefined) return clientOverride;
  if (!config.DOCUMENSO_API_KEY) return null;
  return createDocumensoClient({ baseUrl: config.DOCUMENSO_URL, apiKey: config.DOCUMENSO_API_KEY });
}
