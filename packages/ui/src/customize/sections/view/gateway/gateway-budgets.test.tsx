import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

// `act` needs the flag React 18+ expects (the same line apps/web act tests set).
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

import type { GatewayBudgetRow, GatewayBudgetsResponse } from '@kortix/sdk';

/**
 * The budgets panel reads every meter, percentage and alert from that budget's
 * own `spent_usd` (KRTX-1725). It used to divide month-to-date spend by the
 * limit, so a $20/day budget with $15 today and $280 this month read
 * "1400% used" under "Budget exceeded" while the gateway admitted requests.
 *
 * Spend and limits read in credits (1 credit = $0.01); the API keeps USD.
 */

let data: GatewayBudgetsResponse;
// Every write the section sends, by hook: the POST and the PUT bodies.
const sent: { create: unknown[]; set: unknown[] } = { create: [], set: [] };
mock.module('@kortix/sdk/react', () => ({
  useGatewayBudgets: () => ({ data }),
  useCreateGatewayBudget: () => ({
    mutate: (input: unknown) => sent.create.push(input),
    isPending: false,
  }),
  useSetGatewayBudget: () => ({ mutate: (input: unknown) => sent.set.push(input), isPending: false }),
  useDeleteGatewayBudget: () => ({ mutate: () => {}, isPending: false }),
  // The model target reuses the Routing tab's picker.
  useProjectModels: () => [],
  modelKeyToWire: (model: { providerID: string; modelID: string }) =>
    `${model.providerID}/${model.modelID}`,
}));
// The dialog's shell renders through a portal, which the test renderer cannot
// traverse; the shell is not the subject, so render it inline and keep the
// segmented controls (the Tabs primitive) real.
const host = (tag: string) =>
  function Collaborator({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) {
    return React.createElement(tag, props, children);
  };
mock.module(
  '../../../../primitives/modal',
  () =>
    Object.fromEntries(
      ['Modal', 'ModalBody', 'ModalContent', 'ModalDescription', 'ModalFooter', 'ModalHeader', 'ModalTitle'].map(
        (name) => [name, host('div')],
      ),
    ),
);

const { GatewayBudgetSection, budgetLimitInput, budgetLimitUsd, budgetTargetsInput, partitionBudgets, perTaken } =
  await import('./gateway-budgets');

const RESET = '2026-10-14T00:00:00.000Z';
const budget = (row: Partial<GatewayBudgetRow>): GatewayBudgetRow => ({
  budget_id: crypto.randomUUID(),
  scope: 'project',
  subject_user_id: null,
  limit_usd: 20,
  period: 'day',
  action: 'block',
  period_start: '2026-10-13T00:00:00.000Z',
  resets_at: RESET,
  ...row,
});

function text(): string {
  return renderToStaticMarkup(<GatewayBudgetSection projectId="p1" canWrite />)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

// The reset time is formatted in the viewer's zone: pin it. ICU versions join
// the date and the time with ", " or " at ".
const resets = (day: string) => new RegExp(`Resets ${day}(,| at) 12:00 AM UTC`);
let zone: string | undefined;
beforeAll(() => {
  zone = process.env.TZ;
  process.env.TZ = 'UTC';
});
afterAll(() => {
  // Bun keeps its Intl default zone after `delete process.env.TZ`: reassign.
  process.env.TZ = zone ?? 'UTC';
});

describe('GatewayBudgetSection', () => {
  test('a $20/day budget with $15 today and $280 this month reads 75% of the day, with no exceeded banner', () => {
    data = {
      project_spend: { requests: 900, cost: 280 },
      budgets: [budget({ spent_usd: 15 })],
      members: [],
    };
    const out = text();
    expect(out).toContain('1,500 of 2,000 credits today · Blocks requests at the limit');
    expect(renderToStaticMarkup(<GatewayBudgetSection projectId="p1" canWrite />)).toContain(
      'aria-valuenow="75"',
    );
    expect(out).toMatch(resets('Oct 14'));
    expect(out).not.toContain('Budget exceeded');
    expect(out).not.toContain('Approaching budget');
    expect(out).not.toContain('28,000');
    expect(out).not.toContain('$');
  });

  test("a member cap reads the spend of its own period, not the member's month", () => {
    data = {
      project_spend: { requests: 900, cost: 280 },
      budgets: [budget({ scope: 'member', subject_user_id: 'u1', limit_usd: 5, spent_usd: 1 })],
      members: [{ user_id: 'u1', email: 'alice@example.test', requests: 300, cost: 50, tokens: 1 }],
    };
    const out = text();
    expect(out).toContain('alice@example.test 100 20% of 500 credits');
    expect(out).not.toContain('Budget exceeded');
    expect(out).not.toContain('Approaching budget');
  });

  test('an exhausted member cap and an approaching weekly cap alert with their reset time', () => {
    data = {
      project_spend: { requests: 900, cost: 280 },
      budgets: [
        budget({ scope: 'member', subject_user_id: 'u1', limit_usd: 5, spent_usd: 6 }),
        budget({
          scope: 'project',
          limit_usd: 100,
          period: 'week',
          action: 'warn',
          spent_usd: 85,
          resets_at: '2026-10-19T00:00:00.000Z',
        }),
      ],
      members: [{ user_id: 'u1', email: 'alice@example.test', requests: 300, cost: 6, tokens: 1 }],
    };
    const out = text();
    expect(out).toContain('Budget exceeded');
    expect(out).toMatch(
      new RegExp(`alice@example\\.test — over limit · ${resets('Oct 14').source}`),
    );
    expect(out).toMatch(new RegExp(`Workspace — 85% used · ${resets('Oct 19').source}`));
    expect(out).toContain('8,500 of 10,000 credits this week · Warns at the limit, never blocks');
    expect(out).toContain('alice@example.test 600 120% of 500 credits');
  });

  test("a member cap with no spend this month alerts with its member's email and keeps a row to edit it", () => {
    data = {
      project_spend: { requests: 0, cost: 0 },
      budgets: [
        budget({
          scope: 'member',
          subject_user_id: 'u2',
          subject_email: 'quiet@example.test',
          period: 'week',
          limit_usd: 10,
          spent_usd: 9,
        }),
      ],
      members: [],
    };
    const out = text();
    expect(out).toContain('Approaching budget');
    expect(out).toContain('quiet@example.test — 90% used');
    expect(out).not.toContain('A member');
    // The row carries the cap and its Remove control.
    expect(out).toContain('quiet@example.test 900 90% of 1,000 credits Edit cap Remove');
  });

  describe('a server older than KRTX-1725 sends no spent_usd', () => {
    test('a monthly project cap reads month-to-date spend, so an exceeded cap still says so', () => {
      data = {
        project_spend: { requests: 900, cost: 60 },
        budgets: [budget({ period: 'month', limit_usd: 50, spent_usd: undefined })],
        members: [],
      };
      const out = text();
      expect(out).toContain('6,000 of 5,000 credits this month · Blocks requests at the limit');
      expect(out).toContain('Budget exceeded');
      expect(out).toContain('Workspace — over limit');
    });

    test("a monthly member cap reads the member's month-to-date spend", () => {
      data = {
        project_spend: { requests: 900, cost: 60 },
        budgets: [
          budget({
            scope: 'member',
            subject_user_id: 'u1',
            period: 'month',
            limit_usd: 5,
            spent_usd: undefined,
          }),
        ],
        members: [
          { user_id: 'u1', email: 'alice@example.test', requests: 3, cost: 4.5, tokens: 1 },
        ],
      };
      const out = text();
      expect(out).toContain('alice@example.test 450 90% of 500 credits');
      expect(out).toContain('alice@example.test — 90% used');
    });

    test('a daily cap shows its limit with no spend, percentage, meter or alert: its spend is unknown', () => {
      data = {
        project_spend: { requests: 900, cost: 280 },
        budgets: [budget({ limit_usd: 20, spent_usd: undefined })],
        members: [],
      };
      const markup = renderToStaticMarkup(<GatewayBudgetSection projectId="p1" canWrite />);
      const out = text();
      expect(out).toContain('2,000 credits per day · Blocks requests at the limit');
      expect(out).not.toContain('% used');
      expect(out).not.toContain('$');
      expect(out).not.toContain('Budget exceeded');
      expect(out).not.toContain('Approaching budget');
      expect(markup).not.toContain('role="meter"');
    });
  });
});

describe('the budget dialog takes credits and sends USD', () => {
  test('a limit typed in credits is sent as limit_usd = credits / 100', () => {
    expect(budgetLimitUsd('5000')).toBe(50);
    expect(budgetLimitUsd('150')).toBe(1.5);
    expect(budgetLimitUsd('1')).toBe(0.01);
  });

  test('an empty or zero limit is not a limit', () => {
    expect(budgetLimitUsd('')).toBeNull();
    expect(budgetLimitUsd('0')).toBeNull();
  });

  test('an existing budget prefills its USD limit as whole credits', () => {
    expect(budgetLimitInput({ limit_usd: 20 })).toBe('2000');
    expect(budgetLimitInput({ limit_usd: 12.345 })).toBe('1235');
    expect(budgetLimitInput(null)).toBe('');
  });
});

describe('the budget dialog’s segmented controls', () => {
  test('Period and At limit are the design system’s tabs, named by their labels', async () => {
    data = { project_spend: { requests: 0, cost: 0 }, budgets: [], members: [] };
    let renderer: ReactTestRenderer | undefined;
    await act(async () => {
      renderer = create(<GatewayBudgetSection projectId="p1" canWrite />);
    });
    if (!renderer) throw new Error('Renderer was not created');
    const setBudget = renderer.root
      .findAllByType('button')
      .find((node) => node.children.includes('Set budget'));
    expect(setBudget).toBeDefined();
    if (!setBudget) throw new Error('Missing button: Set budget');
    await act(async () => setBudget.props.onClick());
    // The two segmented controls render as real tabs: a named tablist whose
    // triggers are the choices the dialog takes (KRTX-4630 keeps the old
    // "comes from the design system" pin as a render assertion). `asChild`
    // composition reports each element twice (composite + host); host nodes
    // only.
    const isHost = (node: { type: unknown }) => typeof node.type === 'string';
    const lists = renderer.root
      .findAll((node) => node.props.role === 'tablist')
      .filter(isHost);
    expect(lists.map((node) => node.props['aria-label'])).toEqual(['Period', 'At limit']);
    const triggers = renderer.root
      .findAll((node) => node.props.role === 'tab')
      .filter(isHost);
    expect(triggers.map((node) => node.props.children)).toEqual([
      'Hourly',
      'Daily',
      'Weekly',
      'Monthly',
      'Total',
      'Block',
      'Warn only',
    ]);
  });
});

describe('targeted budgets', () => {
  test('an "each session" agent budget names its agent, reads its highest session and lists the top spenders', () => {
    data = {
      project_spend: { requests: 10, cost: 30 },
      budgets: [
        budget({
          agent: 'newsletter',
          per: 'session',
          limit_usd: 20,
          spent_usd: 17,
          top: [
            { value: 'session-aaaaaaaaaaaa-rest', spent_usd: 17 },
            { value: 'session-b', spent_usd: 4 },
          ],
          origin: 'runtime',
        }),
      ],
      members: [],
    };
    const out = text();
    expect(out).toContain('Targeted budgets Add budget');
    expect(out).toContain('Agent “newsletter” · each session Highest: 1,700 of 2,000 credits today Edit Remove');
    expect(out).toContain('Blocks requests at the limit · ');
    expect(out).toContain('Most spend: session-aaaa 1,700 · session-b 400');
    // The workspace itself has no cap: the agent budget is not it.
    expect(out).toContain('No cap · spend is unlimited');
    expect(out).toContain('Approaching budget');
    expect(out).toContain('Agent “newsletter” · each session — 85% used');
  });

  test('"each member" names the members by email, and a total budget never resets', () => {
    data = {
      project_spend: { requests: 10, cost: 30 },
      budgets: [
        budget({
          model: 'glm-5',
          per: 'member',
          period: 'total',
          resets_at: undefined,
          limit_usd: 100,
          spent_usd: 10,
          top: [{ value: 'u1', spent_usd: 10 }],
        }),
      ],
      members: [{ user_id: 'u1', email: 'alice@example.test', requests: 3, cost: 10, tokens: 1 }],
    };
    const out = text();
    expect(out).toContain('Model “glm-5” · each member Highest: 1,000 of 10,000 credits in total');
    expect(out).toContain('Blocks requests at the limit · Never resets');
    expect(out).toContain('Most spend: alice@example.test 1,000');
  });

  test('a budget declared in kortix.yaml is read-only: no Edit, no Remove, and says where it is declared', () => {
    data = {
      project_spend: { requests: 0, cost: 0 },
      budgets: [
        budget({ trigger: 'daily-digest', source: 'trigger', origin: 'declared', spent_usd: 1 }),
        budget({ origin: 'declared', period: 'month', limit_usd: 50, spent_usd: 5 }),
      ],
      members: [],
    };
    const out = text();
    expect(out).toContain(
      'Trigger “daily-digest” · Triggers 100 of 2,000 credits today Declared in kortix.yaml',
    );
    // The declared workspace cap keeps its panel, without Remove or Edit budget.
    expect(out).toContain('500 of 5,000 credits this month · Blocks requests at the limit');
    expect(out).not.toContain('Edit budget');
    expect(out).not.toContain(' Edit ');
    expect(out).not.toContain('Remove');
    expect(out.match(/Declared in kortix\.yaml/g)?.length).toBe(2);
  });

  test('a read-only viewer sees targeted budgets with no Add budget', () => {
    data = {
      project_spend: { requests: 0, cost: 0 },
      budgets: [budget({ model: 'glm-5', spent_usd: 1 })],
      members: [],
    };
    const out = renderToStaticMarkup(<GatewayBudgetSection projectId="p1" />).replace(/<[^>]+>/g, ' ');
    expect(out).toContain('Model “glm-5”');
    expect(out).not.toContain('Add budget');
    expect(out).not.toContain('Remove');
  });

  test('the workspace panel and member rows take one plain budget each; every other budget is a targeted row', () => {
    const runtime = budget({ period: 'month' });
    const second = budget({ period: 'day' });
    const member = budget({ scope: 'member', subject_user_id: 'u1' });
    const agent = budget({ agent: 'a' });
    const groups = partitionBudgets([second, runtime, member, agent].map((b, i) => ({
      ...b,
      origin: i === 0 ? 'declared' : 'runtime',
    })));
    expect(groups.project?.budget_id).toBe(runtime.budget_id);
    expect(groups.members.get('u1')?.budget_id).toBe(member.budget_id);
    expect(groups.others.map((b) => b.budget_id)).toEqual([second.budget_id, agent.budget_id]);
  });
});

describe('the Add budget dialog', () => {
  const draft = { memberId: null, model: null, agent: '', trigger: '', source: null, per: null };

  test('names every target, null when unset, so an edit clears a removed target', () => {
    expect(budgetTargetsInput({ ...draft, agent: ' newsletter ', source: 'trigger', per: 'session' })).toEqual({
      scope: 'project',
      subject_user_id: null,
      model: null,
      agent: 'newsletter',
      trigger: null,
      source: 'trigger',
      per: 'session',
    });
    expect(budgetTargetsInput({ ...draft, memberId: 'u1', model: 'glm-5' })).toMatchObject({
      scope: 'member',
      subject_user_id: 'u1',
      model: 'glm-5',
    });
  });

  test('a target takes its own dimension out of the split', () => {
    expect([...perTaken({ ...draft, memberId: 'u1', agent: 'a' })].sort()).toEqual(['agent', 'member']);
    expect([...perTaken(draft, 'session-1')]).toEqual(['session']);
    expect(perTaken({ ...draft, agent: '  ' }).size).toBe(0);
  });

  async function open(label: string) {
    let renderer: ReactTestRenderer | undefined;
    await act(async () => {
      renderer = create(<GatewayBudgetSection projectId="p1" canWrite />);
    });
    if (!renderer) throw new Error('Renderer was not created');
    const button = renderer.root
      .findAllByType('button')
      .find((node) => node.children.includes(label));
    if (!button) throw new Error(`Missing button: ${label}`);
    await act(async () => button.props.onClick());
    return renderer;
  }
  const field = (renderer: ReactTestRenderer, id: string) =>
    renderer.root.findAll((node) => node.type === 'input' && node.props.id === id)[0]!;
  const type = async (renderer: ReactTestRenderer, id: string, value: string) =>
    act(async () => field(renderer, id).props.onChange({ target: { value } }));
  type Node = ReactTestRenderer['root'];
  const textOf = (node: Node | string): string =>
    typeof node === 'string' ? node : node.children.map((child) => textOf(child as Node | string)).join('');
  const click = async (renderer: ReactTestRenderer, label: string) => {
    const button = renderer.root
      .findAll((node) => node.type === 'button' && node.props.disabled !== true)
      .find((node) => textOf(node).includes(label));
    if (!button) throw new Error(`Missing button: ${label}`);
    await act(async () => button.props.onClick());
  };

  test('Add budget creates a budget with its limit in USD and every target (POST)', async () => {
    data = { project_spend: { requests: 0, cost: 0 }, budgets: [], members: [] };
    sent.create.length = 0;
    sent.set.length = 0;
    const renderer = await open('Add budget');
    await type(renderer, 'budget-limit', '2000');
    await type(renderer, 'budget-agent', 'newsletter');
    await type(renderer, 'budget-trigger', 'daily-digest');
    await click(renderer, 'Save budget');
    expect(sent.set).toEqual([]);
    expect(sent.create).toEqual([
      {
        limit_usd: 20,
        period: 'month',
        action: 'block',
        scope: 'project',
        subject_user_id: null,
        model: null,
        agent: 'newsletter',
        trigger: 'daily-digest',
        source: null,
        per: null,
      },
    ]);
  });

  test('Edit changes the targeted budget by its budget_id (PUT)', async () => {
    const row = budget({ agent: 'newsletter', per: 'session', period: 'week', limit_usd: 20, spent_usd: 1 });
    data = { project_spend: { requests: 0, cost: 0 }, budgets: [row], members: [] };
    sent.create.length = 0;
    sent.set.length = 0;
    const renderer = await open('Edit');
    expect(field(renderer, 'budget-limit').props.value).toBe('2000');
    expect(field(renderer, 'budget-agent').props.value).toBe('newsletter');
    await type(renderer, 'budget-limit', '3000');
    await type(renderer, 'budget-agent', '');
    await click(renderer, 'Save budget');
    expect(sent.create).toEqual([]);
    expect(sent.set).toEqual([
      {
        budget_id: row.budget_id,
        limit_usd: 30,
        period: 'week',
        action: 'block',
        scope: 'project',
        subject_user_id: null,
        model: null,
        agent: null,
        trigger: null,
        source: null,
        per: 'session',
      },
    ]);
  });
});
