import type { OAuth2ApplicationInput } from '@kortix/api-contract';
import { describe, expect, test } from 'bun:test';
import { HTTPException } from 'hono/http-exception';
import { nativeOAuth2ClientUrls } from './oauth2-callback-url';
import { clientMetadataDocumentApplication, dynamicClientApplication } from './oauth2-client-application';
import { clientMetadataDocument, clientMetadataDocumentIsFetchable } from './oauth2-client-metadata';
import { OAuth2RegistrationRefusedError } from './oauth2-registration';

const CALLBACK = 'https://api.kortix.com/v1/connectors/oauth2/callback';
const DOCUMENT = 'https://api.kortix.com/v1/connectors/oauth2/client-metadata.json';
const URLS = { callbackUrl: CALLBACK, clientMetadataUrl: DOCUMENT };

// Vercel's published authorization server metadata, read 2026-11-29. Its
// RFC 7591 endpoint answers Kortix with 400 invalid_redirect_uri: it
// registers only clients Vercel reviewed, and reads CIMD from anyone.
const VERCEL = {
  issuer: 'https://vercel.com',
  authorization_endpoint: 'https://vercel.com/oauth/authorize',
  token_endpoint: 'https://vercel.com/api/login/oauth/token',
  revocation_endpoint: 'https://vercel.com/api/login/oauth/token/revoke',
  registration_endpoint: 'https://vercel.com/api/login/oauth/register',
  token_endpoint_auth_methods_supported: ['none'],
  code_challenge_methods_supported: ['S256'],
  scopes_supported: ['openid', 'email', 'offline_access', 'profile'],
  client_id_metadata_document_supported: true,
};
const DISCOVERY = 'https://vercel.com/.well-known/oauth-authorization-server';
const registration = {
  registration_endpoint: VERCEL.registration_endpoint,
  issuer: 'https://vercel.com',
  discovery_url: DISCOVERY,
  token_url: VERCEL.token_endpoint,
  scopes: ['openid'],
  resource: 'https://mcp.vercel.com/',
};
const CIMD_APPLICATION: OAuth2ApplicationInput = {
  issuer: 'https://vercel.com',
  discovery_url: DISCOVERY,
  authorization_url: 'https://vercel.com/oauth/authorize',
  token_url: 'https://vercel.com/api/login/oauth/token',
  revocation_url: 'https://vercel.com/api/login/oauth/token/revoke',
  client_id: DOCUMENT,
  token_endpoint_auth_method: 'none',
  scopes: ['openid'],
  resource: 'https://mcp.vercel.com/',
};

/** A fake network: the registration endpoint answers `registrationStatus`, discovery serves `metadata`. */
function network(registrationStatus: number, metadata: Record<string, unknown> = VERCEL) {
  const calls: string[] = [];
  return {
    calls,
    runtime: {
      fetchImpl: async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        calls.push(url);
        if (url === DISCOVERY) return Response.json(metadata);
        return Response.json({ error: 'invalid_redirect_uri' }, { status: registrationStatus });
      },
    },
  };
}

describe("Kortix's Client ID Metadata Document (CIMD)", () => {
  test('both URLs are built from the public API origin; the document names itself and the one callback', () => {
    expect(nativeOAuth2ClientUrls('http://10.0.0.5:8008/x', 'https://api.kortix.com/v1')).toEqual(URLS);
    expect(clientMetadataDocument(DOCUMENT, CALLBACK)).toEqual({
      client_id: DOCUMENT,
      client_name: 'Kortix',
      client_uri: 'https://kortix.com',
      redirect_uris: [CALLBACK],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
  });

  test('only an https document on a public host can be fetched by a server', () => {
    expect(clientMetadataDocumentIsFetchable(DOCUMENT)).toBe(true);
    for (const url of [
      'http://api.example.test/v1/connectors/oauth2/client-metadata.json',
      'https://localhost:8008/v1/connectors/oauth2/client-metadata.json',
      'https://127.0.0.1/v1/connectors/oauth2/client-metadata.json',
      'https://10.1.2.3/v1/connectors/oauth2/client-metadata.json',
      'https://api.internal/v1/connectors/oauth2/client-metadata.json',
    ]) {
      expect(clientMetadataDocumentIsFetchable(url)).toBe(false);
    }
  });

  test("the server's own metadata decides: no CIMD flag or authorization endpoint, another endpoint or issuer, no discovery URL, an unfetchable document → null", async () => {
    const endpoint = VERCEL.registration_endpoint;
    const { client_id_metadata_document_supported: _flag, ...noCimd } = VERCEL;
    const { authorization_endpoint: _authorize, ...noAuthorize } = VERCEL;
    const { discovery_url: _url, ...noDiscovery } = registration;
    const cases = [
      clientMetadataDocumentApplication(registration, endpoint, DOCUMENT, network(400, noCimd).runtime),
      clientMetadataDocumentApplication(registration, endpoint, DOCUMENT, network(400, noAuthorize).runtime),
      clientMetadataDocumentApplication(registration, 'https://other.example.test/register', DOCUMENT, network(400).runtime),
      clientMetadataDocumentApplication({ ...registration, issuer: 'https://other.example.test' }, endpoint, DOCUMENT, network(400).runtime),
      clientMetadataDocumentApplication(noDiscovery, endpoint, DOCUMENT, network(400).runtime),
      clientMetadataDocumentApplication(registration, endpoint, 'http://localhost:8008/v1/connectors/oauth2/client-metadata.json', network(400).runtime),
    ];
    expect(await Promise.all(cases)).toEqual([null, null, null, null, null, null]);
  });
});

describe('dynamicClientApplication: the application a registration endpoint leads to', () => {
  test('Vercel refuses registration (400): the CIMD document URL as a public client', async () => {
    const { runtime, calls } = network(400);
    expect(await dynamicClientApplication(registration, VERCEL.registration_endpoint, URLS, runtime)).toEqual(CIMD_APPLICATION);
    expect(calls).toEqual([VERCEL.registration_endpoint, DISCOVERY]);
  });

  test('a failing server (503) is not a refusal: the error stands, no CIMD lookup', async () => {
    const { runtime, calls } = network(503);
    const error = await dynamicClientApplication(registration, VERCEL.registration_endpoint, URLS, runtime).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HTTPException);
    expect(error).not.toBeInstanceOf(OAuth2RegistrationRefusedError);
    expect(calls).toEqual([VERCEL.registration_endpoint]);
  });

  test('a refusal from a server without CIMD keeps the refusal', async () => {
    const { client_id_metadata_document_supported: _flag, ...noCimd } = VERCEL;
    const error = await dynamicClientApplication(registration, VERCEL.registration_endpoint, URLS, network(400, noCimd).runtime).catch((e: unknown) => e);
    expect((error as HTTPException).message).toBe('The authorization server refused the OAuth2 client registration (400): invalid_redirect_uri');
  });

  test('Figma is refused before any request, with the reason and the way out', async () => {
    const { runtime, calls } = network(201);
    const error = await dynamicClientApplication({ token_url: 'https://api.figma.com/v1/oauth/token' }, 'https://api.figma.com/v1/oauth/mcp/register', URLS, runtime).catch((e: unknown) => e);
    expect(calls).toEqual([]);
    expect((error as HTTPException).status).toBe(400);
    expect((error as HTTPException).message).toBe(
      'Figma lets only MCP clients it approved sign in to its MCP server, and Kortix is not approved yet. Connect Figma through its API connector instead.',
    );
  });
});
