// Self-serve Data Processing Addendum (DPA) signing.
//
// Wire contract pinned here:
//   GET  /accounts/:id/dpa                           → { available, signed, pending }
//   POST /accounts/:id/dpa/sign {company_name, signer_name} → { agreement_id, signing_url }
//   GET  /accounts/:id/dpa/:agreementId/document     → the signed PDF (a Blob)
// A refused start (409/429/502/503) rejects with ApiError carrying the code.
import { beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { ApiError } from '../../http/api/errors';
import { downloadAccountDpa, getAccountDpa, startAccountDpaSigning } from './accounts';

interface Captured {
  url: string;
  method: string;
  body: unknown;
}

let calls: Captured[] = [];
let next: Response = new Response('{}');

beforeEach(() => {
  calls = [];
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: unknown } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body });
    return next;
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
const last = () => calls[calls.length - 1]!;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const SIGNED = {
  agreement_id: '7d9f2c1e-0000-4000-8000-000000000001',
  status: 'signed',
  company_name: 'Acme Synthetic Ltd',
  signer_name: 'Synthetic Owner',
  started_by_me: true,
  customer_signed_at: '2026-12-02T10:00:00.000Z',
  completed_at: '2026-12-02T10:00:05.000Z',
  created_at: '2026-12-02T09:58:00.000Z',
  current_version: true,
};

test('getAccountDpa → GET /accounts/:id/dpa, returns availability, signed and pending', async () => {
  next = json(200, { available: true, signed: SIGNED, pending: null });
  const state = await getAccountDpa('acc-1');
  expect(last().url).toBe('http://test.local/accounts/acc-1/dpa');
  expect(last().method).toBe('GET');
  expect(state.available).toBe(true);
  expect(state.signed?.status).toBe('signed');
  expect(state.signed?.current_version).toBe(true);
  expect(state.pending).toBeNull();
});

test('startAccountDpaSigning → POST /accounts/:id/dpa/sign with exactly the two names', async () => {
  next = json(200, { agreement_id: SIGNED.agreement_id, signing_url: 'https://sign.example.test/sign/tok-1' });
  const link = await startAccountDpaSigning('acc-1', {
    company_name: 'Acme Synthetic Ltd',
    signer_name: 'Synthetic Owner',
  });
  expect(last().url).toBe('http://test.local/accounts/acc-1/dpa/sign');
  expect(last().method).toBe('POST');
  expect(JSON.parse(String(last().body))).toEqual({
    company_name: 'Acme Synthetic Ltd',
    signer_name: 'Synthetic Owner',
  });
  expect(link).toEqual({ agreement_id: SIGNED.agreement_id, signing_url: 'https://sign.example.test/sign/tok-1' });
});

test('a refused start rejects with ApiError carrying status and code', async () => {
  next = json(409, { error: 'The current DPA is already signed.', code: 'dpa_already_signed' });
  const error = await startAccountDpaSigning('acc-1', { company_name: 'A', signer_name: 'B' }).catch((e) => e);
  expect(error).toBeInstanceOf(ApiError);
  expect((error as ApiError).status).toBe(409);
  expect((error as ApiError).code).toBe('dpa_already_signed');
});

test('downloadAccountDpa → GET the signed PDF as a Blob', async () => {
  next = new Response('%PDF-1.7 signed', { status: 200, headers: { 'content-type': 'application/pdf' } });
  const blob = await downloadAccountDpa('acc-1', SIGNED.agreement_id);
  expect(last().url).toBe(`http://test.local/accounts/acc-1/dpa/${SIGNED.agreement_id}/document`);
  expect(last().method).toBe('GET');
  expect(blob).toBeInstanceOf(Blob);
  expect(await blob.text()).toBe('%PDF-1.7 signed');
});
