import { expect, test } from 'bun:test';
import { nativeOAuth2CallbackApp } from './oauth2-callback';

test('the anonymous client metadata route serves the documented JSON contract', async () => {
  const response = await nativeOAuth2CallbackApp.request('https://api.example.test/client-metadata.json');
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('public, max-age=300');
  const document = await response.json();
  const spec = nativeOAuth2CallbackApp.getOpenAPI31Document({
    openapi: '3.1.0', info: { title: 'test', version: 'test' },
  });
  const operation = spec.paths?.['/client-metadata.json']?.get;
  expect(operation).toBeDefined();
  expect(operation?.security).toEqual([]);
  expect(document).toMatchObject({
    client_name: 'Kortix',
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  });
  expect(new URL(document.client_id).pathname).toBe('/v1/connectors/oauth2/client-metadata.json');
  expect(document.redirect_uris).toHaveLength(1);
  expect(new URL(document.redirect_uris[0]).pathname).toBe('/v1/connectors/oauth2/callback');
});
