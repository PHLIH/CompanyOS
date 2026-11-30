import { isPrivateHostName } from '../shared/source-address-guard';

/** Kortix's Client ID Metadata Document: its client_id is its own URL. */
export function clientMetadataDocument(documentUrl: string, callbackUrl: string) {
  return {
    client_id: documentUrl,
    client_name: 'Kortix',
    client_uri: 'https://kortix.com',
    redirect_uris: [callbackUrl],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}

/** An authorization server can fetch the document: https on a public host. */
export function clientMetadataDocumentIsFetchable(documentUrl: string): boolean {
  try {
    const url = new URL(documentUrl);
    return url.protocol === 'https:' && !isPrivateHostName(url.hostname.replace(/^\[|\]$/g, ''));
  } catch {
    return false;
  }
}
