import { Hono } from 'hono';
import { config } from '../config';
import { nativeOAuth2ClientUrls } from './oauth2-callback-url';
import { clientMetadataDocument } from './oauth2-client-metadata';
import { handleNativeOAuth2Callback } from './oauth2-store';

export const nativeOAuth2CallbackApp = new Hono();

nativeOAuth2CallbackApp.get('/callback', async (c) => {
  const result = await handleNativeOAuth2Callback(c.req.url);
  if ('location' in result) return c.redirect(result.location, 302);
  return c.text(result.body, result.status);
});

/** Kortix's OAuth Client ID Metadata Document (CIMD): public, no secrets. */
nativeOAuth2CallbackApp.get('/client-metadata.json', (c) => {
  const urls = nativeOAuth2ClientUrls(c.req.url, config.KORTIX_OAUTH_CALLBACK_ORIGIN || config.KORTIX_URL);
  c.header('cache-control', 'public, max-age=300');
  return c.json(clientMetadataDocument(urls.clientMetadataUrl, urls.callbackUrl));
});
