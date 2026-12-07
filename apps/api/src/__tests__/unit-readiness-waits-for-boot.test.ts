// `/health/ready` is the load balancer's check: a new API task takes traffic
// only once it answers 200. It must wait for boot (`bootServices`, the
// session-path warm included), not only for the schema, so the first sessions
// on a new task find it warm.
import { expect, test } from 'bun:test';

const { app } = await import('../index');
const { markSchemaReady, markServicesBooted } = await import('../bootstrap');
const url = (path: string) => `http://localhost${path}`;

test('readiness answers 503 until boot finished, then 200', async () => {
  markSchemaReady();
  const starting = await app.request(url('/health/ready'));
  expect(starting.status).toBe(503);
  expect(await starting.json()).toEqual({ status: 'starting', reason: 'boot not finished' });
  expect((await app.request(url('/v1/health/ready'))).status).toBe(503);

  markServicesBooted();
  expect((await app.request(url('/health/ready'))).status).toBe(200);
  expect((await app.request(url('/v1/health/ready'))).status).toBe(200);
});
