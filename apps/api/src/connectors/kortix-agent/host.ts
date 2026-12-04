/**
 * Kortix's own MCP servers: Kortix Vault, the password manager and
 * authenticator an agent uses as its own; Kortix Agentic Payments, the payment
 * cards people give an agent (./payments.ts); Kortix Toolbox (paid tools, no
 * sign-in); and `kortix` (the Kortix API itself, acting as the caller). Served
 * by this API in-process, like the
 * Google servers (../google/host.ts): `../egress.ts` hands every request for
 * {@link KORTIX_AGENT_MCP_ORIGIN} to `dispatchKortixAgentMcp`, and the name
 * does not resolve in DNS, so a request that bypassed the egress fails closed.
 *
 * They are ordinary `mcp` connectors: grants, tool rules, approvals, held
 * calls and the audit log apply as for any connector. Each account's
 * credential is its own encrypted state (./state.ts); the model never sees it.
 */

export const KORTIX_AGENT_MCP_ORIGIN = 'https://agent.mcp.kortix.com';

/**
 * The calling session, as the gateway knows it. The gateway sets it on every
 * request to these servers, after any header a connector declares, so a
 * caller can never name another session. Empty outside a session.
 */
export const KORTIX_CALLER_SESSION_HEADER = 'x-kortix-caller-session';

export const KORTIX_AGENT_SERVICES = ['vault', 'payments', 'kortix', 'toolbox'] as const;
export type KortixAgentService = (typeof KORTIX_AGENT_SERVICES)[number];

const SERVICE_SET: ReadonlySet<string> = new Set(KORTIX_AGENT_SERVICES);

/** Kortix Toolbox's connector slug: a platform connector in every project (sync.ts). */
export const TOOLBOX_CONNECTOR_SLUG = 'kortix_toolbox';

/** Earlier names of a service: the Vault was Kortix Vault until 2026-12-02. */
const SERVICE_ALIASES: Readonly<Record<string, KortixAgentService>> = { authenticator: 'vault' };

/** The connector slug each service installs as. */
export const KORTIX_AGENT_SLUGS: Record<KortixAgentService, string> = {
  vault: 'kortix_vault',
  kortix: 'kortix',
  toolbox: TOOLBOX_CONNECTOR_SLUG,
  payments: 'kortix_payments',
};

/** Each service's name, as people read it. */
export const KORTIX_AGENT_TITLES: Record<KortixAgentService, string> = {
  vault: 'Kortix Vault',
  payments: 'Kortix Agentic Payments',
  kortix: 'Kortix',
  toolbox: 'Kortix Toolbox',
};

export function kortixAgentMcpUrl(service: KortixAgentService): string {
  return `${KORTIX_AGENT_MCP_ORIGIN}/${service}`;
}

/** The service a Kortix agent MCP URL names, or `null` for any other URL. */
export function kortixAgentServiceForUrl(url: string | URL): KortixAgentService | null {
  let parsed: URL;
  try {
    parsed = typeof url === 'string' ? new URL(url) : url;
  } catch {
    return null;
  }
  if (parsed.origin !== KORTIX_AGENT_MCP_ORIGIN || parsed.search || parsed.hash) return null;
  const service = parsed.pathname.replace(/^\/+|\/+$/g, '');
  if (SERVICE_SET.has(service)) return service as KortixAgentService;
  return SERVICE_ALIASES[service] ?? null;
}

/** The platform connectors in every project (sync.ts `withPlatformConnectors`), by slug. */
const PLATFORM_CONNECTOR_SERVICES: Readonly<Record<string, KortixAgentService>> = { kortix: 'kortix', [TOOLBOX_CONNECTOR_SLUG]: 'toolbox' };

/**
 * The kortix.yaml entry a platform connector gets when a person first saves a
 * rule on it: the slug, provider and server sync uses anyway. Null for any
 * other slug.
 */
export function platformConnectorEntry(slug: string): Record<string, unknown> | null {
  const service = PLATFORM_CONNECTOR_SERVICES[slug];
  return service ? { slug, provider: 'mcp', url: kortixAgentMcpUrl(service) } : null;
}

/**
 * Slugs only a Kortix agent server may take: kortix.yaml parsing and connector
 * writes refuse them for any other URL ({@link reservedKortixAgentSlugRefusal}),
 * so a gate may trust the slug alone. The Vault's also include its slug from
 * before 2026-12-02 (Agent Authenticator).
 */
const RESERVED_SLUGS: Readonly<Record<string, KortixAgentService>> = {
  'kortix-vault': 'vault',
  kortix_vault: 'vault',
  'kortix-agent-authenticator': 'vault',
  kortix_agent_authenticator: 'vault',
  'kortix-payments': 'payments',
  kortix_payments: 'payments',
};

const reservedService = (slug: string): KortixAgentService | null =>
  Object.prototype.hasOwnProperty.call(RESERVED_SLUGS, slug) ? RESERVED_SLUGS[slug]! : null;

/** Why `slug` may not name this connector, or null when it may. */
export function reservedKortixAgentSlugRefusal(slug: string, provider: string, url: string | null | undefined): string | null {
  const service = reservedService(slug);
  if (!service) return null;
  if (provider === 'mcp' && url && kortixAgentServiceForUrl(url) === service) return null;
  return `"${slug}" is reserved for ${KORTIX_AGENT_TITLES[service]}; install it with \`kortix connectors catalog install kortix:${KORTIX_AGENT_SLUGS[service]}\``;
}

/**
 * Every agent may call these connectors without a `connectors:` grant: which
 * vault or wallet it reaches is decided by the accounts' sharing (each agent's
 * own vault is shared with it alone; a wallet with the agents a person picks),
 * so a grant would protect nothing. Tool rules (Allow / Ask / Block per agent)
 * still apply.
 */
export const isPerCallerConnectorSlug = (slug: string): boolean => reservedService(slug) !== null;
