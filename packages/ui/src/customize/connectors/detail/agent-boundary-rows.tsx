'use client';

import type { ConnectorPolicyAction, ConnectorPolicyRule } from '@kortix/sdk';
import type { ReactNode } from 'react';

import { useTranslations } from '../../../i18n';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../../primitives/select';
import { cn } from '../../../internal/lib/utils';
import { ToolPolicyControl } from '../tools/tool-policy-control';
import type { PolicyChoice } from '../tools/tool-policy';

/** The boundary keys in an agent's rule set on `kortix` (apps/api iam/kortix-rules.ts `decideAgentBoundary`). */
export const SELF_KEY = '@self';
export const OTHERS_KEY = '@agents';
export const CALL_KEY = '@call';
export const agentKey = (name: string, prefix: string = OTHERS_KEY) => `${prefix}.${name.toLowerCase()}`;

/** The rule a set holds for one boundary key, or `'default'`. Case-insensitive, like the engine. */
export function boundaryChoice(rules: readonly ConnectorPolicyRule[], key: string): PolicyChoice {
  return rules.find((rule) => rule.match.toLowerCase() === key)?.action ?? 'default';
}

/**
 * The agents a set names one by one under `prefix` (`@agents.<name>` or
 * `@call.<name>`, lower case), in the order of `agents`; a name kortix.yaml no
 * longer declares comes last, so its rule stays visible and can be reset.
 */
export function namedAgents(rules: readonly ConnectorPolicyRule[], agents: readonly { name: string }[], prefix: string = OTHERS_KEY): string[] {
  const named = new Set(
    rules.map((rule) => rule.match.toLowerCase()).filter((match) => match.startsWith(`${prefix}.`)).map((match) => match.slice(prefix.length + 1)),
  );
  const order = new Map(agents.map((agent, index) => [agent.name.toLowerCase(), index]));
  return [...named].sort((a, b) => (order.get(a) ?? agents.length) - (order.get(b) ?? agents.length) || a.localeCompare(b));
}

/**
 * What this agent may do to other agents. Configuring: itself (default
 * Allow), every other agent (default Block), single agents by name. Calling
 * (starting, prompting or waking another agent's session, firing its
 * trigger): every other agent (default Allow; Block for a run with no person
 * behind it), single agents by name; it always calls itself. The API, the
 * CLI, the `kortix` connector, the agent tool and change-request merges read
 * the same rules. Edits stage in the rules editor's draft.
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
  /** The rows for every other agent and for agents by name, under one key prefix. */
  const othersRows = (prefix: string, defaultAction: ConnectorPolicyAction, title: string, help: string, named: (agent: string) => string) => {
    const choice = boundaryChoice(rules, prefix);
    const decides: ConnectorPolicyAction = choice === 'default' ? defaultAction : choice;
    const listed = namedAgents(rules, others, prefix);
    const addable = others.filter((agent) => !listed.includes(agent.name.toLowerCase()));
    return [
      row(prefix, title, help, defaultAction),
      ...listed.map((name) => row(agentKey(name, prefix), named(labelOf(name)), null, decides)),
      addable.length > 0 ? (
        <li key={`${prefix}-add`} className="flex items-center justify-end py-2.5">
          <Select value="" onValueChange={(name) => onChange(agentKey(name, prefix), decides === 'always_run' ? 'block' : 'always_run')} disabled={disabled}>
            <SelectTrigger aria-label={t('addAgent')} className="h-8 w-56" data-testid={`agent-boundary-add-${prefix.slice(1)}`}>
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
      ) : null,
    ];
  };
  const list = (testId: string, title: string, description: string, rows: ReactNode) => (
    <section className="space-y-2" data-testid={testId}>
      <div className="space-y-0.5">
        <p className="text-foreground text-sm font-medium">{title}</p>
        <p className="text-muted-foreground text-xs text-pretty">{description}</p>
      </div>
      <ul className="border-border divide-border divide-y rounded-md border px-4">{rows}</ul>
    </section>
  );

  return (
    <div className="space-y-6" data-testid="agent-boundary">
      {list(
        'agent-boundary-configure',
        t('boundaryTitle'),
        t('boundaryDescription', { agent: agentLabel }),
        <>
          {row(SELF_KEY, t('configureSelf'), t('configureSelfHelp'), 'always_run')}
          {othersRows(OTHERS_KEY, 'block', t('configureOthers'), t('configureOthersHelp'), (agent) => t('configureAgent', { agent }))}
        </>,
      )}
      {list(
        'agent-boundary-call',
        t('callTitle'),
        t('callDescription', { agent: agentLabel }),
        othersRows(CALL_KEY, 'always_run', t('callOthers'), t('callOthersHelp'), (agent) => t('callAgent', { agent })),
      )}
    </div>
  );
}
