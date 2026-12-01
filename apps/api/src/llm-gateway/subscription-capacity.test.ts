import { expect, mock, test } from 'bun:test';
const secrets = await import('../secrets/account-resource');
mock.module('../secrets/account-resource',()=>({...secrets,readAccountSecret:()=> 'synthetic-token'}));
const { selectTriggerCapacityModel } = await import('../projects/lib/trigger-capacity');
const { readSubscriptionCapacity } = await import('./subscription-usage');
const row: Parameters<typeof readSubscriptionCapacity>[0] = {secretId:'synthetic',accountId:'synthetic-account',projectId:'synthetic-project',providerId:'claude-agent',valueEnc:'synthetic',createdBy:'synthetic-user',updatedAt:new Date(),usageCheckedAt:new Date(),providerAccount:{email:'test@example.test',plan:'max',checked_at:new Date().toISOString()},usage:{limited:true,observed_at:new Date(Date.now()-120000).toISOString(),source:'response',windows:[{id:'weekly',window_minutes:10080,used_percent:100,resets_at:new Date(Date.now()+3600000).toISOString()}]}};
test('strict capacity read never falls back to cached exhaustion after 401 or failed provider body',async()=>{
 expect(await readSubscriptionCapacity(row,async()=>new Response('',{status:401}))).toBeNull();
 expect(await readSubscriptionCapacity(row,async()=>Response.json({error:'unavailable'}))).toBeNull();
});
test('strict capacity read uses successful provider data instead of cached limited snapshot',async()=>{
 expect(await readSubscriptionCapacity(row,async()=>Response.json({seven_day:{utilization:10,resets_at:new Date(Date.now()+3600000).toISOString()}}))).toMatchObject({limited:false,source:'usage_endpoint'});
});

test('capacity rejects every malformed raw Claude window before the UI parser can discard or normalize it', async () => {
 const reset = new Date(Date.now() + 3600000).toISOString();
 const exhausted = { utilization: 100, resets_at: reset };
 for (const window of [
  { utilization: 'unknown', resets_at: reset },
  { utilization: -1, resets_at: reset },
  { utilization: 101, resets_at: reset },
  { utilization: 10, resets_at: 'invalid' },
  { resets_at: reset },
  [],
 ]) {
  expect(await readSubscriptionCapacity(row, async () => Response.json({ five_hour: exhausted, seven_day: window }))).toBeNull();
 }
 expect(await readSubscriptionCapacity(row, async () => Response.json({ five_hour: exhausted, seven_day_opus: { utilization: 'unknown' } }))).toBeNull();
 expect(await readSubscriptionCapacity(row, async () => Response.json({ five_hour: exhausted, extra_usage: { is_enabled: true, utilization: 'unknown' } }))).toBeNull();
});

test('raw malformed evidence holds routing instead of authorizing Sol; valid exhaustion selects Sol', async () => {
 const reset = new Date(Date.now() + 3600000).toISOString();
 for (const utilization of ['unknown', 20]) {
  const snapshot = await readSubscriptionCapacity(row, async () => Response.json({
   five_hour: { utilization: 100, resets_at: reset }, seven_day: { utilization, resets_at: reset },
  }));
  const select = () => selectTriggerCapacityModel({model:'claude-agent/opus', fallbacks:['codex/gpt-6.1-sol'], snapshots:[snapshot], available:['codex/gpt-6.1-sol'], now:Date.now()});
  if (typeof utilization === 'string') expect(select).toThrow('invalid');
  else expect(select()).toMatchObject({model:'codex/gpt-6.1-sol', reason:'claude-exhausted'});
 }
});
