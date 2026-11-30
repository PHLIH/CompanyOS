import { describe, expect, test } from 'bun:test';
import {
  type BudgetRequest,
  type BudgetRule,
  bindBudget,
  budgetDefinitionError,
  budgetExhaustedMessage,
  budgetNeedsModel,
  budgetNeedsSessionAttributes,
  budgetPeriodResetsAt,
  budgetRuleFromRow,
  perValue,
  startOfBudgetPeriod,
} from './budget-rules';

const rule = (over: Partial<BudgetRule> = {}): BudgetRule => ({
  budgetId: 'b1',
  scope: 'project',
  subjectUserId: null,
  limitUsd: 20,
  period: 'day',
  action: 'block',
  model: null,
  agent: null,
  trigger: null,
  source: null,
  sessionId: null,
  keyId: null,
  per: null,
  ...over,
});

const request = (over: Partial<BudgetRequest> = {}): BudgetRequest => ({
  userId: 'u1',
  keyId: null,
  sessionId: 's1',
  model: 'kimi-k3.1-pro',
  agent: 'newsletter',
  trigger: null,
  source: 'member',
  ...over,
});

describe('bindBudget: which requests a budget counts', () => {
  test('a budget without targets counts every request of the workspace', () => {
    expect(bindBudget(rule(), request())).toEqual({});
  });

  test('targets are ANDed: every target must equal the request value', () => {
    const budget = rule({ agent: 'newsletter', model: 'kimi-k3.1-pro' });
    expect(bindBudget(budget, request())).toEqual({ agent: 'newsletter', model: 'kimi-k3.1-pro' });
    expect(bindBudget(budget, request({ agent: 'support' }))).toBeNull();
    expect(bindBudget(budget, request({ model: 'deepseek-v4.1-flash' }))).toBeNull();
  });

  test('kortix/<id> and <id> are the same model on either side', () => {
    expect(bindBudget(rule({ model: 'kortix/kimi-k3.1-pro' }), request())).toEqual({ model: 'kimi-k3.1-pro' });
    expect(bindBudget(rule({ model: 'kimi-k3.1-pro' }), request({ model: 'kortix/kimi-k3.1-pro' }))).toEqual({ model: 'kimi-k3.1-pro' });
  });

  test('a request without the targeted value is not counted (no model yet, no session, no key)', () => {
    expect(bindBudget(rule({ model: 'kimi-k3.1-pro' }), request({ model: null }))).toBeNull();
    expect(bindBudget(rule({ agent: 'newsletter' }), request({ sessionId: null, agent: null }))).toBeNull();
    expect(bindBudget(rule({ keyId: 'k1' }), request())).toBeNull();
    expect(bindBudget(rule({ keyId: 'k1' }), request({ keyId: 'k1' }))).toEqual({ key: 'k1' });
  });

  test('a member budget counts only its member', () => {
    const budget = rule({ scope: 'member', subjectUserId: 'u1' });
    expect(bindBudget(budget, request())).toEqual({ actor: 'u1' });
    expect(bindBudget(budget, request({ userId: 'u2' }))).toBeNull();
  });

  test('source and trigger match the session attributes', () => {
    expect(bindBudget(rule({ source: 'trigger', trigger: 'digest' }), request({ source: 'trigger', trigger: 'digest' })))
      .toEqual({ source: 'trigger', trigger: 'digest' });
    expect(bindBudget(rule({ source: 'api' }), request())).toBeNull();
  });

  test('"each" binds the request value of its dimension, and skips a request without one', () => {
    expect(bindBudget(rule({ per: 'session' }), request())).toEqual({ session: 's1' });
    expect(bindBudget(rule({ per: 'session' }), request({ sessionId: null }))).toBeNull();
    expect(bindBudget(rule({ per: 'member' }), request())).toEqual({ actor: 'u1' });
    expect(bindBudget(rule({ per: 'agent' }), request())).toEqual({ agent: 'newsletter' });
    expect(bindBudget(rule({ per: 'trigger' }), request())).toBeNull();
    expect(bindBudget(rule({ per: 'model' }), request({ model: 'kortix/glm-5.3-flash' }))).toEqual({ model: 'glm-5.3-flash' });
  });

  test('"each" with targets binds both, and perValue reads the bound value', () => {
    const budget = rule({ agent: 'newsletter', per: 'session' });
    const filter = bindBudget(budget, request())!;
    expect(filter).toEqual({ agent: 'newsletter', session: 's1' });
    expect(perValue(budget, filter)).toBe('s1');
    expect(perValue(rule(), {})).toBeNull();
  });
});

describe('which phase decides a budget', () => {
  test('a model target or per model waits for the route', () => {
    expect(budgetNeedsModel(rule({ model: 'x' }))).toBe(true);
    expect(budgetNeedsModel(rule({ per: 'model' }))).toBe(true);
    expect(budgetNeedsModel(rule({ agent: 'x', per: 'session' }))).toBe(false);
  });

  test('agent, trigger and source read the session attributes; member, key and session do not', () => {
    expect(budgetNeedsSessionAttributes(rule({ agent: 'x' }))).toBe(true);
    expect(budgetNeedsSessionAttributes(rule({ source: 'api' }))).toBe(true);
    expect(budgetNeedsSessionAttributes(rule({ per: 'trigger' }))).toBe(true);
    expect(budgetNeedsSessionAttributes(rule({ per: 'session', keyId: 'k', scope: 'member', subjectUserId: 'u' }))).toBe(false);
  });
});

describe('periods', () => {
  const at = (iso: string) => new Date(iso);

  test('an hour starts and resets on the UTC clock hour, also across midnight', () => {
    expect(startOfBudgetPeriod('hour', at('2026-11-30T14:59:59.999Z')).toISOString()).toBe('2026-11-30T14:00:00.000Z');
    expect(budgetPeriodResetsAt('hour', at('2026-11-30T14:00:00Z'))?.toISOString()).toBe('2026-11-30T15:00:00.000Z');
    expect(budgetPeriodResetsAt('hour', at('2026-12-31T23:30:00Z'))?.toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });

  test('total starts where spend tracking began (2026-10-01) and never resets', () => {
    expect(startOfBudgetPeriod('total', at('2026-11-30T14:00:00Z')).toISOString()).toBe('2026-10-01T00:00:00.000Z');
    expect(budgetPeriodResetsAt('total', at('2026-11-30T14:00:00Z'))).toBeNull();
  });
});

describe('the refusal names the budget and when it resets', () => {
  const now = new Date('2026-11-30T14:20:00Z');

  test('an agent budget per day', () => {
    expect(budgetExhaustedMessage(rule({ agent: 'newsletter', limitUsd: 20 }), { agent: 'newsletter' }, now))
      .toBe('Agent "newsletter" budget (2,000 credits/day) is used up. It resets at 00:00 UTC.');
  });

  test('a workspace budget per month names the reset date', () => {
    expect(budgetExhaustedMessage(rule({ period: 'month', limitUsd: 500 }), {}, now))
      .toBe('Workspace budget (50,000 credits/month) is used up. It resets on 2026-12-01 at 00:00 UTC.');
  });

  test('an hourly model budget', () => {
    expect(budgetExhaustedMessage(rule({ model: 'kimi-k3.1-pro', period: 'hour', limitUsd: 1 }), { model: 'kimi-k3.1-pro' }, now))
      .toBe('Model "kimi-k3.1-pro" budget (100 credits/hour) is used up. It resets at 15:00 UTC.');
  });

  test('each session, total: this session, never resets', () => {
    expect(budgetExhaustedMessage(rule({ per: 'session', period: 'total', limitUsd: 5 }), { session: 's1' }, now))
      .toBe("This session's budget (500 credits total, each session) is used up. It never resets.");
  });

  test('a member budget and an "each member" budget read as yours', () => {
    expect(budgetExhaustedMessage(rule({ scope: 'member', subjectUserId: 'u1', limitUsd: 15 }), { actor: 'u1' }, now))
      .toBe('Your budget (1,500 credits/day) is used up. It resets at 00:00 UTC.');
    expect(budgetExhaustedMessage(rule({ per: 'member', limitUsd: 15 }), { actor: 'u1' }, now))
      .toBe('Your budget (1,500 credits/day, each member) is used up. It resets at 00:00 UTC.');
  });

  test('each agent names the agent it bound', () => {
    expect(budgetExhaustedMessage(rule({ per: 'agent', period: 'week', limitUsd: 20 }), { agent: 'support' }, now))
      .toBe('Agent "support" budget (2,000 credits/week, each agent) is used up. It resets on 2026-12-07 at 00:00 UTC.');
  });

  test('several targets read in one line', () => {
    expect(budgetExhaustedMessage(rule({ trigger: 'digest', model: 'kimi-k3.1-pro', limitUsd: 3 }), { trigger: 'digest', model: 'kimi-k3.1-pro' }, now))
      .toBe('Trigger "digest", model "kimi-k3.1-pro" budget (300 credits/day) is used up. It resets at 00:00 UTC.');
  });
});

describe('budget definitions', () => {
  test('an old row (no targets) reads as a workspace or member budget, unchanged', () => {
    expect(budgetRuleFromRow({ budgetId: 'b', scope: 'project', subjectUserId: null, limitUsd: '12.5000', period: 'week', action: 'warn' }))
      .toEqual(rule({ budgetId: 'b', limitUsd: 12.5, period: 'week', action: 'warn' }));
  });

  test('per cannot repeat a target of the same dimension', () => {
    expect(budgetDefinitionError(rule({ agent: 'x', per: 'agent' }))).toContain('per "agent"');
    expect(budgetDefinitionError(rule({ scope: 'member', subjectUserId: 'u', per: 'member' }))).toContain('per "member"');
    expect(budgetDefinitionError(rule({ agent: 'x', per: 'session' }))).toBeNull();
  });

  test('a member budget needs its member, a source must be known, a limit must be positive', () => {
    expect(budgetDefinitionError(rule({ scope: 'member' }))).toContain('subject_user_id');
    expect(budgetDefinitionError(rule({ source: 'web' }))).toContain('source must be one of');
    expect(budgetDefinitionError(rule({ limitUsd: 0 }))).toContain('more than 0');
  });
});
