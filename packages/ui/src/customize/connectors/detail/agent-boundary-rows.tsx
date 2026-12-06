'use client';

import type { ConnectorPolicyAction, ConnectorPolicyRule } from '@kortix/sdk';

import { useTranslations } from '../../../i18n';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../../primitives/select';
import { cn } from '../../../internal/lib/utils';
import { ToolPolicyControl } from '../tools/tool-policy-control';
import type { PolicyChoice } from '../tools/tool-policy';

/** The boundary keys in an agent's rule set on `kortix` (apps/api iam/kortix-rules.ts `decideAgentBoundary`). */
export const SELF_KEY = '@self';
export const OTHERS_KEY = '@agents';
export const agentKey = (name: string) => `${OTHERS_KEY}.${name.toLowerCase()}`;

/** The rule a set holds for one boundary key, or `'default'`. Case-insensitive, like the engine. */
export function boundaryChoice(rules: readonly ConnectorPolicyRule[], key: string): PolicyChoice {
  return rules.find((rule) => rule.match.toLowerCase() === key)?.action ?? 'default';
}

/**
 * The agents a set names one by one (`@agents.<name>`, lower case), in the
 * order of `agents`; a name kortix.yaml no longer declares comes last, so its
 * rule stays visible and can be reset.
 */
export function namedAgents(rules: readonly ConnectorPolicyRule[], agents: readonly { name: string }[]): string[] {
  const named = new Set(
    rules.map((rule) => rule.match.toLowerCase()).filter((match) => match.startsWith(`${OTHERS_KEY}.`)).map((match) => match.slice(OTHERS_KEY.length + 1)),
  );
  const order = new Map(agents.map((agent, index) => [agent.name.toLowerCase(), index]));
  return [...named].sort((a, b) => (order.get(a) ?? agents.length) - (order.get(b) ?? agents.length) || a.localeCompare(b));
}

/**
 * Which agents this agent may configure: itself (default Allow), every other
 * agent (default Ask, so a person approves each change), and single agents by
 * name. The API, the `kortix` connector and change-request merges read the
 * same rules. Edits stage in the rules editor's draft.
 */
export function AgentBoundaryRows({
  agentLabel,
  rules,
  others,
  pendingKeys,
  disabled,
  onChange,
}: {
  agentLabel: string;
  /** The draft rules of the agent's set. */
  rules: readonly ConnectorPolicyRule[];
  /** Every other agent in the workspace. */
  others: readonly { name: string; label: string }[];
  pendingKeys: ReadonlySet<string>;
  disabled: boolean;
  onChange: (key: string, choice: PolicyChoice) => void;
}) {
  const t = useTranslations('agentRole');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const othersChoice = boundaryChoice(rules, OTHERS_KEY);
  const othersDecide: ConnectorPolicyAction = othersChoice === 'default' ? 'require_approval' : othersChoice;
  const named = namedAgents(rules, others);
  const addable = others.filter((agent) => !named.includes(agent.name.toLowerCase()));
  const labelOf = (name: string) => others.find((agent) => agent.name.toLowerCase() === name)?.label ?? name;
  const control = (key: string, label: string, defaultAction: ConnectorPolicyAction) => (
    <ToolPolicyControl
      label={label}
      value={boundaryChoice(rules, key)}
      onChange={(next) => onChange(key, next)}
      disabled={disabled}
      defaultAction={defaultAction}
      defaultNote={tI18nComplete.raw('text21b111cbfe6e')}
      resetLabel={tI18nComplete.raw('textdaee7606b339')}
      resetHint={tI18nComplete.raw('textbc5b45ae7b60')}
    />
  );
  const row = (key: string, title: string, help: string | null, defaultAction: ConnectorPolicyAction) => (
    <li key={key} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-2.5" data-testid={`agent-boundary-${key}`}>
      <div className="flex min-w-0 flex-1 basis-56 items-start gap-2">
        <span className="flex h-5 shrink-0 items-center">
          <span className={cn('size-1.5 rounded-full', boundaryChoice(rules, key) !== 'default' && 'bg-foreground')} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-foreground text-sm font-medium wrap-break-word">
            {title}
            {pendingKeys.has(key) ? <span className="text-muted-foreground ml-2 text-xs font-normal">{t('boundaryUnsaved')}</span> : null}
          </p>
          {help ? <p className="text-muted-foreground text-xs text-pretty">{help}</p> : null}
        </div>
      </div>
      {control(key, title, defaultAction)}
    </li>
  );

  return (
    <section className="space-y-2" data-testid="agent-boundary">
      <div className="space-y-0.5">
        <p className="text-foreground text-sm font-medium">{t('boundaryTitle')}</p>
        <p className="text-muted-foreground text-xs text-pretty">{t('boundaryDescription', { agent: agentLabel })}</p>
      </div>
      <ul className="border-border divide-border divide-y rounded-md border px-4">
        {row(SELF_KEY, t('configureSelf'), t('configureSelfHelp'), 'always_run')}
        {row(OTHERS_KEY, t('configureOthers'), t('configureOthersHelp'), 'require_approval')}
        {named.map((name) => row(agentKey(name), t('configureAgent', { agent: labelOf(name) }), null, othersDecide))}
        {addable.length > 0 ? (
          <li className="flex items-center justify-end py-2.5">
            <Select value="" onValueChange={(name) => onChange(agentKey(name), othersDecide === 'always_run' ? 'block' : 'always_run')} disabled={disabled}>
              <SelectTrigger aria-label={t('addAgent')} className="h-8 w-56" data-testid="agent-boundary-add">
                <SelectValue placeholder={t('addAgent')} />
              </SelectTrigger>
              <SelectContent align="end">
                {addable.map((agent) => (
                  <SelectItem key={agent.name} value={agent.name}>
                    {agent.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </li>
        ) : null}
      </ul>
    </section>
  );
}
