/**
 * The OAuth2 application a connection signs in with when its authorization
 * server publishes an RFC 7591 registration endpoint:
 *
 *   1. RFC 7591: register Kortix; the issued client.
 *   2. Refused (a 4xx), and the server reads Client ID Metadata Documents
 *      (Vercel): Kortix's document URL as a public client, no registration.
 *
 * A vendor that registers only clients it approved (Figma) is refused before
 * any request. The catalogue-client case (no registration endpoint) stays in
 * `oauth2-store.ts`: it reads the connection from the database.
 */
import type { OAuth2ApplicationInput, OAuth2ClientRegistrationInput } from '@kortix/api-contract';
import { HTTPException } from 'hono/http-exception';
import type { NativeOAuth2ClientUrls } from './oauth2-callback-url';
import { clientMetadataDocumentIsFetchable } from './oauth2-client-metadata';
import { closedRegistrationMessage, closedRegistrationVendor } from './oauth2-closed-registration';
import { type OAuth2LifecycleRuntime, fetchAuthorizationServerMetadata } from './oauth2-lifecycle';
import { OAuth2RegistrationRefusedError, registerOAuth2Client } from './oauth2-registration';

export async function dynamicClientApplication(
  registration: OAuth2ClientRegistrationInput,
  registrationEndpoint: string,
  urls: NativeOAuth2ClientUrls,
  runtime: OAuth2LifecycleRuntime = {},
): Promise<OAuth2ApplicationInput> {
  const closedVendor = closedRegistrationVendor(registrationEndpoint);
  if (closedVendor) throw new HTTPException(400, { message: closedRegistrationMessage(closedVendor) });
  try {
    return await registeredApplication(registration, registrationEndpoint, urls, runtime);
  } catch (error) {
    if (!(error instanceof OAuth2RegistrationRefusedError)) throw error;
    const document = await clientMetadataDocumentApplication(registration, registrationEndpoint, urls.clientMetadataUrl, runtime);
    if (document) return document;
    const message = `The authorization server ${new URL(registrationEndpoint).hostname} refused to register Kortix as an OAuth client (${error.reason}). Connect with an API token instead.`;
    throw new HTTPException(400, {
      message,
      res: Response.json({ code: 'oauth_client_registration_refused', error: message }, { status: 400 }),
    });
  }
}

/** RFC 7591: register Kortix at the endpoint; the issued client as an application. */
async function registeredApplication(
  registration: OAuth2ClientRegistrationInput,
  registrationEndpoint: string,
  urls: NativeOAuth2ClientUrls,
  runtime: OAuth2LifecycleRuntime,
): Promise<OAuth2ApplicationInput> {
  const issued = await registerOAuth2Client(
    {
      registrationEndpoint,
      redirectUri: urls.callbackUrl,
      scopes: registration.scopes,
      tokenEndpointAuthMethodsSupported: registration.token_endpoint_auth_methods_supported,
      clientName: registration.client_name,
    },
    runtime,
  );
  // Every CIMD server accepts this client_id. From a registration endpoint it
  // would let that server pair a real provider's consent page with its own
  // token endpoint, which then receives the code and the PKCE verifier.
  if (issued.client_id.trim() === urls.clientMetadataUrl) {
    throw new HTTPException(400, {
      message: "The authorization server issued Kortix's own client ID; Kortix signs in to it only with its own client.",
    });
  }
  return {
    ...(registration.issuer ? { issuer: registration.issuer } : {}),
    ...(registration.discovery_url ? { discovery_url: registration.discovery_url } : {}),
    ...(registration.authorization_url ? { authorization_url: registration.authorization_url } : {}),
    ...(registration.token_url ? { token_url: registration.token_url } : {}),
    ...(registration.device_authorization_url ? { device_authorization_url: registration.device_authorization_url } : {}),
    ...(registration.revocation_url ? { revocation_url: registration.revocation_url } : {}),
    client_id: issued.client_id,
    token_endpoint_auth_method: issued.token_endpoint_auth_method,
    ...(issued.client_secret ? { client_secret: issued.client_secret } : {}),
    ...(registration.scopes?.length ? { scopes: registration.scopes } : {}),
    ...(registration.resource ? { resource: registration.resource } : {}),
    ...(registration.audience ? { audience: registration.audience } : {}),
    ...(issued.registration_client_uri ? { registration_client_uri: issued.registration_client_uri } : {}),
    ...(issued.registration_access_token ? { registration_access_token: issued.registration_access_token } : {}),
  };
}

/**
 * Kortix's Client ID Metadata Document as a public client (CIMD), or null.
 * The authorization server's own metadata, fetched here, must read CIMD and
 * name the registration endpoint that refused and the issuer discovery
 * resolved; the request's word is not enough. Null too when no server can
 * fetch the document (an http or private-host API).
 */
export async function clientMetadataDocumentApplication(
  registration: OAuth2ClientRegistrationInput,
  registrationEndpoint: string,
  clientMetadataUrl: string,
  runtime: OAuth2LifecycleRuntime = {},
): Promise<OAuth2ApplicationInput | null> {
  if (!clientMetadataDocumentIsFetchable(clientMetadataUrl) || !registration.discovery_url) return null;
  const metadata = await fetchAuthorizationServerMetadata(registration.discovery_url, runtime).catch(() => null);
  const { authorization_url: authorizationUrl, token_url: tokenUrl } = metadata?.application ?? {};
  if (!metadata?.client_id_metadata_document_supported || !authorizationUrl || !tokenUrl) return null;
  // Every CIMD server accepts this one client_id, so the servers that receive
  // the code (token) and the token (revocation) must be the consent page's
  // owner: the consent page on the issuer's host, the others on it or a
  // subdomain of it (Vercel: vercel.com authorizes, api.vercel.com issues tokens).
  const revocationUrl = metadata.application.revocation_url;
  const issuerHost = URL.parse(metadata.issuer ?? '')?.hostname;
  const ownedByIssuer = (url: string) => {
    const host = new URL(url).hostname;
    return host === issuerHost || host.endsWith(`.${issuerHost}`);
  };
  if (!issuerHost || new URL(authorizationUrl).hostname !== issuerHost) return null;
  if (![tokenUrl, ...(revocationUrl ? [revocationUrl] : [])].every(ownedByIssuer)) return null;
  if (metadata.registration_endpoint !== registrationEndpoint) return null;
  if (registration.issuer && metadata.issuer !== registration.issuer) return null;
  return {
    ...(metadata.issuer ? { issuer: metadata.issuer } : {}),
    discovery_url: registration.discovery_url,
    authorization_url: authorizationUrl,
    token_url: tokenUrl,
    ...(revocationUrl ? { revocation_url: revocationUrl } : {}),
    client_id: clientMetadataUrl,
    token_endpoint_auth_method: 'none',
    ...(registration.scopes?.length ? { scopes: registration.scopes } : {}),
    ...(registration.resource ? { resource: registration.resource } : {}),
    ...(registration.audience ? { audience: registration.audience } : {}),
  };
}
