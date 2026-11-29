import { z } from '@hono/zod-openapi';
import { makeOpenApiApp } from '../openapi';
import { config } from '../config';
import { nativeOAuth2ClientUrls } from './oauth2-callback-url';
import { clientMetadataDocument } from './oauth2-client-metadata';
import { handleNativeOAuth2Callback } from './oauth2-store';

export const nativeOAuth2CallbackApp = makeOpenApiApp();

nativeOAuth2CallbackApp.openAPIRegistry.registerPath({
  method: 'get',
  path: '/client-metadata.json',
  tags: ['connectors'],
  summary: 'Read the public OAuth client metadata document',
  security: [],
  responses: {
    200: {
      description: 'Client ID Metadata Document used by connector authorization servers',
      content: {
        'application/json': {
          schema: z.object({
            client_id: z.string().url(),
            client_name: z.string(),
            client_uri: z.string().url(),
            redirect_uris: z.array(z.string().url()),
            grant_types: z.array(z.string()),
            response_types: z.array(z.string()),
            token_endpoint_auth_method: z.literal('none'),
          }),
        },
      },
    },
  },
});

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
