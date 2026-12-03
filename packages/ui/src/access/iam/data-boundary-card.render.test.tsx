import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import type { DataBoundaryStatus } from '@kortix/sdk';

import { DataBoundaryCard, dataBoundaryQueryKey } from './data-boundary-card';

const OFF: DataBoundaryStatus = {
  boundary: null,
  complete: false,
  parts: [{ id: 'models', name: 'AI models', state: 'open', detail: 'US providers.' }],
  blockers: [],
  can_change: true,
};

/** Renders the card with the status read already answered. */
const render = (status: DataBoundaryStatus) => {
  const client = new QueryClient();
  client.setQueryData(dataBoundaryQueryKey('A1'), status);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <DataBoundaryCard accountId="A1" />
    </QueryClientProvider>,
  );
};

/** The switch's opening tag. */
const switchTag = (html: string) => html.match(/<button[^>]*role="switch"[^>]*>/)?.[0] ?? '';

describe('DataBoundaryCard — the turn-on is a hard block while anything is listed', () => {
  test('blocked: the switch is disabled, the row says to remove the items first, and the sessions row offers Delete sessions', () => {
    const html = render({
      ...OFF,
      blockers: [
        { id: 'sandbox', message: '86 sessions keep their sandbox outside the EU (Daytona: 86).', count: 86 },
        { id: 'connector', message: 'The connector "Google Drive" is connected through Pipedream.' },
      ],
    });
    expect(switchTag(html)).toContain('disabled=""');
    expect(html).toContain('data-testid="data-boundary-blocked-hint"');
    expect(html).toContain('Remove the 2 items below first. Then you can turn it on.');
    expect(html).toContain('Remove these first');
    expect(html.match(/Delete sessions/g)).toHaveLength(1);
  });

  test('nothing listed: the switch is enabled, with no hint and no list', () => {
    const html = render(OFF);
    expect(switchTag(html)).not.toContain('disabled=""');
    expect(html).not.toContain('data-boundary-blocked-hint');
    expect(html).not.toContain('Delete sessions');
  });
});
