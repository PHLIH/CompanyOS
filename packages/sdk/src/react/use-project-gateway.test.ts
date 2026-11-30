import { beforeEach, describe, expect, mock, test } from "bun:test";
import { qk } from "./query-keys";

let invalidated: (readonly unknown[])[] = [];
let requests: { url: string; method: string; body: unknown }[] = [];
mock.module("@tanstack/react-query", () => ({
  useQuery: (config: Record<string, unknown>) => config,
  useInfiniteQuery: (config: Record<string, unknown>) => config,
  useMutation: (config: Record<string, unknown>) => config,
  useQueryClient: () => ({
    invalidateQueries: (opts: { queryKey: readonly unknown[] }) => invalidated.push(opts.queryKey),
  }),
}));

const { configureKortix } = await import("../core/http/config");
const { useCreateGatewayBudget, useDeleteGatewayBudget, useSetGatewayBudget } = await import("./use-project-gateway");

configureKortix({ backendUrl: "http://test.local", getToken: async () => "tok" });

beforeEach(() => {
  invalidated = [];
  requests = [];
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    requests.push({ url: String(url), method: opts.method ?? "GET", body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify({ ok: true, budget_id: "B1" }), {
      status: 201,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
});

describe("gateway budget mutations", () => {
  test("useCreateGatewayBudget POSTs the budget and refreshes the budget list", async () => {
    const mutation = useCreateGatewayBudget("P1") as any;
    const result = await mutation.mutationFn({ limit_usd: 3, period: "total", agent: "newsletter" });
    expect(requests).toEqual([
      {
        url: "http://test.local/workspaces/P1/gateway/budgets",
        method: "POST",
        body: { limit_usd: 3, period: "total", agent: "newsletter" },
      },
    ]);
    expect(result).toEqual({ ok: true, budget_id: "B1" });
    mutation.onSuccess();
    expect(invalidated).toEqual([qk.project.gatewayBudgets("P1")]);
  });

  test("useSetGatewayBudget patches by budget id and refreshes the budget list", async () => {
    const mutation = useSetGatewayBudget("P1") as any;
    await mutation.mutationFn({ budget_id: "B1", limit_usd: 9 });
    expect(requests[0]).toMatchObject({ method: "PUT", body: { budget_id: "B1", limit_usd: 9 } });
    mutation.onSuccess();
    expect(invalidated).toEqual([qk.project.gatewayBudgets("P1")]);
  });

  test("useDeleteGatewayBudget refreshes the budget list", () => {
    (useDeleteGatewayBudget("P1") as any).onSuccess();
    expect(invalidated).toEqual([qk.project.gatewayBudgets("P1")]);
  });
});
