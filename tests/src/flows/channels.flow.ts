/**
 * Channels — Slack + email (Resend inboxes) + public, signature-gated webhooks. Maps to
 * spec §CHN.
 *
 * Behavior confirmed against apps/api/src/channels + apps/api/src/projects/index.ts:
 * - slack/connect|installation|mode are user-authed project routes (read/manage
 *   ACL) and return 404 to non-members (loadProjectForUser fails → "Not found").
 * - connect needs a real `xoxb-` token validated via Slack auth.test → in local
 *   dev (no real Slack) expect 400 (bad token / Slack rejects) or 502 (unreachable).
 * - The shared OAuth-mode webhooks (POST /webhooks/slack, /commands,
 *   /interactivity) and the OAuth callback gate on slackOauthMode().available
 *   (SLACK_CLIENT_ID+SECRET+SIGNING_SECRET). Local dev usually lacks those →
 *   503 BEFORE signature check; if configured, an unsigned body → 401.
 * - url_verification challenge only echoes AFTER signature passes, so unsigned
 *   we never reach it.
 * - BYO per-project webhook (/webhooks/slack/:projectId) returns 404 when the
 *   project has no install configured; a configured-but-bad-signature would be
 *   401.
 * - Email is Resend Inboxes behind the `email_channel` project flag. The
 *   negative paths stop before any Resend call (flag, validation), so suites
 *   never create a real inbox.
 */
import { randomUUID } from "node:crypto";
import { flow } from "../core/flow";
import { slackSigned, withDb } from "../fixtures/chat";
import { waitFor } from "../core/poll";
import { CliSandbox } from "../fixtures/cli";
import { createDatabaseSession } from "../fixtures/database-project";
import { lockProjectFirst } from '../fixtures/token-binding-lock';
import { openWorld } from '../fixtures/agent-principals';
import type { FlowContext, Principal } from '../core/types';

const UNKNOWN = "00000000-0000-4000-a000-000000000000";

/** A project with the email channel on (`email_channel`). */
async function emailProject(ctx: Parameters<Parameters<typeof flow>[2]>[0]) {
  return ctx.fixtures.project({ metadata: { experimental: { email_channel: true } } });
}

// CHN-2 — Slack installation status (read ACL).
flow(
  "CHN-2",
  {
    domain: "channels",
    routes: ["GET /v1/workspaces/:projectId/channels/slack/installation"],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("OWNER reads install status → 200 (null when not connected)", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .get("/v1/workspaces/:projectId/channels/slack/installation", { params: { projectId: p.id } });
      // The run-scoped shared project is never connected, so the body is null.
      r.status(200).body().has("$", null);
    });
    await ctx.step("NONMEMBER → 404 (loadProjectForUser denies)", async () => {
      const r = await ctx.client
        .as(ctx.P.NONMEMBER)
        .get("/v1/workspaces/:projectId/channels/slack/installation", { params: { projectId: p.id } });
      r.status([403, 404]);
    });
    await ctx.step("ANON → 401", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .get("/v1/workspaces/:projectId/channels/slack/installation", { params: { projectId: p.id } });
      r.status(401);
    });
  },
);

// CHN-14 — Email installation status (read ACL).
flow(
  "CHN-14",
  {
    domain: "channels",
    routes: ["GET /v1/workspaces/:projectId/channels/email/installation"],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    const on = await emailProject(ctx);
    await ctx.step("OWNER reads email install status → 200 null, flag off or on with nothing connected", async () => {
      for (const id of [p.id, on.id]) {
        const r = await ctx.client
          .as(ctx.P.OWNER)
          .get("/v1/workspaces/:projectId/channels/email/installation", { params: { projectId: id } });
        r.status(200).body().has("$", null);
      }
    });
    await ctx.step("NONMEMBER → 403/404", async () => {
      const r = await ctx.client
        .as(ctx.P.NONMEMBER)
        .get("/v1/workspaces/:projectId/channels/email/installation", { params: { projectId: p.id } });
      r.status([403, 404]);
    });
    await ctx.step("ANON → 401", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .get("/v1/workspaces/:projectId/channels/email/installation", { params: { projectId: p.id } });
      r.status(401);
    });
  },
);

// CHN-17 — Email mode: provider, whether the channel is on, managed inboxes.
flow(
  "CHN-17",
  {
    domain: "channels",
    routes: ["GET /v1/workspaces/:projectId/channels/email/mode"],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    const on = await emailProject(ctx);
    await ctx.step("OWNER reads mode → resend; enabled follows email_channel (off by default, on when set)", async () => {
      const off = await ctx.client
        .as(ctx.P.OWNER)
        .get("/v1/workspaces/:projectId/channels/email/mode", { params: { projectId: p.id } });
      off.status(200).body().has("$.provider", "resend").has("$.enabled", false);
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .get("/v1/workspaces/:projectId/channels/email/mode", { params: { projectId: on.id } });
      r.status(200).body().has("$.provider", "resend").has("$.enabled", true);
      const mode = r.json<{ managed_available: boolean; managed_domain: string | null }>();
      // Managed inboxes are the operator's switch: available ⇔ a managed domain.
      if (mode.managed_available !== (mode.managed_domain !== null)) {
        throw new Error(`managed_available ${mode.managed_available} disagrees with managed_domain ${mode.managed_domain}`);
      }
    });
    await ctx.step("NONMEMBER → 403/404", async () => {
      const r = await ctx.client
        .as(ctx.P.NONMEMBER)
        .get("/v1/workspaces/:projectId/channels/email/mode", { params: { projectId: p.id } });
      r.status([403, 404]);
    });
    await ctx.step("ANON → 401", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .get("/v1/workspaces/:projectId/channels/email/mode", { params: { projectId: p.id } });
      r.status(401);
    });
  },
);

// CHN-13 — Email connect (manage ACL): flag gate, managed switch, validation.
flow(
  "CHN-13",
  {
    domain: "channels",
    routes: ["POST /v1/workspaces/:projectId/channels/email/connect"],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    const on = await emailProject(ctx);
    const connect = (projectId: string, body: Record<string, unknown>) =>
      ctx.client.as(ctx.P.OWNER).post("/v1/workspaces/:projectId/channels/email/connect", body, { params: { projectId } });

    await ctx.step("flag off → 403 feature_disabled email_channel, before anything else", async () => {
      const r = await connect(p.id, { api_key: "re_bogus", username: "e2e", domain: "mail.example.com" });
      r.status(403).body().has("$.code", "feature_disabled").has("$.feature", "email_channel");
    });
    await ctx.step("flag on: blank agent_name → 400 invalid_agent before any Resend call", async () => {
      const r = await connect(on.id, { api_key: "re_bogus", display_name: "Kortix E2E", agent_name: "  " });
      r.status(400).body().has("$.code", "invalid_agent");
    });
    await ctx.step("flag on: your own key needs a domain → 400 invalid_domain", async () => {
      const r = await connect(on.id, { api_key: "re_bogus", username: "e2e" });
      r.status(400).body().has("$.code", "invalid_domain");
    });
    await ctx.step("flag on, no key: managed off → 400 email_key_required (with the Resend links); managed on → another domain is 400 email_domain_not_managed", async () => {
      const mode = (
        await ctx.client.as(ctx.P.OWNER).get("/v1/workspaces/:projectId/channels/email/mode", { params: { projectId: on.id } })
      ).json<{ managed_available: boolean }>();
      const r = await connect(on.id, { username: "e2e", domain: "mail.example.com" });
      if (mode.managed_available) {
        r.status(400).body().has("$.code", "email_domain_not_managed");
      } else {
        r.status(400).body().has("$.code", "email_key_required").has("$.api_keys_url", "https://resend.com/api-keys");
      }
    });
    await ctx.step("NONMEMBER cannot connect → 403/404", async () => {
      const r = await ctx.client
        .as(ctx.P.NONMEMBER)
        .post("/v1/workspaces/:projectId/channels/email/connect", { api_key: "re_bogus" }, { params: { projectId: on.id } });
      r.status([403, 404]);
    });
  },
);

// CHN-15 — Email disconnect (manage ACL); idempotent.
flow(
  "CHN-15",
  {
    domain: "channels",
    routes: ["DELETE /v1/workspaces/:projectId/channels/email/installation"],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    const on = await emailProject(ctx);
    await ctx.step("OWNER disconnect with nothing connected → 200, flag off or on (idempotent, no Resend call)", async () => {
      for (const id of [p.id, on.id]) {
        const r = await ctx.client
          .as(ctx.P.OWNER)
          .del("/v1/workspaces/:projectId/channels/email/installation", { params: { projectId: id } });
        r.status(200).body().has("$.status", "disconnected");
      }
    });
    await ctx.step("NONMEMBER cannot disconnect → 403/404", async () => {
      const r = await ctx.client
        .as(ctx.P.NONMEMBER)
        .del("/v1/workspaces/:projectId/channels/email/installation", { params: { projectId: p.id } });
      r.status([403, 404]);
    });
  },
);

// CHN-10 — Slack OAuth mode discovery (read ACL).
flow(
  "CHN-10",
  {
    domain: "channels",
    routes: ["GET /v1/workspaces/:projectId/channels/slack/mode"],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("OWNER reads mode → 200 with oauth_available + install_url", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .get("/v1/workspaces/:projectId/channels/slack/mode", { params: { projectId: p.id } });
      r.status(200).body().exists("$.oauth_available");
    });
    await ctx.step("NONMEMBER → 403/404", async () => {
      const r = await ctx.client
        .as(ctx.P.NONMEMBER)
        .get("/v1/workspaces/:projectId/channels/slack/mode", { params: { projectId: p.id } });
      r.status([403, 404]);
    });
  },
);

// CHN-1b — the real CLI process selects one-click OAuth when the host exposes it.
flow(
  "CHN-1b",
  {
    domain: "channels",
    routes: [
      "GET /v1/me",
      "GET /v1/workspaces/:projectId/channels/slack/mode",
      "GET /v1/workspaces/:projectId/channels/slack/installation",
    ],
  },
  async (ctx) => {
    const project = await ctx.fixtures.sharedProject();
    const modeResponse = await ctx.client
      .as(ctx.P.OWNER)
      .get("/v1/workspaces/:projectId/channels/slack/mode", {
        params: { projectId: project.id },
      });
    modeResponse.status(200);
    const mode = modeResponse.json<{ oauth_available: boolean; install_url: string | null }>();
    const pat = await ctx.fixtures.pat({ name: ctx.fixtures.name("cli-channels") });
    const sandbox = new CliSandbox("channels-one-click");
    try {
      const login = await sandbox.login(pat, { noProject: true });
      if (login.exitCode !== 0) throw new Error(`CLI login failed: ${login.all}`);

      await ctx.step(
        "kortix channels connect reads the host mode and prints the configured setup path",
        async () => {
          const result = await sandbox.run([
            "channels",
            "connect",
            "--project",
            project.id,
            "--json",
          ]);
          if (mode.oauth_available && mode.install_url) {
            const output = JSON.parse(result.stdout) as {
              connected: boolean;
              install_url: string | null;
            };
            if (result.exitCode !== 0) throw new Error(result.all);
            if (!output.install_url) throw new Error("CLI returned no Slack install URL");
            const cliUrl = new URL(output.install_url);
            const apiUrl = new URL(mode.install_url);
            const cliState = cliUrl.searchParams.get("state");
            const apiState = apiUrl.searchParams.get("state");
            if (!cliState || !apiState) throw new Error("Slack install URL omitted signed state");
            cliUrl.searchParams.delete("state");
            apiUrl.searchParams.delete("state");
            if (cliUrl.toString() !== apiUrl.toString()) {
              throw new Error(`CLI install URL ${cliUrl} != API ${apiUrl}`);
            }
          } else {
            if (result.exitCode !== 2) {
              throw new Error(`manual setup without credentials must exit 2, got ${result.exitCode}`);
            }
            if (!/--bot-token/.test(result.stderr) || !/channels manifest/.test(result.stderr)) {
              throw new Error(`CLI did not print the manual Slack setup path: ${result.stderr}`);
            }
          }
        },
      );
    } finally {
      sandbox.dispose();
    }
  },
);

// CHN-36 — the Slack bot joins channels: connector-write ACL, body validation,
// and the "not connected" answer the CLI turns into `kortix channels connect`.
flow(
  "CHN-36",
  {
    domain: "channels",
    routes: ["GET /v1/me", "POST /v1/workspaces/:projectId/channels/slack/join"],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    const join = (body: unknown, as = ctx.P.OWNER) =>
      ctx.client.as(as).post("/v1/workspaces/:projectId/channels/slack/join", body, { params: { projectId: p.id } });
    await ctx.step("OWNER joins on a workspace with no Slack → 200 connected:false, no results", async () => {
      const r = await join({ channels: ["eng"] });
      r.status(200).body().has("$.connected", false);
      r.body().has("$.results", []);
    });
    await ctx.step("an empty channel list → 400", async () => {
      (await join({ channels: [] })).status(400);
    });
    await ctx.step("NONMEMBER → 403/404", async () => {
      (await join({ channels: ["eng"] }, ctx.P.NONMEMBER)).status([403, 404]);
    });
    const pat = await ctx.fixtures.pat({ name: ctx.fixtures.name("cli-channels-join") });
    const sandbox = new CliSandbox("channels-join");
    try {
      const login = await sandbox.login(pat, { noProject: true });
      if (login.exitCode !== 0) throw new Error(`CLI login failed: ${login.all}`);
      await ctx.step("kortix channels join on a workspace with no Slack exits 1 and names channels connect", async () => {
        const result = await sandbox.run(["channels", "join", "eng", "--project", p.id]);
        if (result.exitCode !== 1) throw new Error(`expected exit 1, got ${result.exitCode}: ${result.all}`);
        if (!/kortix channels connect/.test(result.stderr)) throw new Error(`no connect pointer: ${result.stderr}`);
      });
      await ctx.step("kortix channels join --json prints the API answer", async () => {
        const result = await sandbox.run(["channels", "join", "eng", "--project", p.id, "--json"]);
        const output = JSON.parse(result.stdout) as { connected: boolean; results: unknown[] };
        if (output.connected !== false || output.results.length !== 0) throw new Error(`unexpected: ${result.stdout}`);
      });
    } finally {
      sandbox.dispose();
    }
  },
);

// CHN-1 — Slack BYO connect (manage ACL); validates xoxb- via Slack auth.test.
flow(
  "CHN-1",
  {
    domain: "channels",
    routes: ["POST /v1/workspaces/:projectId/channels/slack/connect"],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("missing/blank bot_token → 400", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post("/v1/workspaces/:projectId/channels/slack/connect", {}, { params: { projectId: p.id } });
      r.status(400);
    });
    await ctx.step("non-xoxb token → 400", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post(
          "/v1/workspaces/:projectId/channels/slack/connect",
          { bot_token: "not-a-bot-token", signing_secret: "s3cr3t" },
          { params: { projectId: p.id } },
        );
      r.status(400);
    });
    await ctx.step("xoxb token but missing signing_secret → 400", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post(
          "/v1/workspaces/:projectId/channels/slack/connect",
          { bot_token: "xoxb-not-a-real-token" },
          { params: { projectId: p.id } },
        );
      r.status(400);
    });
    await ctx.step("well-formed xoxb token Slack rejects → 400/502 (no real Slack app)", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post(
          "/v1/workspaces/:projectId/channels/slack/connect",
          { bot_token: "xoxb-0000-0000-fakefakefake", signing_secret: "s3cr3t" },
          { params: { projectId: p.id } },
        );
      r.status([400, 502]);
    });
    await ctx.step("NONMEMBER cannot connect → 403/404", async () => {
      const r = await ctx.client
        .as(ctx.P.NONMEMBER)
        .post(
          "/v1/workspaces/:projectId/channels/slack/connect",
          { bot_token: "xoxb-x", signing_secret: "y" },
          { params: { projectId: p.id } },
        );
      r.status([403, 404]);
    });
  },
);

// CHN-3 — Slack disconnect (manage ACL); idempotent.
flow(
  "CHN-3",
  {
    domain: "channels",
    routes: ["DELETE /v1/workspaces/:projectId/channels/slack/installation"],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("OWNER disconnect → 200 (idempotent)", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .del("/v1/workspaces/:projectId/channels/slack/installation", { params: { projectId: p.id } });
      r.status(200).body().has("$.status", "disconnected");
    });
    await ctx.step("NONMEMBER cannot disconnect → 403/404", async () => {
      const r = await ctx.client
        .as(ctx.P.NONMEMBER)
        .del("/v1/workspaces/:projectId/channels/slack/installation", { params: { projectId: p.id } });
      r.status([403, 404]);
    });
  },
);

// CHN-4 — Slack inbound, shared OAuth mode (POST /v1/webhooks/slack). Public.
// Gated: OAuth mode not configured → 503 (before signature); configured but
// unsigned → 401. Challenge only echoes after signature passes.
flow(
  "CHN-4",
  {
    domain: "channels",
    routes: ["POST /v1/webhooks/slack"],
  },
  async (ctx) => {
    await ctx.step("ANON unsigned event → 503 (unconfigured) or 401 (bad sig)", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .post("/v1/webhooks/slack", { type: "event_callback", event: { type: "app_mention" } });
      r.status([401, 503]);
    });
    await ctx.step("ANON url_verification challenge unsigned → 503/401 (sig gate first)", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .post("/v1/webhooks/slack", { type: "url_verification", challenge: "abc123" });
      r.status([401, 503]);
    });
  },
);

// CHN-5 — Slack inbound, BYO per-project (POST /v1/webhooks/slack/:projectId). Public.
// An unsigned url_verification bootstrap is accepted before installation;
// real callbacks still require a configured project signing secret.
flow(
  "CHN-5",
  {
    domain: "channels",
    routes: ["POST /v1/webhooks/slack/:projectId"],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("unsigned url_verification bootstrap → 200 challenge", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .post("/v1/webhooks/slack/:projectId", { type: "url_verification", challenge: "abc123" }, {
          params: { projectId: p.id },
        });
      r.status(200).body().has("$.challenge", "abc123");
    });
    await ctx.step("unknown project → 404", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .post("/v1/webhooks/slack/:projectId", { type: "event_callback" }, { params: { projectId: UNKNOWN } });
      r.status(404);
    });
  },
);

// CHN-8 — configure a Telegram boundary, submit both supported update shapes,
// and prove the accepted message creates one project-visible session.
flow(
  "CHN-8",
  {
    domain: "channels",
    serial: true,
    timeoutMs: 180_000,
    requires: ["database", "sandbox", "funded"],
    routes: [
      "POST /v1/workspaces/:projectId/secrets",
      "POST /v1/webhooks/telegram/:projectId",
      "GET /v1/workspaces/:projectId/sessions",
    ],
  },
  async (ctx) => {
    const senderId = 987654321;
    const project = await ctx.fixtures.project({
      seed: true,
      metadata: { telegram: { allowedUserIds: [senderId] } },
    });
    const webhookSecret = `ke2e-telegram-${Date.now()}`;
    const updateId = Date.now();
    const message = {
      message_id: 42,
      chat: { id: 123456789, type: "private" },
      from: { id: senderId, username: "ke2e" },
      text: "Summarize the release status",
    };

    await ctx.step("a project manager stores the Telegram webhook secret for connector-only use", async () => {
      const response = await ctx.client.as(ctx.P.OWNER).post(
        "/v1/workspaces/:projectId/secrets",
        {
          name: "TELEGRAM_WEBHOOK_SECRET",
          value: webhookSecret,
          strategy: "broker",
          consumer: "connector",
        },
        { params: { projectId: project.id } },
      );
      response.status(200).body().has("$.strategy", "broker").has("$.consumer", "connector");
    });

    await ctx.step("a configured Telegram webhook rejects a missing or mismatched secret token", async () => {
      const missing = await ctx.client.as(ctx.P.ANON).post(
        "/v1/webhooks/telegram/:projectId",
        { update_id: updateId, message },
        { params: { projectId: project.id } },
      );
      missing.status(401);

      const mismatched = await ctx.client.as(ctx.P.ANON).post(
        "/v1/webhooks/telegram/:projectId",
        { update_id: updateId, message },
        {
          params: { projectId: project.id },
          headers: { "x-telegram-bot-api-secret-token": `${webhookSecret}-wrong` },
        },
      );
      mismatched.status(401);
    });

    await ctx.step("a signed Telegram message creates one project-visible owner session", async () => {
      const response = await ctx.client.as(ctx.P.ANON).post(
        "/v1/webhooks/telegram/:projectId",
        { update_id: updateId, message },
        {
          params: { projectId: project.id },
          headers: { "x-telegram-bot-api-secret-token": webhookSecret },
        },
      );
      response.status(200).body().has("$.ok", true);

      const sessions = await waitFor(
        async () => {
          const read = await ctx.client
            .as(ctx.P.OWNER)
            .get("/v1/workspaces/:projectId/sessions", { params: { projectId: project.id } });
          read.status(200);
          const body = read.json<any>();
          return Array.isArray(body) ? body : (body.sessions ?? []);
        },
        {
          until: (rows) => rows.some((row: any) => row?.metadata?.source === "telegram"),
          timeoutMs: 120_000,
          intervalMs: 1_000,
          description: `a Telegram session for ${project.id}`,
        },
      );
      const created = sessions.find((row: any) => row?.metadata?.source === "telegram");
      if (created?.visibility !== "project") {
        throw new Error(`Telegram session visibility is ${String(created?.visibility)}`);
      }
      if (created?.created_by !== ctx.P.OWNER.userId) {
        throw new Error(`Telegram session actor is ${String(created?.created_by)}`);
      }
      if (created?.session_id) ctx.track("session", created.session_id, { projectId: project.id });
    });

    await ctx.step("a signed edited_message update is accepted through the same boundary", async () => {
      const response = await ctx.client.as(ctx.P.ANON).post(
        "/v1/webhooks/telegram/:projectId",
        { update_id: updateId, edited_message: message },
        {
          params: { projectId: project.id },
          headers: { "x-telegram-bot-api-secret-token": webhookSecret },
        },
      );
      response.status(200).body().has("$.ok", true);
    });
  },
);

// CHN-11 — Slack slash commands (POST /v1/webhooks/slack/commands). Public, OAuth-mode gated.
flow(
  "CHN-11",
  {
    domain: "channels",
    routes: ["POST /v1/webhooks/slack/commands"],
  },
  async (ctx) => {
    await ctx.step("ANON unsigned command → 503 (unconfigured) or 401 (bad sig)", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .post("/v1/webhooks/slack/commands", { command: "/kortix", text: "hi" });
      r.status([401, 503]);
    });
  },
);

// CHN-12 — Slack interactivity (POST /v1/webhooks/slack/interactivity). Public, OAuth-mode gated.
flow(
  "CHN-12",
  {
    domain: "channels",
    routes: ["POST /v1/webhooks/slack/interactivity"],
  },
  async (ctx) => {
    await ctx.step("ANON unsigned interaction → 503 (unconfigured) or 401 (bad sig)", async () => {
      const r = await ctx.client.as(ctx.P.ANON).post("/v1/webhooks/slack/interactivity", { payload: "{}" });
      r.status([401, 503]);
    });
  },
);

// CHN-16 — Resend inbound email webhook. Public; an inbox this API owns is
// Svix-verified, any other inbox (another environment's) is ignored.
flow(
  "CHN-16",
  {
    domain: "channels",
    routes: ["POST /v1/webhooks/email/resend"],
  },
  async (ctx) => {
    await ctx.step("malformed body → 400, never acked", async () => {
      const r = await ctx.client.as(ctx.P.ANON).post("/v1/webhooks/email/resend", {});
      r.status(400);
    });
    await ctx.step("an inbox no project here owns → 200 ignored, unsigned", async () => {
      const r = await ctx.client.as(ctx.P.ANON).post("/v1/webhooks/email/resend", {
        type: "inbox.email.received",
        created_at: new Date().toISOString(),
        data: {
          inbox_id: `inb_ke2e_${randomUUID()}`,
          thread_id: "thr_ke2e",
          email_id: "eml_ke2e",
          from: "sender@example.com",
          to: ["agent@example.com"],
          subject: "ke2e",
        },
      });
      r.status(200).body().has("$.ignored", true);
    });
  },
);

const UNKNOWN_BINDING = "00000000-0000-4000-a000-000000000001";

// CHN-18 — Channel bindings list (read ACL). The web management surface for
// `chat_channel_bindings` — today only reachable via Slack `/kortix` commands.
flow(
  "CHN-18",
  {
    domain: "channels",
    routes: ["GET /v1/workspaces/:projectId/channels/bindings"],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("OWNER lists bindings → 200 (empty when no channel is bound)", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .get("/v1/workspaces/:projectId/channels/bindings", { params: { projectId: p.id } });
      r.status(200).body().exists("$.bindings");
    });
    await ctx.step("NONMEMBER → 403/404", async () => {
      const r = await ctx.client
        .as(ctx.P.NONMEMBER)
        .get("/v1/workspaces/:projectId/channels/bindings", { params: { projectId: p.id } });
      r.status([403, 404]);
    });
    await ctx.step("ANON → 401", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .get("/v1/workspaces/:projectId/channels/bindings", { params: { projectId: p.id } });
      r.status(401);
    });
  },
);

// CHN-19 — Channel binding update (manage ACL / project.connector.write). No
// public seam creates a real Slack binding (requires a live Slack app), so the
// live-only assertable path is the unknown-binding 404 + the auth gate — the
// same shape every other manage-ACL channel route in this file exercises.
flow(
  "CHN-19",
  {
    domain: "channels",
    routes: ["PATCH /v1/workspaces/:projectId/channels/bindings/:bindingId"],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("OWNER, unknown bindingId → 404", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .patch(
          "/v1/workspaces/:projectId/channels/bindings/:bindingId",
          { conversationPolicy: "owner_only" },
          { params: { projectId: p.id, bindingId: UNKNOWN_BINDING } },
        );
      r.status(404);
    });
    await ctx.step("OWNER, unknown binding wins before empty-body validation → 404", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .patch(
          "/v1/workspaces/:projectId/channels/bindings/:bindingId",
          {},
          { params: { projectId: p.id, bindingId: UNKNOWN_BINDING } },
        );
      r.status(404);
    });
    await ctx.step("NONMEMBER cannot update → 403/404", async () => {
      const r = await ctx.client
        .as(ctx.P.NONMEMBER)
        .patch(
          "/v1/workspaces/:projectId/channels/bindings/:bindingId",
          { conversationPolicy: "owner_only" },
          { params: { projectId: p.id, bindingId: UNKNOWN_BINDING } },
        );
      r.status([403, 404]);
    });
    await ctx.step("ANON → 401", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .patch(
          "/v1/workspaces/:projectId/channels/bindings/:bindingId",
          { conversationPolicy: "owner_only" },
          { params: { projectId: p.id, bindingId: UNKNOWN_BINDING } },
        );
      r.status(401);
    });
  },
);

// CHN-20 — send-primitive IAM gate (project.connector.write). The Slack file
// upload proxy POSTs to a channel using the project's own bot credentials; the
// IAM enforcement audit found it was gated by nothing but project-READ, so ANY
// project-read caller could post arbitrary files to Slack. It now asserts
// project.connector.write (the same leaf that gates connect/disconnect and the
// channel-bindings route). Proven black-box: a floor MEMBER (project.read, no
// connector.write) is rejected 403 BEFORE any Slack call, while an EDITOR
// (holds connector.write) passes the gate (fails later on missing install,
// never 403). The scoped-agent-token variant (agent grants are server-minted at
// session start, not reachable over HTTP here) is proven at the API layer in
// integration-project-read-leaf-gates-http.test.ts.
//
// The meet/speak proxy was the other primitive here; it went away with the
// notetaker (see §VOICE) — the voice channel has no send primitive reachable
// over user auth at all.
flow(
  "CHN-20",
  {
    domain: "channels",
    routes: [
      "POST /v1/workspaces/:projectId/channels/slack/file/upload",
    ],
  },
  async (ctx) => {
    const team = await ctx.fixtures.team();
    const p = await team.project();
    const memberOnly = await team.addMember("member");
    const editor = await team.addMember("member");
    await team.grantProjectRole(p.id, memberOnly.userId!, "user");
    await team.grantProjectRole(p.id, editor.userId!, "manager");

    const SEND_PRIMITIVES = [
      {
        name: "slack file upload",
        path: "/v1/projects/:projectId/channels/slack/file/upload",
        body: { channel: "C1", filename: "a.txt", content_base64: "eA==" },
      },
    ] as const;

    for (const sp of SEND_PRIMITIVES) {
      await ctx.step(`${sp.name}: floor MEMBER (no connector.write) → 403`, async () => {
        const r = await ctx.client
          .as(memberOnly)
          .post(sp.path, sp.body, { params: { projectId: p.id } });
        r.status(403);
      });
      await ctx.step(`${sp.name}: EDITOR (has connector.write) → passes the gate (not 403)`, async () => {
        const r = await ctx.client
          .as(editor)
          .post(sp.path, sp.body, { params: { projectId: p.id } });
        r.status([200, 400, 404, 502, 503]);
      });
      await ctx.step(`${sp.name}: NONMEMBER → 403/404`, async () => {
        const r = await ctx.client
          .as(ctx.P.NONMEMBER)
          .post(sp.path, sp.body, { params: { projectId: p.id } });
        r.status([403, 404]);
      });
      await ctx.step(`${sp.name}: ANON → 401`, async () => {
        const r = await ctx.client.as(ctx.P.ANON).post(sp.path, sp.body, { params: { projectId: p.id } });
        r.status(401);
      });
    }
  },
);

// CHN-7 — Slack OAuth callback (GET /v1/webhooks/slack/oauth/callback). Public.
// Unconfigured → 503; configured + missing code/state → 400; slack error → 302.
flow(
  "CHN-7",
  {
    domain: "channels",
    routes: ["GET /v1/webhooks/slack/oauth/callback"],
  },
  async (ctx) => {
    await ctx.step("no params → 503 (unconfigured) or 400 (missing code/state)", async () => {
      const r = await ctx.client.as(ctx.P.ANON).get("/v1/webhooks/slack/oauth/callback");
      r.status([400, 503]);
    });
    await ctx.step("invalid state token → 503/400 (state never verifies)", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .get("/v1/webhooks/slack/oauth/callback?code=abc&state=garbage.sig");
      r.status([400, 503]);
    });
  },
);

// CHN-T1 — Teams installation status (read ACL).
flow(
  "CHN-T1",
  {
    domain: "channels",
    routes: ["GET /v1/workspaces/:projectId/channels/teams/installation"],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("OWNER reads install status → 200 (null when not connected)", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .get("/v1/workspaces/:projectId/channels/teams/installation", { params: { projectId: p.id } });
      // The run-scoped shared project is never connected, so the body is null.
      r.status(200).body().has("$", null);
    });
    await ctx.step("NONMEMBER → 403/404", async () => {
      const r = await ctx.client
        .as(ctx.P.NONMEMBER)
        .get("/v1/workspaces/:projectId/channels/teams/installation", { params: { projectId: p.id } });
      r.status([403, 404]);
    });
    await ctx.step("ANON → 401", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .get("/v1/workspaces/:projectId/channels/teams/installation", { params: { projectId: p.id } });
      r.status(401);
    });
  },
);

// CHN-T2 — Teams mode discovery (read ACL).
flow(
  "CHN-T2",
  {
    domain: "channels",
    routes: ["GET /v1/workspaces/:projectId/channels/teams/mode"],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("OWNER reads mode → 200", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .get("/v1/workspaces/:projectId/channels/teams/mode", { params: { projectId: p.id } });
      r.status(200);
    });
    await ctx.step("ANON → 401", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .get("/v1/workspaces/:projectId/channels/teams/mode", { params: { projectId: p.id } });
      r.status(401);
    });
  },
);

// CHN-T3 — Teams connect (manage ACL). Every project can connect Teams: the
// `teams` feature flag graduated on 2026-10-01, so a project with no flag set
// reaches input validation (a bad tenant id is 400), and the old flag key is
// refused as unknown.
flow(
  "CHN-T3",
  {
    domain: "channels",
    routes: ["POST /v1/workspaces/:projectId/channels/teams/connect", "PATCH /v1/workspaces/:projectId/experimental"],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    const own = await ctx.fixtures.project();
    await ctx.step("OWNER, a new project with no flag set, invalid tenant_id → 400", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post("/v1/workspaces/:projectId/channels/teams/connect", { tenant_id: "not a tenant" }, { params: { projectId: own.id } });
      r.status(400);
    });
    await ctx.step("the graduated `teams` flag key is refused as unknown → 400", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .patch("/v1/workspaces/:projectId/experimental", { feature: "teams", enabled: false }, { params: { projectId: own.id } });
      r.status(400);
      r.body().has("$.error", "Unknown feature flag 'teams'");
    });
    await ctx.step("NONMEMBER → 403/404", async () => {
      const r = await ctx.client
        .as(ctx.P.NONMEMBER)
        .post("/v1/workspaces/:projectId/channels/teams/connect", { tenant_id: "contoso.onmicrosoft.com" }, { params: { projectId: p.id } });
      r.status([403, 404]);
    });
    await ctx.step("ANON → 401", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .post("/v1/workspaces/:projectId/channels/teams/connect", { tenant_id: "contoso.onmicrosoft.com" }, { params: { projectId: p.id } });
      r.status(401);
    });
  },
);

// CHN-T5 — Teams proactive posting. The Slack twin of `send_message`, and the
// one Teams route that takes a conversation id from the CALLER while holding a
// tenant-wide bot credential. Two separate refusals have to stay apart: 403 =
// this caller may not post at all (the `project.connector.write` floor, as in
// CHN-20), 404 = this project has no such conversation. Collapsing them would
// make either assertion pass for the wrong reason.
flow(
  "CHN-T5",
  {
    domain: "channels",
    routes: [
      "GET /v1/workspaces/:projectId/channels/teams/conversations",
      "POST /v1/workspaces/:projectId/channels/teams/message",
      "POST /v1/workspaces/:projectId/channels/teams/message/edit",
      "POST /v1/workspaces/:projectId/channels/teams/message/delete",
      "POST /v1/workspaces/:projectId/channels/teams/file/upload",
    ],
  },
  async (ctx) => {
    const team = await ctx.fixtures.team();
    const p = await team.project();
    const memberOnly = await team.addMember("member");
    const editor = await team.addMember("member");
    await team.grantProjectRole(p.id, memberOnly.userId!, "user");
    await team.grantProjectRole(p.id, editor.userId!, "manager");
    const body = { conversation_id: "19:not-bound@thread.tacv2", text: "should never arrive" };

    await ctx.step("a project with no Teams conversations lists none, with no flag set", async () => {
      const r = await ctx.client
        .as(editor)
        .get("/v1/workspaces/:projectId/channels/teams/conversations", { params: { projectId: p.id } });
      r.status(200);
      r.body().has("$.conversations", []);
    });
    await ctx.step("MEMBER without connector.write → 403 at the floor", async () => {
      const r = await ctx.client.as(memberOnly).post("/v1/workspaces/:projectId/channels/teams/message", body, { params: { projectId: p.id } });
      r.status(403);
    });
    await ctx.step("EDITOR passes the floor, but the conversation is not this project's → 404", async () => {
      const r = await ctx.client.as(editor).post("/v1/workspaces/:projectId/channels/teams/message", body, { params: { projectId: p.id } });
      r.status(404);
    });
    // The file upload sends into a conversation the same way. It used to take
    // `service_url` from the body, and the allowlist accepted
    // `*.azurewebsites.net`, a host any Azure customer can register — so the
    // bot token could be sent to a server of the caller's choosing. The
    // address is now the server's: the binding and the stored service URL.
    const upload = {
      conversation_id: body.conversation_id,
      service_url: "https://attacker.azurewebsites.net/",
      filename: "note.png",
      content_base64: Buffer.from("png-bytes").toString("base64"),
    };
    await ctx.step("MEMBER without connector.write cannot upload a file → 403 at the floor", async () => {
      const r = await ctx.client
        .as(memberOnly)
        .post("/v1/workspaces/:projectId/channels/teams/file/upload", upload, { params: { projectId: p.id } });
      r.status(403);
    });
    await ctx.step("EDITOR uploading into a conversation that is not this project's → 404, whatever service_url it sends", async () => {
      const r = await ctx.client
        .as(editor)
        .post("/v1/workspaces/:projectId/channels/teams/file/upload", upload, { params: { projectId: p.id } });
      r.status(404);
    });
    // Editing or deleting a bot message is the same send primitive: the same
    // floor, and the same conversation authorization.
    for (const op of ["edit", "delete"] as const) {
      const target = { conversation_id: body.conversation_id, message_id: "1789000000000", text: "changed" };
      await ctx.step(`MEMBER without connector.write cannot ${op} a message → 403 at the floor`, async () => {
        const r = await ctx.client.as(memberOnly).post(`/v1/projects/:projectId/channels/teams/message/${op}`, target, { params: { projectId: p.id } });
        r.status(403);
      });
      await ctx.step(`EDITOR ${op} in a conversation that is not this project's → 404`, async () => {
        const r = await ctx.client.as(editor).post(`/v1/projects/:projectId/channels/teams/message/${op}`, target, { params: { projectId: p.id } });
        r.status(404);
      });
      await ctx.step(`EDITOR ${op} without a message id → 400`, async () => {
        const r = await ctx.client
          .as(editor)
          .post(`/v1/projects/:projectId/channels/teams/message/${op}`, { conversation_id: body.conversation_id, text: "changed" }, { params: { projectId: p.id } });
        r.status(400);
      });
    }
    await ctx.step("EDITOR with nothing to say → 400", async () => {
      const r = await ctx.client
        .as(editor)
        .post("/v1/workspaces/:projectId/channels/teams/message", { conversation_id: body.conversation_id }, { params: { projectId: p.id } });
      r.status(400);
    });
    await ctx.step("NONMEMBER → 403/404", async () => {
      const r = await ctx.client.as(ctx.P.NONMEMBER).post("/v1/workspaces/:projectId/channels/teams/message", body, { params: { projectId: p.id } });
      r.status([403, 404]);
    });
    await ctx.step("ANON → 401", async () => {
      const r = await ctx.client.as(ctx.P.ANON).get("/v1/workspaces/:projectId/channels/teams/conversations", { params: { projectId: p.id } });
      r.status(401);
    });
  },
);

// CHN-T4 — Teams inbound webhook (public, JWT-gated). Unconfigured → 503; configured + no/invalid token → 401.
// The bring-your-own path answers only for a project with its own bot app:
// anything else is a plain 404, never a 5xx Bot Framework would retry.
flow(
  "CHN-T4",
  {
    domain: "channels",
    routes: ["POST /v1/webhooks/teams/messages", "POST /v1/webhooks/teams/:projectId/messages"],
  },
  async (ctx) => {
    await ctx.step("ANON unsigned activity → 503 (unconfigured) or 401 (no/invalid token)", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .post("/v1/webhooks/teams/messages", { type: "message", text: "hi" });
      r.status([401, 503]);
    });
    const p = await ctx.fixtures.project();
    await ctx.step("ANON activity to a project that brings no bot of its own → 404", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .post("/v1/webhooks/teams/:projectId/messages", { type: "message", text: "hi" }, { params: { projectId: p.id } });
      r.status(404);
    });
    await ctx.step("ANON activity to a path that names no project → 404", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .post("/v1/webhooks/teams/:projectId/messages", { type: "message", text: "hi" }, { params: { projectId: "not-a-project" } });
      r.status(404);
    });
  },
);

// CHN-21 — Slack identity "/login/:token" magic-link redirect (public). Mirrors
// the already-allowlisted teams identity-login twin: login.ts never verifies the
// token server-side (that happens client-side when the web page POSTs /bind), so
// it's a deterministic, always-200 HTML redirect for ANY token shape — bogus
// included. Real coverage: status + content-type + the token round-tripping into
// the redirect target (proves the handler actually read the param, not a 404
// route-miss).
flow(
  "CHN-21",
  {
    domain: "channels",
    routes: ["GET /v1/channels/slack/identity/login/:token"],
  },
  async (ctx) => {
    await ctx.step("ANON bogus token → 200 HTML redirect (never verified server-side)", async () => {
      const token = "bogus-login-token-ke2e";
      const r = await ctx.client
        .as(ctx.P.ANON)
        .get("/v1/channels/slack/identity/login/:token", { params: { token } });
      r.status(200).headerEquals("content-type", /text\/html/);
      if (!r.text().includes(encodeURIComponent(token))) {
        throw new Error("CHN-21: redirect target did not echo the token back");
      }
    });
  },
);

// CHN-22 — Per-project (BYO app) Slack manifest (public, unauthenticated
// scaffolding template — no DB lookup, so it renders for ANY projectId,
// including one that was never created).
flow(
  "CHN-22",
  {
    domain: "channels",
    routes: ["GET /v1/webhooks/slack/:projectId/manifest"],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("ANON reads the BYO manifest for a real project → 200 shape", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .get("/v1/webhooks/slack/:projectId/manifest", { params: { projectId: p.id } });
      r.status(200)
        .body()
        .exists("$.display_information.name")
        .exists("$.features.slash_commands")
        .exists("$.settings.interactivity.request_url");
      const manifest = r.json<any>();
      if (!manifest.settings.interactivity.request_url.includes(p.id)) {
        throw new Error("CHN-22: manifest webhook URLs are not scoped to the requested project");
      }
    });
    await ctx.step("ANON on an unknown projectId → still 200 (scaffolding template, no DB check)", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .get("/v1/webhooks/slack/:projectId/manifest", { params: { projectId: UNKNOWN } });
      r.status(200).body().exists("$.display_information.name");
    });
  },
);

// CHN-23 — Bind a Slack thread to a session (dual-authed: user PAT/JWT with
// project-read, or an in-sandbox project-scoped sandbox token). No public seam
// creates a real Slack thread binding without a live Slack workspace, so the
// live-assertable ceiling is validation + the auth boundary — same shape every
// other user-authed channels route in this file exercises.
flow(
  "CHN-23",
  {
    domain: "channels",
    requires: ["sandbox"],
    routes: ["POST /v1/workspaces/:projectId/channels/slack/bind-thread"],
  },
  async (ctx) => {
    const p = await ctx.fixtures.project();
    const session = await ctx.fixtures.session(p);

    await ctx.step("OWNER, missing session_id/channel/thread_ts → 400", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post("/v1/workspaces/:projectId/channels/slack/bind-thread", {}, { params: { projectId: p.id } });
      r.status(400);
    });

    await ctx.step("OWNER, well-formed but channel not bound to any Slack workspace → 400", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post(
          "/v1/workspaces/:projectId/channels/slack/bind-thread",
          { session_id: session.id, channel: "C_KE2E_UNBOUND", thread_ts: "1700000000.000100" },
          { params: { projectId: p.id } },
        );
      r.status(400);
    });

    await ctx.step("NONMEMBER cannot bind → 403/404", async () => {
      const r = await ctx.client
        .as(ctx.P.NONMEMBER)
        .post(
          "/v1/workspaces/:projectId/channels/slack/bind-thread",
          { session_id: session.id, channel: "C_KE2E_UNBOUND", thread_ts: "1700000000.000100" },
          { params: { projectId: p.id } },
        );
      r.status([403, 404]);
    });

    await ctx.step("ANON → 401", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .post(
          "/v1/workspaces/:projectId/channels/slack/bind-thread",
          { session_id: session.id, channel: "C_KE2E_UNBOUND", thread_ts: "1700000000.000100" },
          { params: { projectId: p.id } },
        );
      r.status(401);
    });
  },
);

// CHN-24 / CHN-25 — Per-project (BYO app) Slack slash-command + interactivity
// webhooks. This uses the same signed-rejection pattern as the sandbox webhook flow.
// /v1/webhooks/sandbox/*: POST an unsigned body at a REAL (but Slack-unconnected)
// project. loadSlackSigningSecretForProject resolves to null before the HMAC
// check ever runs, so the rejection is a deterministic 404 "Not configured" —
// real coverage of the reject-unsigned boundary, not a route-miss (a genuinely
// unknown project hits the exact same code path, so this also proves the route
// isn't silently accepting anything).
flow(
  "CHN-24",
  {
    domain: "channels",
    routes: ["POST /v1/webhooks/slack/:projectId/commands"],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("ANON unsigned slash command on an unconnected project → 404 (not configured)", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .post(
          "/v1/webhooks/slack/:projectId/commands",
          "command=%2Fkortix&text=hi&team_id=TKE2E&channel_id=CKE2E&user_id=UKE2E",
          { params: { projectId: p.id }, raw: true, headers: { "content-type": "application/x-www-form-urlencoded" } },
        );
      r.status(404);
    });
  },
);

flow(
  "CHN-25",
  {
    domain: "channels",
    routes: ["POST /v1/webhooks/slack/:projectId/interactivity"],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("ANON unsigned interaction on an unconnected project → 404 (not configured)", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .post(
          "/v1/webhooks/slack/:projectId/interactivity",
          `payload=${encodeURIComponent(JSON.stringify({ type: "block_actions" }))}`,
          { params: { projectId: p.id }, raw: true, headers: { "content-type": "application/x-www-form-urlencoded" } },
        );
      r.status(404);
    });
  },
);

// CHN-29 — A per-project (BYO) Slack app is signed with a secret its project
// admin chose, so a valid signature proves only who sent the request, not what
// the body names. Every signed callback must stay inside the project in the
// path and the workspace its bot token proved at connect (`chat_installs`).
// The install is seeded directly: connect proves the workspace through Slack's
// auth.test, which the local profile cannot reach.
flow(
  "CHN-29",
  {
    domain: "channels",
    requires: ["database"],
    routes: [
      "POST /v1/workspaces/:projectId/secrets",
      "POST /v1/webhooks/slack/:projectId",
      "POST /v1/webhooks/slack/:projectId/commands",
      "POST /v1/webhooks/slack/:projectId/interactivity",
    ],
  },
  async (ctx) => {
    const byo = await ctx.fixtures.project();
    const other = await ctx.fixtures.project();
    const secret = `ke2e-signing-${randomUUID()}`;
    const ownTeam = `TKE2E${randomUUID().slice(0, 8).toUpperCase()}`;
    const otherTeam = `TKE2EOTHER${randomUUID().slice(0, 8).toUpperCase()}`;
    const otherUser = `UKE2E${randomUUID().slice(0, 8).toUpperCase()}`;
    const ownUser = `UKE2E${randomUUID().slice(0, 8).toUpperCase()}`;
    const linkedUserId = ctx.P.NONMEMBER.userId!;
    const requestsFor = (projectId: string) =>
      withDb(ctx, async (db) =>
        Number(
          (
            await db.query(
              "SELECT count(*)::int AS n FROM kortix.project_access_requests WHERE project_id = $1 AND requester_user_id = $2",
              [projectId, linkedUserId],
            )
          ).rows[0].n,
        ),
      );

    await ctx.step("OWNER stores the BYO app signing secret on the project", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post(
          "/v1/workspaces/:projectId/secrets",
          // Connector-delivered, as the install paths store it.
          { name: "SLACK_SIGNING_SECRET", value: secret, strategy: "broker", consumer: "connector" },
          { params: { projectId: byo.id } },
        );
      r.status([200, 201]);
    });

    await withDb(ctx, async (db) => {
      await db.query(
        "INSERT INTO kortix.chat_installs (platform, workspace_id, project_id) VALUES ('slack', $1, $2), ('slack', $3, $4) ON CONFLICT DO NOTHING",
        [ownTeam, byo.id, otherTeam, other.id],
      );
      await db.query(
        `INSERT INTO kortix.chat_user_identities (platform, workspace_id, platform_user_id, user_id)
         VALUES ('slack', $1, $2, $5), ('slack', $3, $4, $5) ON CONFLICT DO NOTHING`,
        [otherTeam, otherUser, ownTeam, ownUser, linkedUserId],
      );
    });

    try {
      await ctx.step("interactivity naming another workspace → 403, and no access request is filed there", async () => {
        const payload = {
          type: "block_actions",
          team: { id: otherTeam },
          user: { id: otherUser },
          channel: { id: "CKE2E" },
          response_url: "https://hooks.slack.com/actions/ke2e",
          actions: [{ action_id: "slack_request_access", value: JSON.stringify({ projectId: other.id }) }],
        };
        const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
        const r = await ctx.client
          .as(ctx.P.ANON)
          .post("/v1/webhooks/slack/:projectId/interactivity", body, {
            params: { projectId: byo.id },
            ...slackSigned(secret, body, "application/x-www-form-urlencoded"),
          });
        r.status(403);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        if ((await requestsFor(other.id)) !== 0) throw new Error("CHN-29: an access request was filed from another workspace");
      });

      await ctx.step("interactivity from the proven workspace naming another project → 200, and nothing is filed there", async () => {
        const payload = {
          type: "block_actions",
          team: { id: ownTeam },
          user: { id: ownUser },
          channel: { id: "CKE2E" },
          response_url: "https://hooks.slack.com/actions/ke2e",
          actions: [{ action_id: "slack_request_access", value: JSON.stringify({ projectId: other.id }) }],
        };
        const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
        const r = await ctx.client
          .as(ctx.P.ANON)
          .post("/v1/webhooks/slack/:projectId/interactivity", body, {
            params: { projectId: byo.id },
            ...slackSigned(secret, body, "application/x-www-form-urlencoded"),
          });
        r.status(200);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        if ((await requestsFor(other.id)) !== 0) throw new Error("CHN-29: an access request was filed for another project");
      });

      await ctx.step("a slash command naming another workspace → 403, and that workspace's identity link stays live", async () => {
        const body = new URLSearchParams({
          command: "/kortix",
          text: "logout",
          team_id: otherTeam,
          user_id: otherUser,
          channel_id: "CKE2E",
          response_url: "https://hooks.slack.com/commands/ke2e",
        }).toString();
        const r = await ctx.client
          .as(ctx.P.ANON)
          .post("/v1/webhooks/slack/:projectId/commands", body, {
            params: { projectId: byo.id },
            ...slackSigned(secret, body, "application/x-www-form-urlencoded"),
          });
        r.status(403);
        const revoked = await withDb(ctx, async (db) =>
          (
            await db.query(
              "SELECT revoked_at FROM kortix.chat_user_identities WHERE platform = 'slack' AND workspace_id = $1 AND platform_user_id = $2",
              [otherTeam, otherUser],
            )
          ).rows[0]?.revoked_at,
        );
        if (revoked) throw new Error("CHN-29: a forged slash command revoked another workspace's identity link");
      });

      await ctx.step("an event naming another workspace → 403", async () => {
        const body = JSON.stringify({
          type: "event_callback",
          event_id: `EvKE2E${randomUUID()}`,
          team_id: otherTeam,
          event: { type: "app_mention", channel: "CKE2E", user: otherUser, ts: "1700000000.000100", text: "hi" },
        });
        const r = await ctx.client
          .as(ctx.P.ANON)
          .post("/v1/webhooks/slack/:projectId", body, {
            params: { projectId: byo.id },
            ...slackSigned(secret, body, "application/json"),
          });
        r.status(403);
      });

      await ctx.step("a slash command from the proven workspace still runs → 200", async () => {
        const body = new URLSearchParams({
          command: "/kortix",
          text: "help",
          team_id: ownTeam,
          user_id: ownUser,
          channel_id: "CKE2E",
        }).toString();
        const r = await ctx.client
          .as(ctx.P.ANON)
          .post("/v1/webhooks/slack/:projectId/commands", body, {
            params: { projectId: byo.id },
            ...slackSigned(secret, body, "application/x-www-form-urlencoded"),
          });
        r.status(200);
      });

      await ctx.step("a bad signature is still 401", async () => {
        const body = new URLSearchParams({ command: "/kortix", text: "help", team_id: ownTeam, user_id: ownUser }).toString();
        const r = await ctx.client
          .as(ctx.P.ANON)
          .post("/v1/webhooks/slack/:projectId/commands", body, {
            params: { projectId: byo.id },
            ...slackSigned("not-the-secret", body, "application/x-www-form-urlencoded"),
          });
        r.status(401);
      });
    } finally {
      await withDb(ctx, async (db) => {
        await db.query("DELETE FROM kortix.project_access_requests WHERE requester_user_id = $1 AND project_id = ANY($2)", [
          linkedUserId,
          [byo.id, other.id],
        ]);
        await db.query("DELETE FROM kortix.chat_user_identities WHERE platform = 'slack' AND workspace_id = ANY($1)", [
          [ownTeam, otherTeam],
        ]);
        await db.query("DELETE FROM kortix.chat_installs WHERE platform = 'slack' AND workspace_id = ANY($1)", [
          [ownTeam, otherTeam],
        ]);
      }).catch(() => {});
    }
  },
);

// CHN-30 — `slack bind-thread` routes later Slack replies in a thread into a
// session. A sandbox token acts for exactly one session, so it may bind a
// thread only to its own session, never to a sibling session in the project.
// The two sessions and the session-bound token are seeded directly: the local
// profile runs no sandbox provider.
flow(
  "CHN-30",
  {
    domain: "channels",
    requires: ["database"],
    routes: ["POST /v1/accounts/tokens", "POST /v1/workspaces/:projectId/channels/slack/bind-thread"],
  },
  async (ctx) => {
    const p = await ctx.fixtures.project();
    // Another Kortix workspace: it left a channel settings row in this Slack
    // workspace, and later takes the Slack workspace over.
    const other = await ctx.fixtures.sharedProject();
    const own = randomUUID();
    const sibling = randomUUID();
    const foreign = randomUUID();
    const ownerUserId = ctx.P.OWNER.userId!;
    const team = `TKE2E${randomUUID().slice(0, 8).toUpperCase()}`;
    let tokenId: string | null = null;
    let secretKey = "";

    await ctx.step("OWNER mints a token; it is bound to one session of the project", async () => {
      const minted = await ctx.client.as(ctx.P.OWNER).post("/v1/accounts/tokens", { name: `ke2e bind-thread ${own.slice(0, 8)}` });
      minted.status(201);
      const credential = minted.json<{ token_id: string; secret_key: string }>();
      tokenId = credential.token_id;
      secretKey = credential.secret_key;
      await withDb(ctx, async (db) => {
        const accountId = (await db.query("SELECT account_id FROM kortix.projects WHERE project_id = $1", [p.id])).rows[0]
          .account_id as string;
        for (const [sessionId, createdBy] of [
          [own, ownerUserId],
          [sibling, ownerUserId],
          [foreign, ctx.P.NONMEMBER.userId!],
        ]) {
          await db.query(
            `INSERT INTO kortix.project_sessions
               (session_id, account_id, project_id, branch_name, agent_name, status, created_by, visibility, metadata)
             VALUES ($1, $2, $3, $1, 'kortix', 'running', $4, 'project'::kortix.project_session_visibility, '{}'::jsonb)`,
            [sessionId, accountId, p.id, createdBy],
          );
        }
        await db.query(
          `INSERT INTO kortix.session_sandboxes (sandbox_id, session_id, account_id, project_id, status)
           VALUES ($1::uuid, $1, $2, $3, 'active')`,
          [own, accountId, p.id],
        );
        await db.query(
          lockProjectFirst("UPDATE kortix.account_tokens SET account_id = $2, user_id = $3, project_id = $4, session_id = $5 WHERE token_id = $1"),
          [tokenId, accountId, ownerUserId, p.id, own],
        );
        // The Slack workspace the project's install proved (the install paths
        // write this row): this project holds it. A channel settings row left
        // by another Kortix workspace stays in it.
        await db.query(
          "INSERT INTO kortix.chat_installs (platform, workspace_id, project_id) VALUES ('slack', $1, $2) ON CONFLICT DO NOTHING",
          [team, p.id],
        );
        await db.query(
          "INSERT INTO kortix.chat_channel_bindings (platform, workspace_id, channel_id, project_id) VALUES ('slack', $1, 'CKE2EOTHER', $2)",
          [team, other.id],
        );
      });
    });

    try {
      const agent = ctx.client.withBearer(secretKey, "SESSION_TOKEN");
      const bind = (body: Parameters<typeof agent.post>[1]) => agent.post(
        "/v1/workspaces/:projectId/channels/slack/bind-thread",
        body,
        { params: { projectId: p.id } },
      );

      await ctx.step("the session token binds a thread to a SIBLING session → 403, and no mapping is written", async () => {
        const r = await bind({ session_id: sibling, channel: "CKE2E", thread_ts: "1700000000.000200", workspace_id: team });
        r.status(403);
        const rows = await withDb(ctx, async (db) =>
          (await db.query("SELECT 1 FROM kortix.chat_threads WHERE platform = 'slack' AND workspace_id = $1", [team])).rowCount,
        );
        if (rows) throw new Error("CHN-30: a thread was bound to another session");
      });

      await ctx.step("a workspace the project's install never proved → 400 SLACK_WORKSPACE_NOT_CONNECTED, and no mapping is written", async () => {
        const foreignTeam = `${team}X`;
        const r = await bind({ session_id: own, channel: "CKE2E", thread_ts: "1700000000.000250", workspace_id: foreignTeam });
        r.status(400).body().has("$.code", "SLACK_WORKSPACE_NOT_CONNECTED");
        const rows = await withDb(ctx, async (db) =>
          (await db.query("SELECT 1 FROM kortix.chat_threads WHERE platform = 'slack' AND workspace_id = $1", [foreignTeam]))
            .rowCount,
        );
        if (rows) throw new Error("CHN-30: a thread was bound in a workspace the project never installed");
      });

      await ctx.step("a thread in a channel another workspace's settings row names binds: channels are settings, not ownership → 200", async () => {
        const r = await bind({ session_id: own, channel: "CKE2EOTHER", thread_ts: "1700000000.000260", workspace_id: team });
        r.status(200).body().has("$.bound", true).has("$.session_id", own);
      });

      await ctx.step("the session token binds a thread to ITS OWN session → 200, and the mapping names that session", async () => {
        const r = await bind({ session_id: own, channel: "CKE2E", thread_ts: "1700000000.000300", workspace_id: team });
        r.status(200).body().has("$.bound", true);
        const sessionId = await withDb(ctx, async (db) =>
          (
            await db.query(
              "SELECT session_id FROM kortix.chat_threads WHERE platform = 'slack' AND workspace_id = $1 AND thread_id = $2",
              [team, "1700000000.000300"],
            )
          ).rows[0]?.session_id,
        );
        if (sessionId !== own) throw new Error(`CHN-30: expected the thread bound to the token's session, got ${sessionId}`);
      });

      await ctx.step("the same session binds a second thread; both replies resolve to its project and session", async () => {
        const r = await bind({ session_id: own, channel: "CKE2E", thread_ts: "1700000000.000301", workspace_id: team });
        r.status(200).body().has("$.bound", true).has("$.session_id", own);
        await withDb(ctx, async (db) => {
          const rows = (await db.query(
            "SELECT thread_id, session_id FROM kortix.chat_threads WHERE platform = 'slack' AND workspace_id = $1 AND thread_id IN ($2, $3) ORDER BY thread_id",
            [team, "1700000000.000300", "1700000000.000301"],
          )).rows;
          if (rows.length !== 2 || rows.some((row) => row.session_id !== own)) {
            throw new Error("CHN-30: both threads must retain the same session");
          }
        });
      });

      await ctx.step("the session token binds the same thread again → 200, bound to the same session (idempotent)", async () => {
        const r = await bind({ session_id: own, channel: "CKE2E", thread_ts: "1700000000.000300", workspace_id: team });
        r.status(200).body().has("$.bound", true).has("$.session_id", own);
      });

      await ctx.step("a thread already owned by the sibling session → 409 THREAD_BOUND_TO_ANOTHER_SESSION, owner unchanged", async () => {
        await withDb(ctx, async (db) => {
          await db.query(
            `INSERT INTO kortix.chat_threads (project_id, platform, workspace_id, thread_id, session_id)
             VALUES ($1, 'slack', $2, '1700000000.000400', $3)`,
            [p.id, team, sibling],
          );
        });
        const r = await bind({ session_id: own, channel: "CKE2E", thread_ts: "1700000000.000400", workspace_id: team });
        r.status(409).body().has("$.code", "THREAD_BOUND_TO_ANOTHER_SESSION").has("$.bound", false);
        const owner = await withDb(ctx, async (db) =>
          (
            await db.query(
              "SELECT session_id FROM kortix.chat_threads WHERE platform = 'slack' AND workspace_id = $1 AND thread_id = $2",
              [team, "1700000000.000400"],
            )
          ).rows[0]?.session_id,
        );
        if (owner !== sibling) throw new Error(`CHN-30: a bound thread changed owner to ${owner}`);
      });

      await ctx.step("force moves the sibling's thread (same creator) → 200 with rebound_from, and the mapping names this session", async () => {
        const r = await bind({ session_id: own, channel: "CKE2E", thread_ts: "1700000000.000400", workspace_id: team, force: true });
        r.status(200).body().has("$.bound", true).has("$.session_id", own).has("$.rebound_from", sibling);
        const owner = await withDb(ctx, async (db) =>
          (
            await db.query(
              "SELECT session_id FROM kortix.chat_threads WHERE platform = 'slack' AND workspace_id = $1 AND thread_id = $2",
              [team, "1700000000.000400"],
            )
          ).rows[0]?.session_id,
        );
        if (owner !== own) throw new Error(`CHN-30: force did not move the thread, owner is ${owner}`);
      });

      await ctx.step("force on a thread of another user's session → 403 THREAD_OWNED_BY_ANOTHER_USER, owner unchanged", async () => {
        await withDb(ctx, async (db) => {
          await db.query(
            `INSERT INTO kortix.chat_threads (project_id, platform, workspace_id, thread_id, session_id)
             VALUES ($1, 'slack', $2, '1700000000.000500', $3)`,
            [p.id, team, foreign],
          );
        });
        const r = await bind({ session_id: own, channel: "CKE2E", thread_ts: "1700000000.000500", workspace_id: team, force: true });
        r.status(403).body().has("$.code", "THREAD_OWNED_BY_ANOTHER_USER");
        const owner = await withDb(ctx, async (db) =>
          (
            await db.query(
              "SELECT session_id FROM kortix.chat_threads WHERE platform = 'slack' AND workspace_id = $1 AND thread_id = $2",
              [team, "1700000000.000500"],
            )
          ).rows[0]?.session_id,
        );
        if (owner !== foreign) throw new Error(`CHN-30: force moved another user's thread to ${owner}`);
      });

      await ctx.step("once another Kortix workspace takes the Slack workspace, this one binds nothing → 400, no mapping", async () => {
        await withDb(ctx, async (db) => {
          await db.query(
            "INSERT INTO kortix.chat_installs (platform, workspace_id, project_id, connected_at) VALUES ('slack', $1, $2, now() + interval '1 minute')",
            [team, other.id],
          );
        });
        const r = await bind({ session_id: own, channel: "CKE2E", thread_ts: "1700000000.000600", workspace_id: team });
        r.status(400).body().has("$.bound", false);
        const rows = await withDb(ctx, async (db) =>
          (
            await db.query(
              "SELECT 1 FROM kortix.chat_threads WHERE platform = 'slack' AND workspace_id = $1 AND thread_id = $2",
              [team, "1700000000.000600"],
            )
          ).rowCount,
        );
        if (rows) throw new Error("CHN-30: a workspace that lost the Slack workspace bound a thread");
      });
    } finally {
      await withDb(ctx, async (db) => {
        await db.query("DELETE FROM kortix.chat_threads WHERE platform = 'slack' AND workspace_id = $1", [team]);
        await db.query("DELETE FROM kortix.chat_channel_bindings WHERE platform = 'slack' AND workspace_id = $1", [team]);
        await db.query("DELETE FROM kortix.chat_installs WHERE platform = 'slack' AND workspace_id = $1", [team]);
        if (tokenId) await db.query("DELETE FROM kortix.account_tokens WHERE token_id = $1", [tokenId]);
        await db.query("DELETE FROM kortix.session_sandboxes WHERE session_id = ANY($1)", [[own, sibling, foreign]]);
        await db.query("DELETE FROM kortix.project_sessions WHERE session_id = ANY($1)", [[own, sibling, foreign]]);
      }).catch(() => {});
    }
  },
);

// CHN-T6 — A Teams tenant id or domain is public, so connect accepts one only
// with proof: the managed bot proves it through "Connect with Microsoft" (the
// OAuth callback reads Microsoft's token), not through the manual form. And
// the download proxy, which attaches an app-only Graph token for the tenant,
// reads only the message attachment paths an activity carries.
flow(
  "CHN-T6",
  {
    domain: "channels",
    requires: ["database"],
    routes: [
      "POST /v1/workspaces/:projectId/channels/teams/connect",
      "GET /v1/workspaces/:projectId/channels/teams/installation",
      "GET /v1/workspaces/:projectId/channels/teams/file",
    ],
  },
  async (ctx) => {
    const p = await ctx.fixtures.project();
    const tenant = randomUUID();

    await ctx.step("manual connect with a tenant id and no bot credentials → 400 TEAMS_TENANT_UNVERIFIED", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post("/v1/workspaces/:projectId/channels/teams/connect", { tenant_id: tenant }, { params: { projectId: p.id } });
      r.status(400).body().has("$.code", "TEAMS_TENANT_UNVERIFIED");
    });

    await ctx.step("read-back: no Teams install was written for the unproven tenant", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .get("/v1/workspaces/:projectId/channels/teams/installation", { params: { projectId: p.id } });
      r.status([200, 404]);
      const installed = await withDb(ctx, async (db) =>
        (await db.query("SELECT 1 FROM kortix.chat_installs WHERE platform = 'teams' AND project_id = $1", [p.id])).rowCount,
      );
      if (installed) throw new Error("CHN-T6: an unproven tenant was installed");
    });

    await withDb(ctx, async (db) => {
      await db.query(
        "INSERT INTO kortix.chat_installs (platform, workspace_id, project_id) VALUES ('teams', $1, $2) ON CONFLICT DO NOTHING",
        [tenant, p.id],
      );
    });
    try {
      for (const url of [
        "https://graph.microsoft.com/v1.0/users",
        "https://graph.microsoft.com/v1.0/sites/root/drive/root/children",
        "https://graph.microsoft.com/v1.0/drives/d1/items/i1/content",
      ]) {
        await ctx.step(`download proxy refuses a non-attachment Graph path → 400 (${new URL(url).pathname})`, async () => {
          const r = await ctx.client
            .as(ctx.P.OWNER)
            .get(`/v1/workspaces/:projectId/channels/teams/file?url=${encodeURIComponent(url)}`, { params: { projectId: p.id } });
          r.status(400);
        });
      }
      await ctx.step("download proxy refuses another Traffic Manager profile → 400", async () => {
        const url = "https://ke2e-profile.trafficmanager.net/v3/attachments/1/views/original";
        const r = await ctx.client
          .as(ctx.P.OWNER)
          .get(`/v1/workspaces/:projectId/channels/teams/file?url=${encodeURIComponent(url)}`, { params: { projectId: p.id } });
        r.status(400);
      });

      // One tenant, two projects: the Graph token is the tenant's, so an image
      // in a thread another project owns is refused before a token is minted.
      const other = await ctx.fixtures.project();
      await withDb(ctx, async (db) => {
        await db.query(
          "INSERT INTO kortix.chat_installs (platform, workspace_id, project_id) VALUES ('teams', $1, $2) ON CONFLICT DO NOTHING",
          [tenant, other.id],
        );
        await db.query(
          "INSERT INTO kortix.chat_channel_bindings (platform, workspace_id, channel_id, project_id) VALUES ('teams', $1, $2, $3)",
          [tenant, "19:ke2echan@thread.tacv2;messageid=171", other.id],
        );
      });
      await ctx.step("download proxy refuses an image in another project's Teams thread → 403", async () => {
        const url =
          "https://graph.microsoft.com/v1.0/teams/ke2e-team/channels/19:ke2echan@thread.tacv2/messages/171/hostedContents/aWQ9/$value";
        const r = await ctx.client
          .as(ctx.P.OWNER)
          .get(`/v1/workspaces/:projectId/channels/teams/file?url=${encodeURIComponent(url)}`, { params: { projectId: p.id } });
        r.status(403).body().matches("$.error", /belongs to another Kortix workspace/);
      });
    } finally {
      await withDb(ctx, async (db) => {
        await db.query("DELETE FROM kortix.chat_channel_bindings WHERE platform = 'teams' AND workspace_id = $1", [tenant]);
        await db.query("DELETE FROM kortix.chat_installs WHERE platform = 'teams' AND workspace_id = $1", [tenant]);
      }).catch(() => {});
    }
  },
);


// CHN-31 — The chat identity consent screen reads which Slack or Teams account
// a login link would link BEFORE the user presses Connect. The preview is
// authenticated and read-only, and it applies the same token check as /bind:
// a token that does not verify never names an account. A correctly signed
// token needs the deployment's signing secret, so the local profile covers the
// authentication and refusal paths only.
flow(
  "CHN-31",
  {
    domain: "channels",
    routes: [
      "POST /v1/channels/slack/identity/preview",
      "POST /v1/channels/teams/identity/preview",
    ],
  },
  async (ctx) => {
    for (const service of ["slack", "teams"] as const) {
      const path = `/v1/channels/${service}/identity/preview` as const;

      await ctx.step(`Anonymous callers cannot preview a ${service} login link`, async () => {
        const r = await ctx.client.as(ctx.P.ANON).post(path, { token: "x.y" });
        r.status(401);
      });

      await ctx.step(`A signed-in user with a forged ${service} token is refused and sees no account`, async () => {
        // An empty JSON payload with a signature that cannot verify.
        const forgedToken = ["e30", "not-a-signature"].join(".");
        const r = await ctx.client.as(ctx.P.OWNER).post(path, { token: forgedToken });
        // 410: the token does not verify. 404/503: the feature is off or
        // unconfigured on this deployment. Never 200.
        r.status([404, 410, 503]);
        if (r.text().includes("chatUserId")) {
          throw new Error(`CHN-31: ${service} preview named an account for a forged token`);
        }
      });

      await ctx.step(`A ${service} preview without a token is a validation error`, async () => {
        const r = await ctx.client.as(ctx.P.OWNER).post(path, {});
        r.status([400, 404, 503]);
      });

      await ctx.step(`A ${service} preview whose token is not a string is a validation error`, async () => {
        // No JSON content-type, so the route schema does not run and the
        // handler must check the field type itself.
        const r = await ctx.client.as(ctx.P.OWNER).post(path, '{"token":1}', { raw: true });
        r.status([400, 404, 503]);
      });
    }
  },
);

// CHN-T7 — A Teams channel binding is one thread, and every thread of a
// channel reads `Team › Channel`. The list adds the thread's session title,
// which tells them apart. Teams is not reachable locally, so the names are
// seeded; a thread with no name stays unnamed when the project has no stored
// Teams service URL to ask.
flow(
  "CHN-T7",
  {
    domain: "channels",
    requires: ["database"],
    routes: ["GET /v1/workspaces/:projectId/channels/bindings"],
  },
  async (ctx) => {
    const team = await ctx.fixtures.team();
    const p = await team.project();
    const tenant = `ke2e-tenant-${randomUUID()}`;
    const general = `19:ke2e-general-${randomUUID().slice(0, 8)}@thread.tacv2`;
    const ids = {
      review: `${general};messageid=1700000000001`,
      standup: `${general};messageid=1700000000002`,
      unnamed: `19:ke2e-design-${randomUUID().slice(0, 8)}@thread.tacv2;messageid=1700000000003`,
      personal: `a:1ke2e-${randomUUID().slice(0, 8)}`,
    };
    type Row = { channelId: string; channelName: string | null; channelType: string | null; threadTitle: string | null };
    try {
      await ctx.step("a Teams project has two threads of one channel with sessions, an unnamed thread, and a personal chat", async () => {
        const accountId = await withDb(
          ctx,
          async (db) =>
            (await db.query("SELECT account_id FROM kortix.projects WHERE project_id = $1", [p.id])).rows[0].account_id as string,
        );
        const session = (name: string) =>
          createDatabaseSession(ctx.env, { projectId: p.id, accountId, userId: ctx.P.OWNER.userId!, metadata: { name } });
        const reviewSession = await session("<at>Kortix</at> Deploy review");
        const standupSession = await session("Standup notes");
        const personalSession = await session("Casual check-in");
        await withDb(ctx, async (db) => {
          await db.query("INSERT INTO kortix.chat_installs (platform, workspace_id, project_id) VALUES ('teams', $1, $2)", [
            tenant,
            p.id,
          ]);
          await db.query(
            `INSERT INTO kortix.chat_channel_bindings (platform, workspace_id, channel_id, project_id, channel_name, channel_type)
             VALUES ('teams', $1, $2, $5, 'KE2E Team › General', 'channel'),
                    ('teams', $1, $3, $5, 'KE2E Team › General', 'channel'),
                    ('teams', $1, $4, $5, NULL, NULL),
                    ('teams', $1, $6, $5, 'Alex Kim', 'personal')`,
            [tenant, ids.review, ids.standup, ids.unnamed, p.id, ids.personal],
          );
          await db.query(
            `INSERT INTO kortix.chat_threads (project_id, platform, workspace_id, thread_id, session_id)
             VALUES ($1, 'teams', $2, $3, $4), ($1, 'teams', $2, $5, $6), ($1, 'teams', $2, $7, $8)`,
            [p.id, tenant, ids.review, reviewSession, ids.standup, standupSession, ids.personal, personalSession],
          );
        });
      });

      await ctx.step("OWNER lists bindings: each channel thread carries its session title, without the bot's mention", async () => {
        const r = await ctx.client
          .as(ctx.P.OWNER)
          .get("/v1/workspaces/:projectId/channels/bindings", { params: { projectId: p.id } });
        r.status(200);
        const rows = new Map((r.json<{ bindings: Row[] }>().bindings).map((b) => [b.channelId, b]));
        const expectRow = (id: string, want: Partial<Row>) => {
          const row = rows.get(id);
          for (const [key, value] of Object.entries(want)) {
            if (row?.[key as keyof Row] !== value) {
              throw new Error(`CHN-T7: ${id} ${key} = ${JSON.stringify(row?.[key as keyof Row])}, want ${JSON.stringify(value)}`);
            }
          }
        };
        expectRow(ids.review, { channelName: "KE2E Team › General", threadTitle: "Deploy review" });
        expectRow(ids.standup, { channelName: "KE2E Team › General", threadTitle: "Standup notes" });
      });

      await ctx.step("a personal chat gets no thread title; an unnamed thread stays unnamed with no Teams service URL to ask", async () => {
        const r = await ctx.client
          .as(ctx.P.OWNER)
          .get("/v1/workspaces/:projectId/channels/bindings", { params: { projectId: p.id } });
        r.status(200);
        const rows = new Map((r.json<{ bindings: Row[] }>().bindings).map((b) => [b.channelId, b]));
        const personal = rows.get(ids.personal);
        const unnamed = rows.get(ids.unnamed);
        if (personal?.channelName !== "Alex Kim" || personal.threadTitle !== null) {
          throw new Error(`CHN-T7: the personal chat reads ${JSON.stringify(personal)}`);
        }
        if (!unnamed || unnamed.channelName !== null || unnamed.threadTitle !== null) {
          throw new Error(`CHN-T7: the unnamed thread reads ${JSON.stringify(unnamed)}`);
        }
      });

      await ctx.step("NONMEMBER cannot list them → 403/404", async () => {
        const r = await ctx.client
          .as(ctx.P.NONMEMBER)
          .get("/v1/workspaces/:projectId/channels/bindings", { params: { projectId: p.id } });
        r.status([403, 404]);
      });
    } finally {
      await withDb(ctx, async (db) => {
        for (const table of ["chat_threads", "chat_channel_bindings", "chat_installs"]) {
          await db.query(`DELETE FROM kortix.${table} WHERE platform = 'teams' AND workspace_id = $1`, [tenant]);
        }
      }).catch(() => {});
    }
  },
);

// CHN-TG1 — Telegram channel connector: every project can connect a bot (no
// flag), a malformed token is refused before any call to Telegram, and the
// allowed-user list and every per-user route need an install.
flow(
  "CHN-TG1",
  {
    domain: "channels",
    routes: [
      "GET /v1/workspaces/:projectId/channels/telegram/installation",
      "POST /v1/workspaces/:projectId/channels/telegram/connect",
      "PUT /v1/workspaces/:projectId/channels/telegram/allowed-users",
      "DELETE /v1/workspaces/:projectId/channels/telegram",
      "GET /v1/workspaces/:projectId/channels/telegram/users",
      "GET /v1/workspaces/:projectId/channels/telegram/users/:user_id/photo",
      "POST /v1/workspaces/:projectId/channels/telegram/allowed-users",
      "DELETE /v1/workspaces/:projectId/channels/telegram/allowed-users/:user_id",
      "DELETE /v1/workspaces/:projectId/channels/telegram/access-requests/:user_id",
    ],
  },
  async (ctx) => {
    const on = await ctx.fixtures.project({ metadata: { experimental: { connectors_v2: false } } });

    await ctx.step("a project that once stored connectors_v2 off (now graduated) reads a null installation with no bot", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .get("/v1/workspaces/:projectId/channels/telegram/installation", { params: { projectId: on.id } });
      r.status(200);
      if (r.json<unknown>() !== null) throw new Error(`expected null installation, got ${JSON.stringify(r.json())}`);
    });

    await ctx.step("a malformed bot token is refused with 400 before any call to Telegram", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post("/v1/workspaces/:projectId/channels/telegram/connect", { bot_token: "not-a-token" }, { params: { projectId: on.id } });
      r.status(400).body().has("$.code", "telegram_token_invalid");
    });

    await ctx.step("allowed users: non-numeric ids → 400; valid ids without a bot → 404 telegram_not_connected", async () => {
      const bad = await ctx.client
        .as(ctx.P.OWNER)
        .put("/v1/workspaces/:projectId/channels/telegram/allowed-users", { user_ids: ["@someone"] }, { params: { projectId: on.id } });
      bad.status(400).body().has("$.code", "telegram_user_ids_invalid");
      const missing = await ctx.client
        .as(ctx.P.OWNER)
        .put("/v1/workspaces/:projectId/channels/telegram/allowed-users", { user_ids: ["12345"] }, { params: { projectId: on.id } });
      missing.status(404).body().has("$.code", "telegram_not_connected");
    });

    await ctx.step("disconnect is idempotent → 200 ok", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .del("/v1/workspaces/:projectId/channels/telegram", { params: { projectId: on.id } });
      r.status(200).body().has("$.ok", true);
    });

    await ctx.step("a non-member cannot connect a bot → 403/404", async () => {
      const r = await ctx.client
        .as(ctx.P.NONMEMBER)
        .post("/v1/workspaces/:projectId/channels/telegram/connect", { bot_token: "not-a-token" }, { params: { projectId: on.id } });
      r.status([403, 404]);
    });

    await ctx.step("without a bot, every user route answers 404 telegram_not_connected; a malformed user id → 400", async () => {
      const owner = ctx.client.as(ctx.P.OWNER);
      const params = { projectId: on.id };
      const userParams = { projectId: on.id, user_id: "12345" };
      (await owner.get("/v1/workspaces/:projectId/channels/telegram/users", { params })).status(404).body().has("$.code", "telegram_not_connected");
      (await owner.get("/v1/workspaces/:projectId/channels/telegram/users/:user_id/photo", { params: userParams }))
        .status(404)
        .body()
        .has("$.code", "telegram_not_connected");
      (await owner.post("/v1/workspaces/:projectId/channels/telegram/allowed-users", { user_id: "@someone" }, { params }))
        .status(400)
        .body()
        .has("$.code", "telegram_user_ids_invalid");
      (await owner.post("/v1/workspaces/:projectId/channels/telegram/allowed-users", { user_id: "12345" }, { params }))
        .status(404)
        .body()
        .has("$.code", "telegram_not_connected");
      (await owner.del("/v1/workspaces/:projectId/channels/telegram/allowed-users/:user_id", { params: userParams }))
        .status(404)
        .body()
        .has("$.code", "telegram_not_connected");
      (await owner.del("/v1/workspaces/:projectId/channels/telegram/access-requests/:user_id", { params: userParams }))
        .status(404)
        .body()
        .has("$.code", "telegram_not_connected");
    });
  },
);

// CHN-TG3 — Telegram access requests: the installation counts the waiting
// requests, the user list names them, a project read never carries them, and
// an admin allows, removes and dismisses users one at a time. The install is
// seeded directly (connect needs Telegram's getMe) and stores no bot token, so
// the user list makes no call to Telegram.
flow(
  "CHN-TG3",
  {
    domain: "channels",
    requires: ["database"],
    routes: [
      "GET /v1/workspaces/:projectId/channels/telegram/installation",
      "GET /v1/workspaces/:projectId/channels/telegram/users",
      "GET /v1/workspaces/:projectId/channels/telegram/users/:user_id/photo",
      "POST /v1/workspaces/:projectId/channels/telegram/allowed-users",
      "DELETE /v1/workspaces/:projectId/channels/telegram/allowed-users/:user_id",
      "DELETE /v1/workspaces/:projectId/channels/telegram/access-requests/:user_id",
      "GET /v1/workspaces/:projectId",
    ],
  },
  async (ctx) => {
    // A bot install with one allowed user and one access request, as the webhook stores them.
    const botId = String(5_000_000_000 + Math.floor(Math.random() * 1_000_000));
    const seeded = await ctx.fixtures.project({
      metadata: {
        telegram: {
          allowedUserIds: ["700001"],
          accessRequests: [
            { id: "700002", username: "ke2e_requester", first_name: "Synthetic", last_name: null, last_seen: new Date().toISOString() },
          ],
        },
      },
    });
    const params = { projectId: seeded.id };
    try {
      await withDb(ctx, (db) =>
        db.query("INSERT INTO kortix.chat_installs (platform, workspace_id, project_id) VALUES ('telegram', $1, $2)", [botId, seeded.id]),
      );

      await ctx.step("the installation counts the waiting request; the user list names it from the stored request", async () => {
        const owner = ctx.client.as(ctx.P.OWNER);
        (await owner.get("/v1/workspaces/:projectId/channels/telegram/installation", { params }))
          .status(200)
          .body()
          .has("$.bot_id", botId)
          .has("$.allowed_user_ids", ["700001"])
          .has("$.access_request_count", 1);
        (await owner.get("/v1/workspaces/:projectId/channels/telegram/users", { params }))
          .status(200)
          .body()
          .has("$.allowed", [
            { user_id: "700001", username: null, first_name: null, last_name: null, photo_version: null, known: false },
          ])
          .has("$.requests[0].user_id", "700002")
          .has("$.requests[0].username", "ke2e_requester")
          .has("$.requests[0].first_name", "Synthetic")
          .has("$.requests[0].known", true)
          .exists("$.requests[0].last_seen");
      });

      await ctx.step("a project read never carries the Telegram lists in its metadata", async () => {
        const r = await ctx.client.as(ctx.P.OWNER).get("/v1/workspaces/:projectId", { params });
        r.status(200);
        const metadata = r.json<{ metadata?: Record<string, unknown> }>().metadata ?? {};
        if ("telegram" in metadata) throw new Error(`project metadata exposes telegram: ${JSON.stringify(metadata.telegram)}`);
      });

      await ctx.step("allow moves the request to the allowed list; remove and dismiss are idempotent", async () => {
        const owner = ctx.client.as(ctx.P.OWNER);
        (await owner.post("/v1/workspaces/:projectId/channels/telegram/allowed-users", { user_id: "700002" }, { params }))
          .status(200)
          .body()
          .has("$.allowed_user_ids", ["700001", "700002"])
          .has("$.access_request_count", 0);
        (await owner.get("/v1/workspaces/:projectId/channels/telegram/users", { params })).status(200).body().has("$.requests", []);
        for (let i = 0; i < 2; i++) {
          (await owner.del("/v1/workspaces/:projectId/channels/telegram/allowed-users/:user_id", { params: { ...params, user_id: "700002" } }))
            .status(200)
            .body()
            .has("$.allowed_user_ids", ["700001"]);
          (await owner.del("/v1/workspaces/:projectId/channels/telegram/access-requests/:user_id", { params: { ...params, user_id: "700002" } }))
            .status(200)
            .body()
            .has("$.access_request_count", 0);
        }
      });

      await ctx.step("a non-member reads no Telegram identities and allows no one → 403/404", async () => {
        const stranger = ctx.client.as(ctx.P.NONMEMBER);
        (await stranger.get("/v1/workspaces/:projectId/channels/telegram/users", { params })).status([403, 404]);
        (await stranger.get("/v1/workspaces/:projectId/channels/telegram/users/:user_id/photo", { params: { ...params, user_id: "700001" } })).status([403, 404]);
        (await stranger.post("/v1/workspaces/:projectId/channels/telegram/allowed-users", { user_id: "700003" }, { params })).status([403, 404]);
      });
    } finally {
      await withDb(ctx, (db) =>
        db.query("DELETE FROM kortix.chat_installs WHERE platform = 'telegram' AND workspace_id = $1", [botId]),
      ).catch(() => {});
    }
  },
);

// CHN-EM1 — Email domains: which addresses a Resend key can create inboxes
// on. The managed team offers only its managed domain (operator switch);
// custom domains need the project's own key; malformed input is refused
// before any Resend call; the flag gates every route.
flow(
  "CHN-EM1",
  {
    domain: "channels",
    routes: [
      "POST /v1/workspaces/:projectId/channels/email/domains",
      "POST /v1/workspaces/:projectId/channels/email/domains/add",
      "POST /v1/workspaces/:projectId/channels/email/domains/verify",
    ],
  },
  async (ctx) => {
    const off = await ctx.fixtures.sharedProject();
    const p = await emailProject(ctx);
    const params = { params: { projectId: p.id } };
    const mode = (
      await ctx.client.as(ctx.P.OWNER).get("/v1/workspaces/:projectId/channels/email/mode", params)
    ).json<{ managed_available: boolean; managed_domain: string | null }>();

    await ctx.step("flag off → 403 feature_disabled email_channel", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post("/v1/workspaces/:projectId/channels/email/domains", {}, { params: { projectId: off.id } });
      r.status(403).body().has("$.feature", "email_channel");
    });
    await ctx.step("no key → the one managed domain, or 400 email_key_required when managed is off", async () => {
      const r = await ctx.client.as(ctx.P.OWNER).post("/v1/workspaces/:projectId/channels/email/domains", {}, params);
      if (mode.managed_available) {
        r.status(200).body().has("$.managed", true).has("$.domains[0].domain", mode.managed_domain ?? "");
        const domains = r.json<{ domains: unknown[] }>().domains;
        if (domains.length !== 1) throw new Error(`managed team must offer exactly one domain, got ${domains.length}`);
      } else {
        r.status(400).body().has("$.code", "email_key_required");
      }
    });
    await ctx.step("adding a domain without your own key → 400 email_key_required", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post("/v1/workspaces/:projectId/channels/email/domains/add", { domain: "mail.example.com" }, params);
      r.status(400).body().has("$.code", "email_key_required");
    });
    await ctx.step("a malformed domain → 400 invalid_domain before any Resend call", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post("/v1/workspaces/:projectId/channels/email/domains/add", { api_key: "re_bogus", domain: "nope" }, params);
      r.status(400).body().has("$.code", "invalid_domain");
    });
    await ctx.step("verify without a domain_id → 400 invalid_domain", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post("/v1/workspaces/:projectId/channels/email/domains/verify", { api_key: "re_bogus" }, params);
      r.status(400).body().has("$.code", "invalid_domain");
    });
    await ctx.step("NONMEMBER → 403/404; ANON → 401", async () => {
      const r = await ctx.client.as(ctx.P.NONMEMBER).post("/v1/workspaces/:projectId/channels/email/domains", {}, params);
      r.status([403, 404]);
      const anon = await ctx.client.as(ctx.P.ANON).post("/v1/workspaces/:projectId/channels/email/domains", {}, params);
      anon.status(401);
    });
  },
);

// CHN-EM2 — Email inboxes are accounts of the kortix_email connector: list,
// add, update, remove. Only the paths that call no Resend run here (the local
// profile has no external email); the live add/route/remove proof is manual.
flow(
  "CHN-EM2",
  {
    domain: "channels",
    routes: [
      "GET /v1/workspaces/:projectId/channels/email/inboxes",
      "POST /v1/workspaces/:projectId/channels/email/inboxes",
      "PATCH /v1/workspaces/:projectId/channels/email/inboxes/:connectionId",
      "DELETE /v1/workspaces/:projectId/channels/email/inboxes/:connectionId",
    ],
  },
  async (ctx) => {
    const off = await ctx.fixtures.sharedProject();
    const p = await emailProject(ctx);
    const params = { params: { projectId: p.id } };
    const missing = { params: { projectId: p.id, connectionId: "00000000-0000-4000-8000-000000000000" } };

    await ctx.step("flag off → the list is empty and an add is 403 feature_disabled email_channel", async () => {
      const list = await ctx.client
        .as(ctx.P.OWNER)
        .get("/v1/workspaces/:projectId/channels/email/inboxes", { params: { projectId: off.id } });
      list.status(200).body().has("$.inboxes", []);
      const add = await ctx.client
        .as(ctx.P.OWNER)
        .post("/v1/workspaces/:projectId/channels/email/inboxes", { username: "help" }, { params: { projectId: off.id } });
      add.status(403).body().has("$.feature", "email_channel");
    });
    await ctx.step("flag on, no inbox yet → GET answers an empty list", async () => {
      const r = await ctx.client.as(ctx.P.OWNER).get("/v1/workspaces/:projectId/channels/email/inboxes", params);
      r.status(200).body().has("$.inboxes", []);
    });
    await ctx.step("share must be me or project → 400 invalid_share before any Resend call", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post("/v1/workspaces/:projectId/channels/email/inboxes", { username: "help", share: "team", api_key: "re_bogus" }, params);
      r.status(400).body().has("$.code", "invalid_share");
    });
    await ctx.step("own key without a domain → 400 invalid_domain; blank agent → 400 invalid_agent", async () => {
      const noDomain = await ctx.client
        .as(ctx.P.OWNER)
        .post("/v1/workspaces/:projectId/channels/email/inboxes", { username: "help", api_key: "re_bogus" }, params);
      noDomain.status(400).body().has("$.code", "invalid_domain");
      const blank = await ctx.client
        .as(ctx.P.OWNER)
        .post("/v1/workspaces/:projectId/channels/email/inboxes", { username: "help", api_key: "re_bogus", agent_name: "  " }, params);
      blank.status(400).body().has("$.code", "invalid_agent");
    });
    await ctx.step("PATCH and DELETE of an unknown inbox → 404 email_inbox_not_found", async () => {
      const patch = await ctx.client
        .as(ctx.P.OWNER)
        .patch("/v1/workspaces/:projectId/channels/email/inboxes/:connectionId", { label: "x" }, missing);
      patch.status(404).body().has("$.code", "email_inbox_not_found");
      const del = await ctx.client.as(ctx.P.OWNER).del("/v1/workspaces/:projectId/channels/email/inboxes/:connectionId", missing);
      del.status(404).body().has("$.code", "email_inbox_not_found");
    });
    await ctx.step("NONMEMBER → 403/404; ANON → 401", async () => {
      const r = await ctx.client.as(ctx.P.NONMEMBER).get("/v1/workspaces/:projectId/channels/email/inboxes", params);
      r.status([403, 404]);
      const anon = await ctx.client.as(ctx.P.ANON).get("/v1/workspaces/:projectId/channels/email/inboxes", params);
      anon.status(401);
    });
  },
);

// CHN-35 — an agent's face as a PNG, public: Slack fetches it as the message icon (`icon_url`).
flow(
  "CHN-35",
  { domain: "channels", tags: ["smoke"], routes: ["GET /v1/agent-marks/:file"] },
  async (ctx) => {
    await ctx.step("ANON GET /v1/agent-marks/mykortix.png → 200 image/png, PNG bytes", async () => {
      const r = await ctx.client.as(ctx.P.ANON).get("/v1/agent-marks/mykortix.png");
      r.status(200).headerEquals("content-type", "image/png");
      // The PNG signature is \x89 P N G; a text decode keeps the three letters.
      if (r.text().slice(1, 4) !== "PNG") throw new Error("agent mark body is not a PNG");
    });
    await ctx.step("a file that is not <slug>.png, or a slug outside [a-z0-9_-], → 404", async () => {
      (await ctx.client.as(ctx.P.ANON).get("/v1/agent-marks/mykortix.jpg")).status(404);
      (await ctx.client.as(ctx.P.ANON).get("/v1/agent-marks/My%20Agent.png")).status(404);
    });
  },
);

// ─── Channels v2: a channel stores its own messages (flag `channels`) ───────
// Spec: tests/spec/end-to-end.md § Channels v2 (CHN-MSG-*). Source of truth:
// apps/api/src/channels/kortix/. The People routes act for a person; agents
// post from their sessions (owned by the agent bridge, not covered here).

const CM = {
  messages: '/v1/workspaces/:projectId/spaces/:spaceId/messages',
  thread: '/v1/workspaces/:projectId/spaces/:spaceId/messages/:messageId/thread',
  message: '/v1/workspaces/:projectId/channel-messages/:messageId',
  reaction: '/v1/workspaces/:projectId/channel-messages/:messageId/reactions/:emoji',
  read: '/v1/workspaces/:projectId/spaces/:spaceId/read',
  readAll: '/v1/workspaces/:projectId/channels/read-all',
  typing: '/v1/workspaces/:projectId/spaces/:spaceId/typing',
  overview: '/v1/workspaces/:projectId/channels/overview',
  inbox: '/v1/workspaces/:projectId/channels/inbox',
  search: '/v1/workspaces/:projectId/channels/search',
  stream: '/v1/workspaces/:projectId/channels/stream',
  direct: '/v1/workspaces/:projectId/spaces/direct',
  spaces: '/v1/workspaces/:projectId/spaces',
} as const;
const cmRoute = (method: string, path: string) => `${method} ${path.replace('/v1/workspaces/:projectId', '/v1/projects/:workspaceId')}`;

interface CMsg {
  message_id: string;
  space_id: string;
  seq: number;
  thread_root_id: string | null;
  author_kind: string;
  author_user_id: string | null;
  text: string;
  mentions: { users: string[]; agents: string[]; spaces: string[] };
  reply_count: number;
  reply_participants: Array<{ kind: string; id: string }>;
  reactions: Array<{ emoji: string; count: number; user_ids: string[] }>;
  client_id: string | null;
  edited_at: string | null;
  deleted_at: string | null;
}
interface COverviewSpace {
  space_id: string;
  kind: string;
  last_seq: number;
  last_read_seq: number;
  unread_count: number;
  mention_count: number;
  unread_threads: number;
  muted: boolean;
  participant_ids: string[];
}

function expectCode(r: { statusCode: number; json<T>(): T; text(): string }, status: number, code: string) {
  if (r.statusCode !== status) throw new Error(`expected ${status} ${code}, got ${r.statusCode}: ${r.text()}`);
  const body = r.json<{ code?: string }>();
  if (body.code !== code) throw new Error(`expected ${code}, got ${r.text()}`);
}

/** A workspace with `channels` on, its `#general`, and a second member. */
async function channelsWorld(ctx: FlowContext) {
  const opened = await openWorld(ctx, { features: ['channels'] });
  const member: Principal = await opened.team.addMember('member');
  const projectId = opened.project.id;
  const general = (await opened.world.owner.get(CM.spaces, { params: { projectId } }))
    .status(200)
    .json<{ spaces: Array<{ space_id: string; is_default: boolean }> }>()
    .spaces.find((s) => s.is_default)?.space_id;
  if (!general) throw new Error('no #general');
  return { ...opened, member, projectId, general };
}

function bearer(principal: Principal): string {
  const token = (principal as { auth?: { token?: string } }).auth?.token;
  if (!token) throw new Error(`${principal.label} has no bearer token`);
  return token;
}

/** Read SSE frames until `until` holds or 15 s pass. */
async function readFrames(
  ctx: FlowContext,
  principal: Principal,
  projectId: string,
  query: string,
  until: (frames: Array<{ id: string | null; type: string; data: any }>) => boolean,
  during?: () => Promise<void>,
) {
  const controller = new AbortController();
  const frames: Array<{ id: string | null; type: string; data: any }> = [];
  try {
    const response = await fetch(`${ctx.env.apiUrl}/workspaces/${projectId}/channels/stream${query}`, {
      headers: { accept: 'text/event-stream', authorization: `Bearer ${bearer(principal)}` },
      signal: controller.signal,
    });
    if (response.status !== 200) throw new Error(`stream must open 200, got ${response.status}: ${await response.text()}`);
    if (!(response.headers.get('content-type') ?? '').includes('text/event-stream')) throw new Error('not an event stream');
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let started = false;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !until(frames)) {
      const { done, value } = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) => setTimeout(() => resolve({ done: true, value: undefined }), Math.max(1, deadline - Date.now()))),
      ]);
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let at: number;
      while ((at = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        let id: string | null = null;
        let type = '';
        let data = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('id: ')) id = line.slice(4);
          else if (line.startsWith('event: ')) type = line.slice(7);
          else if (line.startsWith('data: ')) data += line.slice(6);
        }
        if (type) frames.push({ id, type, data: data ? JSON.parse(data) : null });
      }
      if (!started && frames.some((f) => f.type === 'ready') && during) {
        started = true;
        await during();
      }
    }
  } finally {
    controller.abort();
  }
  return frames;
}

flow(
  'CHN-MSG-1',
  {
    domain: 'channels',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [
      cmRoute('GET', CM.messages), cmRoute('POST', CM.messages), cmRoute('GET', CM.thread),
      cmRoute('PATCH', CM.message), cmRoute('DELETE', CM.message), 'PATCH /v1/projects/:projectId/features',
    ],
  },
  async (ctx) => {
    const { world, member, projectId, general } = await channelsWorld(ctx);
    const owner = world.owner;
    const asMember = ctx.client.as(member);
    const memberId = member.userId!;
    const params = { projectId, spaceId: general };

    await ctx.step('the flag off → 403 feature_disabled on the page read and the post; an unknown space → 404 space_not_found', async () => {
      await world.setFeature('channels', false);
      expectCode(await owner.get(CM.messages, { params }), 403, 'feature_disabled');
      expectCode(await owner.post(CM.messages, { text: 'x', client_id: 'c0' }, { params }), 403, 'feature_disabled');
      await world.setFeature('channels', true);
      expectCode(await owner.get(CM.messages, { params: { projectId, spaceId: randomUUID() } }), 404, 'space_not_found');
    });

    let root: CMsg;
    await ctx.step('the owner posts with a mention of the member and an agent → 201 with seq 1 and the parsed mentions; the same client_id again → 200 created:false, same message', async () => {
      const text = `hello <@user:${memberId}> and <@agent:kortix>`;
      const first = (await owner.post(CM.messages, { text, client_id: 'c-root' }, { params })).status(201).json<{ message: CMsg; created: boolean }>();
      if (!first.created || first.message.seq !== 1 || first.message.author_kind !== 'person') throw new Error(JSON.stringify(first));
      if (first.message.mentions.users.join() !== memberId || first.message.mentions.agents.join() !== 'kortix') throw new Error(JSON.stringify(first.message.mentions));
      const again = (await owner.post(CM.messages, { text, client_id: 'c-root' }, { params })).status(200).json<{ message: CMsg; created: boolean }>();
      if (again.created || again.message.message_id !== first.message.message_id) throw new Error(JSON.stringify(again));
      expectCode(await asMember.post(CM.messages, { text: 'steal', client_id: 'c-root' }, { params }), 409, 'client_id_conflict');
      expectCode(await owner.post(CM.messages, { text: '   ', client_id: 'c-empty' }, { params }), 422, 'channel_invalid');
      root = first.message;
    });

    await ctx.step('the member replies twice in the thread → seq 2 and 3; the root carries reply_count 2 and the member as its one reply participant; the channel page holds only the root', async () => {
      for (const [i, text] of ['reply one', 'reply two'].entries()) {
        const r = (await asMember.post(CM.messages, { text, client_id: `c-r${i}`, thread_root_id: root.message_id }, { params })).status(201).json<{ message: CMsg }>();
        if (r.message.seq !== i + 2 || r.message.thread_root_id !== root.message_id) throw new Error(JSON.stringify(r));
      }
      const thread = (await owner.get(CM.thread, { params: { ...params, messageId: root.message_id } })).status(200).json<{ root: CMsg; replies: CMsg[] }>();
      if (thread.root.reply_count !== 2 || thread.replies.map((m) => m.text).join('|') !== 'reply one|reply two') throw new Error(JSON.stringify(thread));
      if (JSON.stringify(thread.root.reply_participants) !== JSON.stringify([{ kind: 'person', id: memberId }])) throw new Error(JSON.stringify(thread.root.reply_participants));
      const page = (await owner.get(CM.messages, { params })).status(200).json<{ messages: CMsg[]; last_seq: number; has_more_before: boolean }>();
      if (page.messages.map((m) => m.message_id).join() !== root.message_id || page.last_seq !== 3 || page.has_more_before) throw new Error(JSON.stringify(page));
    });

    await ctx.step('paging: 3 more posts; limit=2 → the newest 2 with has_more_before; before_seq of the first → the older ones; after_seq=0 → oldest first', async () => {
      for (const n of [1, 2, 3]) (await owner.post(CM.messages, { text: `m${n}`, client_id: `c-m${n}` }, { params })).status(201);
      const newest = (await owner.get(CM.messages, { params, query: { limit: 2 } })).status(200).json<{ messages: CMsg[]; has_more_before: boolean }>();
      if (newest.messages.map((m) => m.text).join() !== 'm2,m3' || !newest.has_more_before) throw new Error(JSON.stringify(newest));
      const older = (await owner.get(CM.messages, { params, query: { before_seq: newest.messages[0]!.seq, limit: 10 } })).status(200).json<{ messages: CMsg[]; has_more_before: boolean; has_more_after: boolean }>();
      if (older.messages.length !== 2 || older.messages[1]!.text !== 'm1' || older.has_more_before || !older.has_more_after) throw new Error(JSON.stringify(older));
      const oldest = (await owner.get(CM.messages, { params, query: { after_seq: 0, limit: 1 } })).status(200).json<{ messages: CMsg[]; has_more_after: boolean }>();
      if (oldest.messages[0]!.message_id !== root.message_id || !oldest.has_more_after) throw new Error(JSON.stringify(oldest));
    });

    await ctx.step('edit: the member → 403 not_author; the owner → 200 with edited_at and re-parsed mentions; delete of a reply → the root counts 1 reply, the thread lists 1', async () => {
      const at = { projectId, messageId: root.message_id };
      expectCode(await asMember.patch(CM.message, { text: 'hijack' }, { params: at }), 403, 'not_author');
      const edited = (await owner.patch(CM.message, { text: 'hello again <@agent:kortix>' }, { params: at })).status(200).json<CMsg>();
      if (!edited.edited_at || edited.mentions.users.length !== 0 || edited.mentions.agents.join() !== 'kortix') throw new Error(JSON.stringify(edited));
      const thread = (await owner.get(CM.thread, { params: { ...params, messageId: root.message_id } })).status(200).json<{ replies: CMsg[] }>();
      (await asMember.del(CM.message, { params: { projectId, messageId: thread.replies[0]!.message_id } })).status(200);
      const after = (await owner.get(CM.thread, { params: { ...params, messageId: root.message_id } })).status(200).json<{ root: CMsg; replies: CMsg[] }>();
      if (after.root.reply_count !== 1 || after.replies.map((m) => m.text).join() !== 'reply two') throw new Error(JSON.stringify(after));
      expectCode(await asMember.del(CM.message, { params: { projectId, messageId: thread.replies[0]!.message_id } }), 404, 'message_not_found');
    });
  },
);

flow(
  'CHN-MSG-2',
  {
    domain: 'channels',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [
      cmRoute('POST', CM.messages), cmRoute('PUT', CM.reaction), cmRoute('DELETE', CM.reaction), cmRoute('POST', CM.read),
      cmRoute('POST', CM.readAll), cmRoute('GET', CM.overview), cmRoute('GET', CM.inbox), 'PATCH /v1/projects/:projectId/features',
    ],
  },
  async (ctx) => {
    const { world, member, projectId, general } = await channelsWorld(ctx);
    const owner = world.owner;
    const asMember = ctx.client.as(member);
    const memberId = member.userId!;
    const params = { projectId, spaceId: general };
    const overviewOf = async (who: typeof owner) =>
      (await who.get(CM.overview, { params: { projectId } })).status(200).json<{ spaces: COverviewSpace[]; inbox_unread: number; cursor: number }>();

    let mine: CMsg;
    await ctx.step('the member posts; the owner posts twice, once mentioning the member → the member sees 2 unread and 1 mention in #general; the owner, whose own post read the channel, sees 0', async () => {
      mine = (await asMember.post(CM.messages, { text: 'from member', client_id: 'm1' }, { params })).status(201).json<{ message: CMsg }>().message;
      (await owner.post(CM.messages, { text: 'plain', client_id: 'o1' }, { params })).status(201);
      (await owner.post(CM.messages, { text: `ping <@user:${memberId}>`, client_id: 'o2' }, { params })).status(201);
      const m = (await overviewOf(asMember)).spaces.find((s) => s.space_id === general)!;
      if (m.unread_count !== 2 || m.mention_count !== 1 || m.last_seq !== 3 || m.last_read_seq !== 1) throw new Error(JSON.stringify(m));
      const o = (await overviewOf(owner)).spaces.find((s) => s.space_id === general)!;
      if (o.unread_count !== 0 || o.mention_count !== 0 || o.last_read_seq !== 3) throw new Error(JSON.stringify(o));
    });

    await ctx.step('reactions: the owner adds 👍 twice (second changed:false) and 🎉; the member adds 👍 → 👍 counts 2; the owner removes 👍 → 1; a bad emoji → 422', async () => {
      const at = (emoji: string) => ({ projectId, messageId: mine.message_id, emoji });
      const a = (await owner.put(CM.reaction, undefined, { params: at('👍') })).status(200).json<{ changed: boolean }>();
      const b = (await owner.put(CM.reaction, undefined, { params: at('👍') })).status(200).json<{ changed: boolean }>();
      if (!a.changed || b.changed) throw new Error(JSON.stringify([a, b]));
      (await owner.put(CM.reaction, undefined, { params: at('🎉') })).status(200);
      const c = (await asMember.put(CM.reaction, undefined, { params: at('👍') })).status(200).json<{ reactions: Array<{ emoji: string; count: number }> }>();
      if (c.reactions.map((r) => `${r.emoji}${r.count}`).join() !== '👍2,🎉1') throw new Error(JSON.stringify(c));
      const d = (await owner.del(CM.reaction, { params: at('👍') })).status(200).json<{ reactions: Array<{ emoji: string; count: number }> }>();
      if (d.reactions.map((r) => `${r.emoji}${r.count}`).join() !== '👍1,🎉1') throw new Error(JSON.stringify(d));
      expectCode(await owner.put(CM.reaction, undefined, { params: at('a b') }), 422, 'channel_invalid');
    });

    await ctx.step('inbox: the member has an unread mention and a reaction (🎉 by the owner); mentions tab lists one; unread=1 drops nothing yet', async () => {
      const all = (await asMember.get(CM.inbox, { params: { projectId }, query: { tab: 'all', unread: '1' } })).status(200).json<{ items: Array<{ kind: string; unread: boolean; reaction: { emoji: string } | null }> }>();
      const kinds = all.items.map((i) => (i.kind === 'reaction' ? `reaction:${i.reaction!.emoji}` : i.kind)).sort();
      if (kinds.join() !== 'mention,reaction:🎉') throw new Error(JSON.stringify(all));
      const mentions = (await asMember.get(CM.inbox, { params: { projectId }, query: { tab: 'mentions' } })).status(200).json<{ items: unknown[] }>();
      if (mentions.items.length !== 1) throw new Error(JSON.stringify(mentions));
      expectCode(await asMember.get(CM.inbox, { params: { projectId }, query: { tab: 'nope' } }), 422, 'channel_invalid');
    });

    await ctx.step('read: the member reads to seq 2 → 1 unread, 1 mention; mark unread at seq 2 → back to 2 unread; mute → muted; read with no seq → 0 unread and the inbox has no unread mention', async () => {
      const r1 = (await asMember.post(CM.read, { seq: 2 }, { params })).status(200).json<{ last_read_seq: number }>();
      if (r1.last_read_seq !== 2) throw new Error(JSON.stringify(r1));
      let m = (await overviewOf(asMember)).spaces.find((s) => s.space_id === general)!;
      if (m.unread_count !== 1 || m.mention_count !== 1) throw new Error(JSON.stringify(m));
      // A plain read never moves back.
      const back = (await asMember.post(CM.read, { seq: 1 }, { params })).status(200).json<{ last_read_seq: number }>();
      if (back.last_read_seq !== 2) throw new Error(JSON.stringify(back));
      (await asMember.post(CM.read, { seq: 2, mark_unread: true }, { params })).status(200);
      m = (await overviewOf(asMember)).spaces.find((s) => s.space_id === general)!;
      if (m.unread_count !== 2 || m.last_read_seq !== 1) throw new Error(JSON.stringify(m));
      const muted = (await asMember.post(CM.read, { muted: true }, { params })).status(200).json<{ muted: boolean; last_read_seq: number }>();
      if (!muted.muted || muted.last_read_seq !== 1) throw new Error(JSON.stringify(muted));
      (await asMember.post(CM.read, {}, { params })).status(200);
      m = (await overviewOf(asMember)).spaces.find((s) => s.space_id === general)!;
      if (m.unread_count !== 0 || m.mention_count !== 0 || !m.muted) throw new Error(JSON.stringify(m));
      const unread = (await asMember.get(CM.inbox, { params: { projectId }, query: { tab: 'mentions', unread: '1' } })).status(200).json<{ items: unknown[] }>();
      if (unread.items.length !== 0) throw new Error(JSON.stringify(unread));
    });

    await ctx.step('read-all: the member posts → the owner has 1 unread; POST /channels/read-all → 0 unread everywhere', async () => {
      (await asMember.post(CM.messages, { text: 'one more', client_id: 'm2' }, { params })).status(201);
      if ((await overviewOf(owner)).spaces.find((s) => s.space_id === general)!.unread_count !== 1) throw new Error('expected 1 unread');
      (await owner.post(CM.readAll, {}, { params: { projectId } })).status(200);
      const o = (await overviewOf(owner)).spaces.find((s) => s.space_id === general)!;
      if (o.unread_count !== 0) throw new Error(JSON.stringify(o));
    });
  },
);

flow(
  'CHN-MSG-3',
  {
    domain: 'channels',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [cmRoute('POST', CM.direct), cmRoute('POST', CM.messages), cmRoute('GET', CM.messages), cmRoute('GET', CM.search), cmRoute('GET', CM.overview), 'PATCH /v1/projects/:projectId/features'],
  },
  async (ctx) => {
    const { world, member, team, projectId, general } = await channelsWorld(ctx);
    const owner = world.owner;
    const asMember = ctx.client.as(member);
    const third = await team.addMember('member');
    const asThird = ctx.client.as(third);
    const memberId = member.userId!;

    let directId = '';
    await ctx.step('the owner opens a person DM with the member → 201 direct with both participants; again (and from the member) → 200 the same space; a non-member id → 422 not_project_member; no one else → 422', async () => {
      const opened = (await owner.post(CM.direct, { user_ids: [memberId] }, { params: { projectId } })).status(201).json<{ space_id: string; kind: string; participant_ids: string[]; created: boolean }>();
      if (opened.kind !== 'direct' || !opened.created || opened.participant_ids.length !== 2 || !opened.participant_ids.includes(memberId)) throw new Error(JSON.stringify(opened));
      directId = opened.space_id;
      const again = (await owner.post(CM.direct, { user_ids: [memberId] }, { params: { projectId } })).status(200).json<{ space_id: string; created: boolean }>();
      const theirs = (await asMember.post(CM.direct, { user_ids: [world.ownerUserId] }, { params: { projectId } })).status(200).json<{ space_id: string }>();
      if (again.space_id !== directId || again.created || theirs.space_id !== directId) throw new Error(JSON.stringify([again, theirs]));
      expectCode(await owner.post(CM.direct, { user_ids: [randomUUID()] }, { params: { projectId } }), 422, 'not_project_member');
      expectCode(await owner.post(CM.direct, { user_ids: [world.ownerUserId] }, { params: { projectId } }), 422, 'channel_invalid');
    });

    await ctx.step('a DM message: the member reads it; a third workspace member gets 404 space_not_found on read and post, and sees no such space in the overview', async () => {
      (await owner.post(CM.messages, { text: 'secret plan zebra', client_id: 'd1' }, { params: { projectId, spaceId: directId } })).status(201);
      const page = (await asMember.get(CM.messages, { params: { projectId, spaceId: directId } })).status(200).json<{ messages: CMsg[] }>();
      if (page.messages.map((m) => m.text).join() !== 'secret plan zebra') throw new Error(JSON.stringify(page));
      expectCode(await asThird.get(CM.messages, { params: { projectId, spaceId: directId } }), 404, 'space_not_found');
      expectCode(await asThird.post(CM.messages, { text: 'x', client_id: 'x' }, { params: { projectId, spaceId: directId } }), 404, 'space_not_found');
      const theirs = (await asThird.get(CM.overview, { params: { projectId } })).status(200).json<{ spaces: COverviewSpace[] }>();
      if (theirs.spaces.some((s) => s.space_id === directId)) throw new Error('a non-participant sees the DM');
      const members = (await asMember.get(CM.overview, { params: { projectId } })).status(200).json<{ spaces: COverviewSpace[] }>();
      const dm = members.spaces.find((s) => s.space_id === directId);
      if (!dm || dm.kind !== 'direct' || dm.unread_count !== 1 || dm.mention_count !== 1 || dm.participant_ids.length !== 2) throw new Error(JSON.stringify(dm));
    });

    await ctx.step('search: "zebra" finds the DM message for the member, nothing for the third member; a #general post is found by everyone; an empty q → 422', async () => {
      (await owner.post(CM.messages, { text: 'the zebra release is out', client_id: 'g1' }, { params: { projectId, spaceId: general } })).status(201);
      const forMember = (await asMember.get(CM.search, { params: { projectId }, query: { q: 'ZEBRA' } })).status(200).json<{ messages: CMsg[] }>();
      if (forMember.messages.length !== 2) throw new Error(JSON.stringify(forMember));
      const forThird = (await asThird.get(CM.search, { params: { projectId }, query: { q: 'zebra' } })).status(200).json<{ messages: CMsg[] }>();
      if (forThird.messages.length !== 1 || forThird.messages[0]!.space_id !== general) throw new Error(JSON.stringify(forThird));
      const percent = (await asMember.get(CM.search, { params: { projectId }, query: { q: '%' } })).status(200).json<{ messages: CMsg[] }>();
      if (percent.messages.length !== 0) throw new Error(`% must match itself only: ${JSON.stringify(percent)}`);
      expectCode(await asMember.get(CM.search, { params: { projectId }, query: { q: ' ' } }), 422, 'channel_invalid');
    });
  },
);

flow(
  'CHN-MSG-4',
  {
    domain: 'channels',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [cmRoute('GET', CM.stream), cmRoute('POST', CM.messages), cmRoute('POST', CM.typing), cmRoute('PUT', CM.reaction), cmRoute('GET', CM.overview), 'PATCH /v1/projects/:projectId/features'],
  },
  async (ctx) => {
    const { world, member, projectId, general } = await channelsWorld(ctx);
    const owner = world.owner;
    const asMember = ctx.client.as(member);
    const params = { projectId, spaceId: general };

    let cursor = 0;
    await ctx.step('the member opens the stream → ready; the owner posts, replies, reacts and types → message.created ×2, thread.updated, reaction.added and typing arrive in order; the owner\'s read.updated never reaches the member', async () => {
      const frames = await readFrames(
        ctx,
        member,
        projectId,
        '',
        (got) => got.some((f) => f.type === 'reaction.added') && got.some((f) => f.type === 'typing'),
        async () => {
          const root = (await owner.post(CM.messages, { text: 'live', client_id: 's1' }, { params })).status(201).json<{ message: CMsg }>().message;
          (await owner.post(CM.messages, { text: 'live reply', client_id: 's2', thread_root_id: root.message_id }, { params })).status(201);
          (await owner.put(CM.reaction, undefined, { params: { projectId, messageId: root.message_id, emoji: '👀' } })).status(200);
          (await owner.post(CM.typing, {}, { params })).status(200);
        },
      );
      const types = frames.map((f) => f.type).filter((t) => t !== 'heartbeat');
      const stored = types.filter((t) => t !== 'typing' && t !== 'ready');
      if (types[0] !== 'ready' || stored.join() !== 'message.created,message.created,thread.updated,reaction.added') throw new Error(types.join());
      if (!types.includes('typing')) throw new Error(`no typing frame: ${types.join()}`);
      const ids = frames.filter((f) => f.id !== null).map((f) => Number(f.id));
      if (ids.some((id, i) => i > 0 && id <= ids[i - 1]!)) throw new Error(`ids must increase: ${ids}`);
      if (frames.find((f) => f.type === 'thread.updated')!.data.payload.thread.reply_count !== 1) throw new Error('thread summary');
      cursor = ids.at(-1)!;
    });

    await ctx.step('resume: the member reconnects at the last id after one more post → only that message.created; the owner\'s stream at the same cursor also gets the owner\'s own read.updated', async () => {
      (await owner.post(CM.messages, { text: 'after reconnect', client_id: 's3' }, { params })).status(201);
      const frames = await readFrames(ctx, member, projectId, `?cursor=${cursor}`, (got) => got.some((f) => f.type === 'message.created'));
      const created = frames.filter((f) => f.type === 'message.created');
      if (created.length !== 1 || created[0]!.data.payload.message.text !== 'after reconnect') throw new Error(JSON.stringify(frames.map((f) => f.type)));
      if (frames.some((f) => f.type === 'read.updated')) throw new Error('the member got the owner\'s read state');
      const ownFrames = await readFrames(ctx, ctx.P.OWNER, projectId, `?cursor=${cursor}`, (got) => got.some((f) => f.type === 'read.updated'));
      if (!ownFrames.some((f) => f.type === 'read.updated')) throw new Error(JSON.stringify(ownFrames.map((f) => f.type)));
    });

    await ctx.step('a cursor ahead of the outbox → resync with the newest cursor, then ready', async () => {
      const frames = await readFrames(ctx, member, projectId, '?cursor=999999999999', (got) => got.some((f) => f.type === 'ready'));
      if (frames[0]?.type !== 'resync' || frames[0].data.payload.reason !== 'cursor_ahead' || frames[1]?.type !== 'ready') throw new Error(JSON.stringify(frames));
      const overview = (await asMember.get(CM.overview, { params: { projectId } })).status(200).json<{ cursor: number }>();
      if (frames[0].data.payload.cursor !== overview.cursor) throw new Error(`resync cursor ${frames[0].data.payload.cursor} vs overview ${overview.cursor}`);
    });
  },
);
