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
    return await registeredApplication(registration, registrationEndpoint, urls.callbackUrl, runtime);
  } catch (error) {
    if (!(error instanceof OAuth2RegistrationRefusedError)) throw error;
    const document = await clientMetadataDocumentApplication(registration, registrationEndpoint, urls.clientMetadataUrl, runtime);
    if (!document) throw error;
    return document;
  }
}

/** RFC 7591: register Kortix at the endpoint; the issued client as an application. */
async function registeredApplication(
  registration: OAuth2ClientRegistrationInput,
  registrationEndpoint: string,
  callbackUrl: string,
  runtime: OAuth2LifecycleRuntime,
): Promise<OAuth2ApplicationInput> {
  const issued = await registerOAuth2Client(
    {
      registrationEndpoint,
      redirectUri: callbackUrl,
      scopes: registration.scopes,
      tokenEndpointAuthMethodsSupported: registration.token_endpoint_auth_methods_supported,
      clientName: registration.client_name,
    },
    runtime,
  );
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
  if (metadata.registration_endpoint !== registrationEndpoint) return null;
  if (registration.issuer && metadata.issuer !== registration.issuer) return null;
  return {
    ...(metadata.issuer ? { issuer: metadata.issuer } : {}),
    discovery_url: registration.discovery_url,
    authorization_url: authorizationUrl,
    token_url: tokenUrl,
    ...(metadata.application.revocation_url ? { revocation_url: metadata.application.revocation_url } : {}),
    client_id: clientMetadataUrl,
    token_endpoint_auth_method: 'none',
    ...(registration.scopes?.length ? { scopes: registration.scopes } : {}),
    ...(registration.resource ? { resource: registration.resource } : {}),
    ...(registration.audience ? { audience: registration.audience } : {}),
  };
}
