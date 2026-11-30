import { describe, expect, test } from 'bun:test';
import {
  declaredAllowedModels,
  declaredGatewayBudgets,
  type ManifestIssue,
  parseManifestText,
  usableManifest,
  validateManifest,
} from '../index.ts';

const BASE = `default_agent: assistant
agents:
  assistant:
    mode: primary
    tools: "*"
    prompt: Help.
  newsletter:
    mode: primary
    tools: "*"
    prompt: Write the newsletter.
`;

function check(yaml: string): { errors: ManifestIssue[]; warnings: ManifestIssue[] } {
  const { issues } = validateManifest(yaml);
  return { errors: issues.filter((issue) => issue.severity === 'error'), warnings: issues.filter((issue) => issue.severity === 'warning') };
}

const errorAt = (yaml: string, path: string) => check(yaml).errors.find((issue) => issue.path === path);

/** BASE with an agent `budget:` line on `newsletter`. */
const withAgentBudget = (budget: string) => BASE.replace('    prompt: Write the newsletter.\n', `    prompt: Write the newsletter.\n    budget: ${budget}\n`);

const TRIGGER = `triggers:
  - slug: daily-digest
    on: { cron: "0 0 8 * * *" }
    run: { agent: newsletter, prompt: Write the digest. }
`;

describe('budgets', () => {
  test('a full budget, an agent budget and a trigger budget are valid with no warnings', () => {
    const yaml = `${withAgentBudget('{ credits: 2000, period: day }')}${TRIGGER}    budget: { credits: 500, period: day, per: session }
models:
  allowed: [kimi-k3.1-pro, deepseek-v4.1-flash]
budgets:
  - credits: 50000
  - credits: 9000
    period: week
    action: warn
    model: kimi-k3.1-pro
    agent: newsletter
    trigger: daily-digest
    source: trigger
    per: session
  - { credits: 100, period: hour, source: unattributed }
  - { credits: 100000, period: total, per: member }
`;
    expect(check(yaml)).toEqual({ errors: [], warnings: [] });
  });

  test('credits is required and above 0', () => {
    expect(errorAt(`${BASE}budgets:\n  - { period: day }\n`, 'budgets[0].credits')?.message).toContain('`credits` is required');
    for (const value of ['0', '-5', '"500"', '.inf']) {
      expect(errorAt(`${BASE}budgets:\n  - { credits: ${value} }\n`, 'budgets[0].credits')?.message).toBe('`credits` must be a number above 0.');
    }
  });

  test('period, action, source and per take only their values', () => {
    expect(errorAt(`${BASE}budgets:\n  - { credits: 1, period: year }\n`, 'budgets[0].period')?.message).toBe(
      '`period` must be one of: hour, day, week, month, total.',
    );
    expect(errorAt(`${BASE}budgets:\n  - { credits: 1, action: stop }\n`, 'budgets[0].action')?.message).toBe('`action` must be one of: block, warn.');
    expect(errorAt(`${BASE}budgets:\n  - { credits: 1, source: cron }\n`, 'budgets[0].source')).toBeDefined();
    expect(errorAt(`${BASE}budgets:\n  - { credits: 1, per: key }\n`, 'budgets[0].per')).toBeDefined();
  });

  test('an unknown key is an error with a suggestion, and no runtime target (member, session, key)', () => {
    const typo = errorAt(`${BASE}budgets:\n  - { credits: 1, peroid: day }\n`, 'budgets[0].peroid');
    expect(typo?.message).toContain('Did you mean "period"?');
    expect(typo?.unknownKey).toBeUndefined();
    for (const key of ['member', 'session_id', 'key_id', 'limit_usd']) {
      expect(errorAt(`${BASE}budgets:\n  - { credits: 1, ${key}: x }\n`, `budgets[0].${key}`)).toBeDefined();
    }
  });

  test('per cannot repeat a fixed target', () => {
    expect(errorAt(`${BASE}budgets:\n  - { credits: 1, agent: newsletter, per: agent }\n`, 'budgets[0].per')?.message).toBe(
      '`per: agent` cannot be combined with `agent: newsletter`: an each-agent budget has no fixed agent. Remove one of them.',
    );
    expect(errorAt(`${BASE}budgets:\n  - { credits: 1, model: kimi-k3.1-pro, per: model }\n`, 'budgets[0].per')).toBeDefined();
    expect(errorAt(withAgentBudget('{ credits: 1, per: agent }'), 'agents.newsletter.budget.per')?.message).toBe(
      '`per: agent` is not allowed here: this budget already counts agent "newsletter" only.',
    );
    expect(errorAt(`${BASE}${TRIGGER}    budget: { credits: 1, per: trigger }\n`, 'triggers[0].budget.per')).toBeDefined();
    expect(check(`${BASE}budgets:\n  - { credits: 1, agent: newsletter, per: session }\n`).errors).toEqual([]);
  });

  test('an agent budget may not name an agent, and a trigger budget may not name a trigger', () => {
    expect(errorAt(withAgentBudget('{ credits: 1, agent: assistant }'), 'agents.newsletter.budget.agent')?.message).toBe(
      '`agent` is set by the agent: this budget counts agent "newsletter". Remove the key.',
    );
    expect(errorAt(`${BASE}${TRIGGER}    budget: { credits: 1, trigger: other }\n`, 'triggers[0].budget.trigger')).toBeDefined();
  });

  test('an agent budget is a map or a non-empty list of maps', () => {
    expect(check(withAgentBudget('[{ credits: 1, period: day }, { credits: 20, period: month }]')).errors).toEqual([]);
    expect(errorAt(withAgentBudget('[{ credits: 1 }, { period: day }]'), 'agents.newsletter.budget[1].credits')).toBeDefined();
    expect(errorAt(withAgentBudget('[]'), 'agents.newsletter.budget')).toBeDefined();
    expect(errorAt(withAgentBudget('500'), 'agents.newsletter.budget')?.message).toContain('a budget must be a map');
  });

  test('two budgets with the same targets, per, period and action are a duplicate on the later one', () => {
    const top = `${BASE}budgets:\n  - { credits: 1, agent: newsletter, period: day }\n  - { credits: 2, agent: newsletter, period: day }\n`;
    expect(errorAt(top, 'budgets[1]')?.message).toBe('duplicate budget: `budgets[0]` has the same targets, per, period and action. Keep one of them.');
    // The shorthand counts first: the top-level copy is the duplicate, so the agent stays on.
    const shorthand = `${withAgentBudget('{ credits: 9, period: day }')}budgets:\n  - { credits: 1, agent: newsletter, period: day }\n`;
    expect(check(shorthand).errors.map((issue) => issue.path)).toEqual(['budgets[0]']);
    // `kortix/<id>` and `<id>` are the same model.
    expect(errorAt(`${BASE}budgets:\n  - { credits: 1, model: kimi-k3.1-pro }\n  - { credits: 2, model: kortix/kimi-k3.1-pro }\n`, 'budgets[1]')).toBeDefined();
    // Another action, period or per is another budget.
    expect(check(`${BASE}budgets:\n  - { credits: 1, agent: newsletter }\n  - { credits: 1, agent: newsletter, action: warn }\n  - { credits: 1, agent: newsletter, period: day }\n  - { credits: 1, agent: newsletter, per: session }\n`).errors).toEqual([]);
  });

  test('an agent this file does not declare is a warning, a built-in agent is not', () => {
    const { errors, warnings } = check(`${BASE}budgets:\n  - { credits: 1, agent: ghost }\n  - { credits: 1, agent: mykortix }\n`);
    expect(errors).toEqual([]);
    expect(warnings.map((issue) => [issue.path, issue.message])).toEqual([
      ['budgets[0].agent', 'agent "ghost" is not declared in this file. The budget counts only sessions of an agent with that name.'],
    ]);
  });

  test('budgets must be a list', () => {
    expect(errorAt(`${BASE}budgets: { credits: 1 }\n`, 'budgets')).toBeDefined();
  });
});

describe('models', () => {
  test('allowed is a non-empty list of model ids', () => {
    expect(check(`${BASE}models: {}\n`).errors).toEqual([]);
    expect(errorAt(`${BASE}models:\n  allowed: []\n`, 'models.allowed')?.message).toBe(
      '`models.allowed` must be a non-empty list of model ids. Remove the key to allow every model.',
    );
    expect(errorAt(`${BASE}models:\n  allowed: kimi-k3.1-pro\n`, 'models.allowed')).toBeDefined();
    expect(errorAt(`${BASE}models:\n  allowed: [kimi-k3.1-pro, ""]\n`, 'models.allowed[1]')).toBeDefined();
    expect(errorAt(`${BASE}models:\n  allowed: [${Array.from({ length: 201 }, (_, i) => `m${i}`).join(', ')}]\n`, 'models.allowed')).toBeDefined();
  });

  test('an unknown key under models is an error with a suggestion', () => {
    expect(errorAt(`${BASE}models:\n  allow: [kimi-k3.1-pro]\n`, 'models.allow')?.message).toContain('Did you mean "allowed"?');
    expect(errorAt(`${BASE}models: [kimi-k3.1-pro]\n`, 'models')).toBeDefined();
  });
});

describe('a running project with a broken spend control', () => {
  const usable = (yaml: string) => {
    const result = validateManifest(yaml);
    return usableManifest(result.parsed, result.issues);
  };

  test('drops an invalid budgets entry and keeps the others', () => {
    const out = usable(`${BASE}budgets:\n  - { credits: 0 }\n  - { credits: 5, period: day }\n`);
    expect(out.budgets).toEqual([{ credits: 5, period: 'day' }]);
  });

  test('turns off an agent or a trigger whose budget is invalid', () => {
    expect((usable(withAgentBudget('{ credits: 1, agnet: x }')).agents as Record<string, { enabled?: boolean }>).newsletter?.enabled).toBe(false);
    const out = usable(`${BASE}${TRIGGER}    budget: { credits: -1 }\n`);
    expect((out.triggers as Array<{ enabled?: boolean }>)[0]?.enabled).toBe(false);
  });

  test('resets an invalid models block to every model', () => {
    const out = usable(`${BASE}models:\n  allowed: []\n`);
    expect(out.models).toBeUndefined();
    expect(out.agents).toBeDefined();
  });
});

describe('declaredGatewayBudgets', () => {
  test('reads the top-level list and both shorthands, with defaults and a stable key', () => {
    const yaml = `${withAgentBudget('{ credits: 2000, period: day }')}${TRIGGER}    budget: [{ credits: 500, period: day, per: session }]
budgets:
  - credits: 50000
  - { credits: 9000, model: kortix/kimi-k3.1-pro, source: trigger, action: warn, period: total }
`;
    expect(declaredGatewayBudgets(parseManifestText(yaml))).toEqual([
      { key: 'agent=newsletter;period=day;action=block', credits: 2000, period: 'day', action: 'block', model: null, agent: 'newsletter', trigger: null, source: null, per: null },
      {
        key: 'trigger=daily-digest;per=session;period=day;action=block',
        credits: 500,
        period: 'day',
        action: 'block',
        model: null,
        agent: null,
        trigger: 'daily-digest',
        source: null,
        per: 'session',
      },
      { key: 'period=month;action=block', credits: 50000, period: 'month', action: 'block', model: null, agent: null, trigger: null, source: null, per: null },
      {
        key: 'model=kimi-k3.1-pro;source=trigger;period=total;action=warn',
        credits: 9000,
        period: 'total',
        action: 'warn',
        model: 'kortix/kimi-k3.1-pro',
        agent: null,
        trigger: null,
        source: 'trigger',
        per: null,
      },
    ]);
  });

  test('the key ignores credits, so a limit change keeps the budget', () => {
    const at = (credits: number) => declaredGatewayBudgets({ budgets: [{ credits, agent: 'newsletter', period: 'day' }] })[0]?.key;
    expect(at(100)).toBe(at(200));
  });

  test('uses the trigger slug the trigger sync reads, in the flat shape too', () => {
    const budgets = declaredGatewayBudgets({ triggers: [{ slug: ' weekly ', type: 'cron', cron: '0 0 9 * * 1', prompt: 'x', budget: { credits: 10 } }] });
    expect(budgets.map((budget) => budget.trigger)).toEqual(['weekly']);
  });

  test('skips an invalid entry, a trigger without a slug, and a later duplicate', () => {
    expect(
      declaredGatewayBudgets({
        agents: { newsletter: { budget: [{ credits: 0 }, { credits: 3, per: 'agent' }, { credits: 4 }] } },
        triggers: [{ type: 'cron', budget: { credits: 1 } }],
        budgets: [{ credits: 1, agent: 'newsletter' }, { credits: 7, source: 'api' }, 'nope'],
      }).map((budget) => [budget.key, budget.credits]),
    ).toEqual([
      ['agent=newsletter;period=month;action=block', 4],
      ['source=api;period=month;action=block', 7],
    ]);
  });

  test('more than 100 budgets: a warning on the 101st, and the first 100 are returned', () => {
    const budgets = Array.from({ length: 101 }, (_, i) => `  - { credits: 1, model: m${i} }`).join('\n');
    const yaml = `${BASE}budgets:\n${budgets}\n`;
    expect(check(yaml).errors).toEqual([]);
    expect(check(yaml).warnings.map((issue) => issue.path)).toEqual(['budgets[100]']);
    const declared = declaredGatewayBudgets(parseManifestText(yaml));
    expect(declared).toHaveLength(100);
    expect(declared.at(-1)?.model).toBe('m99');
  });

  test('returns [] for a manifest without budgets or not a map', () => {
    expect(declaredGatewayBudgets(parseManifestText(BASE))).toEqual([]);
    expect(declaredGatewayBudgets(null)).toEqual([]);
    expect(declaredGatewayBudgets([])).toEqual([]);
  });
});

describe('declaredAllowedModels', () => {
  test('null when absent or invalid; the trimmed list without repeats otherwise', () => {
    expect(declaredAllowedModels(parseManifestText(BASE))).toBeNull();
    expect(declaredAllowedModels({ models: {} })).toBeNull();
    expect(declaredAllowedModels({ models: { allowed: [] } })).toBeNull();
    expect(declaredAllowedModels({ models: { allowed: ['a', 5] } })).toBeNull();
    expect(declaredAllowedModels({ models: { allowed: [' kimi-k3.1-pro ', 'deepseek-v4.1-flash', 'kimi-k3.1-pro'] } })).toEqual([
      'kimi-k3.1-pro',
      'deepseek-v4.1-flash',
    ]);
  });
});
