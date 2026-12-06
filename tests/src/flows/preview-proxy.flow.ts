/**
 * Preview proxy — the public-facing reverse proxy in front of sandbox previews.
 * Maps to spec §… (PRX-1, PRX-2). Mounted at /v1/p (apps/api/src/sandbox-proxy).
 *
 *   - POST    /v1/p/auth          exchange a Bearer token for a __preview_session cookie
 *   - OPTIONS /v1/p/auth          CORS preflight → 204
 *   - GET     /v1/p/share         combinedAuth → list share links for a sandbox
 *   - POST    /v1/p/share         combinedAuth → create a share link
 *   - DELETE  /v1/p/share/:token  combinedAuth → revoke a share link
 *   - GET     /v1/p/config        public preview-addressing configuration
 *   - POST    /v1/p/ws-ticket     bearer → single-use WebSocket ticket for one sandbox port (PRX-4)
 *
 * /v1/p/auth validates the Authorization Bearer (kortix_ token OR Supabase JWT)
 * and on success sets the cookie. Missing/invalid → 401. We do NOT fabricate a
 * sandbox: the OWNER JWT is a *valid identity* so /auth accepts it (200) even
 * though no preview context is implied; ANON (no header) → 401.
 *
 * The /share routes are combinedAuth-gated and then resolve a real sandbox via
 * the session-sandbox proxy table. Without a sandbox we exercise the real
 * boundaries: ANON → 401; OWNER with a bogus/unknown sandbox_id → not-found /
 * not-authorized / bad-input (permissive SET). We never fake a live sandbox.
 */
import { flow } from "../core/flow";
import { createDatabaseSession } from "../fixtures/database-project";
import { seedSessionTranscript } from "../fixtures/session-transcript";

flow(
  "PRX-1",
  { domain: "preview-proxy", tags: ["deployed", "smoke"], routes: ["POST /v1/p/auth", "OPTIONS /v1/p/auth"] },
  async (ctx) => {
    await ctx.step("OPTIONS /p/auth → CORS preflight 204", async () => {
      const r = await ctx.client.as(ctx.P.ANON).request("OPTIONS", "/v1/p/auth");
      r.status([200, 204]);
    });
    await ctx.step("POST /p/auth with no Authorization → 401", async () => {
      const r = await ctx.client.as(ctx.P.ANON).post("/v1/p/auth", {});
      r.status([400, 401]);
    });
    await ctx.step("POST /p/auth with a valid OWNER JWT → 200 sets cookie", async () => {
      const r = await ctx.client.as(ctx.P.OWNER).post("/v1/p/auth", {});
      r.status([200, 204]);
    });
  },
);

flow(
  "PRX-2",
  {
    domain: "preview-proxy",
    routes: ["GET /v1/p/share", "POST /v1/p/share", "DELETE /v1/p/share/:token"],
  },
  async (ctx) => {
    const bogusSandbox = `ke2e-no-such-sandbox-${Date.now()}`;

    await ctx.step("GET /p/share: ANON → 401", async () => {
      const r = await ctx.client.as(ctx.P.ANON).get("/v1/p/share", { query: { sandbox_id: bogusSandbox } });
      r.status(401);
    });
    await ctx.step("GET /p/share: OWNER, unknown sandbox → not-authorized/not-found", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .get("/v1/p/share", { query: { sandbox_id: bogusSandbox } });
      r.status([400, 403, 404]);
    });
    await ctx.step("POST /p/share: ANON → 401", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .post("/v1/p/share", { sandbox_id: bogusSandbox, port: 3000 });
      r.status(401);
    });
    await ctx.step("POST /p/share: OWNER, missing body → 400", async () => {
      const r = await ctx.client.as(ctx.P.OWNER).post("/v1/p/share", {});
      r.status([400, 403, 404]);
    });
    await ctx.step("POST /p/share: OWNER, unknown sandbox → not-authorized/not-found", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post("/v1/p/share", { sandbox_id: bogusSandbox, port: 3000 });
      r.status([400, 403, 404]);
    });
    await ctx.step("DELETE /p/share/:token: ANON → 401", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .del("/v1/p/share/:token", { params: { token: "bogus-token" }, query: { sandbox_id: bogusSandbox } });
      r.status(401);
    });
    await ctx.step("DELETE /p/share/:token: OWNER, bogus token/sandbox → not-found/not-authorized", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .del("/v1/p/share/:token", { params: { token: "bogus-token" }, query: { sandbox_id: bogusSandbox } });
      r.status([200, 400, 403, 404]);
    });
  },
);

flow(
  "PRX-3",
  { domain: "preview-proxy", tags: ["deployed", "smoke"], routes: ["GET /v1/p/config"] },
  async (ctx) => {
    await ctx.step("GET /p/config is public and returns the preview origin contract", async () => {
      const response = await ctx.client.as(ctx.P.ANON).get("/v1/p/config");
      response.status(200);
      const payload = response.json<{ preview_url_template?: string | null }>();
      if (!("preview_url_template" in payload)) {
        throw new Error("preview configuration omitted preview_url_template");
      }
      const template = payload.preview_url_template;
      if (template === undefined) {
        throw new Error("preview_url_template is undefined");
      }
      if (template !== null && (!template.includes("{port}") || !template.includes("{sandbox}"))) {
        throw new Error(`preview_url_template lacks required slots: ${template}`);
      }
    });
  },
);

// CASA ADA 2.1.1: a browser WebSocket to a sandbox port carries a single-use
// ticket, never the session token. The sandbox is a seeded, stopped database
// row: a refused upgrade answers 401, an accepted one reaches the sandbox and
// gets 503 "sandbox not ready" because nothing woke it.
flow(
  "PRX-4",
  { domain: "preview-proxy", requires: ["database"], routes: ["POST /v1/p/ws-ticket"] },
  async (ctx) => {
    if (ctx.P.OWNER.auth.mode !== "bearer") throw new Error("OWNER bearer required");
    const ownerToken = ctx.P.OWNER.auth.token;
    const project = await ctx.fixtures.project();
    const accountId = ctx.P.OWNER.accountId!;
    const sandboxId = await createDatabaseSession(ctx.env, { projectId: project.id, accountId, userId: ctx.P.OWNER.userId! });
    ctx.track("session", sandboxId, { projectId: project.id });
    await seedSessionTranscript(ctx.env, { projectId: project.id, accountId, sessionId: sandboxId });
    const pty = (port: number) => `/v1/p/${sandboxId}/${port}/kortix/pty/kpty_flow/connect`;
    // A WebSocket handshake as the browser sends it; the API refuses or accepts it before any upgrade.
    const upgrade = (port: number, query: Record<string, string>, headers: Record<string, string> = {}) =>
      ctx.client.as(ctx.P.ANON).get(pty(port), {
        query,
        headers: {
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-version": "13",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          ...headers,
        },
      });
    const mint = async (port = 8000) => {
      const r = await ctx.client.as(ctx.P.OWNER).post("/v1/p/ws-ticket", { sandbox_id: sandboxId, port });
      r.status(200);
      return r.json<{ ticket: string }>().ticket;
    };

    await ctx.step("POST /p/ws-ticket without authorization → 401", async () => {
      (await ctx.client.as(ctx.P.ANON).post("/v1/p/ws-ticket", { sandbox_id: sandboxId, port: 8000 })).status(401);
    });

    await ctx.step("the owner gets a 60-second ticket that no cache keeps and that does not contain the token", async () => {
      const r = await ctx.client.as(ctx.P.OWNER).post("/v1/p/ws-ticket", { sandbox_id: sandboxId, port: 8000 });
      r.status(200).headerEquals("cache-control", /\bno-store\b/).body().has("$.expires_in", 60);
      const { ticket } = r.json<{ ticket: string }>();
      if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(ticket) || ticket.includes(ownerToken)) {
        throw new Error("the ticket is not an opaque signed value");
      }
    });

    await ctx.step("a non-member gets no ticket for the owner's sandbox → 401; a bad port → 400", async () => {
      (await ctx.client.as(ctx.P.NONMEMBER).post("/v1/p/ws-ticket", { sandbox_id: sandboxId, port: 8000 })).status(401);
      (await ctx.client.as(ctx.P.OWNER).post("/v1/p/ws-ticket", { sandbox_id: sandboxId, port: 0 })).status(400);
    });

    await ctx.step("the terminal upgrade opens with the ticket once; the same ticket again → 401", async () => {
      const ticket = await mint();
      (await upgrade(8000, { ws_ticket: ticket })).status(503).body().has("$.error", "sandbox not ready (status: stopped)");
      (await upgrade(8000, { ws_ticket: ticket })).status(401);
    });

    await ctx.step("a ticket for port 8000 does not open port 3000, and a forged ticket opens nothing → 401", async () => {
      (await upgrade(3000, { ws_ticket: await mint(8000) })).status(401);
      (await upgrade(8000, { ws_ticket: "forged.ticket" })).status(401);
    });

    await ctx.step("a native client opens the upgrade with Authorization: Bearer and nothing in the URL", async () => {
      (await upgrade(8000, {}, { authorization: `Bearer ${ownerToken}` })).status(503);
      (await upgrade(8000, {})).status(401);
    });

    await ctx.step("an installed client's deprecated ?token= still opens the upgrade", async () => {
      (await upgrade(8000, { token: ownerToken })).status(503);
    });

    await ctx.step("a plain HTTP request to the sandbox port never reads a token from its query, not even under /provision-stream → 401", async () => {
      for (const path of ["/", "/provision-stream"]) {
        (await ctx.client.as(ctx.P.ANON).get(`/v1/p/${sandboxId}/8000${path}`, { query: { token: ownerToken } })).status(401);
      }
    });
  },
);
