import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { AccessExtension } from "../../src/types.js";
import * as jwtMod from "../../src/auth/jwt.js";
import { upsertUser } from "../../src/db/queries.js";
import {
  call,
  createPgTestHarness,
  createTestContext,
  message,
  mintFixtureToken,
  post,
  session,
  stubGitHub,
  upload,
} from "./pg-fixture.js";

let harness: Awaited<ReturnType<typeof createPgTestHarness>>;
let pool: Pool;

beforeAll(async () => {
  harness = await createPgTestHarness();
  pool = harness.pool;
});

beforeEach(async () => {
  await harness.reset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await harness?.close();
});

async function dashboardCookie(ctx: ReturnType<typeof createTestContext>, id = "1"): Promise<string> {
  const epoch = await upsertUser(ctx, `github:${id}`, `user${id}`);
  const tok = await jwtMod.mintToken(ctx, { userId: `github:${id}`, username: `user${id}`, epoch, scopes: ["read"] }, 300);
  return `xtctx_dashboard=${tok}`;
}

describe("dashboard GitHub auth, assets, projects/skills, and session delete", () => {
  it("enforces security headers on dashboard HTML/CSS/JS and authenticates via shared /oauth/github/callback", async () => {
    const ctx = createTestContext(pool);
    const htmlRes = await call(ctx, "/dashboard");
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("Content-Security-Policy")).toContain("script-src 'self'");
    expect(htmlRes.headers.get("Content-Security-Policy")).not.toContain("unsafe-inline");
    expect(htmlRes.headers.get("Cache-Control")).toContain("no-store");
    expect(htmlRes.headers.get("X-Frame-Options")).toBe("DENY");

    stubGitHub(1, "user1");
    const loginRes = await call(ctx, "/dashboard/login", { method: "POST", headers: { Origin: ctx.publicUrl } });
    expect(loginRes.status).toBe(200);
    const { authorize_url } = (await loginRes.json()) as { authorize_url: string };
    const authUrl = new URL(authorize_url);
    expect(authUrl.searchParams.get("state")?.startsWith("dash.")).toBe(true);
    const binding = loginRes.headers.get("set-cookie")!.split(";")[0];

    const cb = await call(
      ctx,
      `/oauth/github/callback?${new URLSearchParams({ state: authUrl.searchParams.get("state")!, code: "gh-code" })}`,
      { headers: { Cookie: binding } },
    );
    expect(cb.status).toBe(302);
    expect(cb.headers.get("Location")).toBe(`${ctx.publicUrl}/dashboard`);
    const dashCookie = cb.headers.get("set-cookie")!.match(/(?:^|, )xtctx_dashboard=([^;]+)/)![0].replace(/^, /, "");
    expect((await call(ctx, "/dashboard/api/overview", { headers: { Cookie: dashCookie } })).status).toBe(200);
  });

  it("computes GIN-backed projects and skills rollups and enforces single-session delete isolation", async () => {
    const ctx = createTestContext(pool);
    const t1 = await mintFixtureToken(ctx, "1");
    const t2 = await mintFixtureToken(ctx, "2");

    await post(
      ctx,
      t1,
      upload(
        [
          session({ tool: "claude-code", sourceSessionId: "c1" }, [
            message(0, { content: "use xtctx", metadataJson: JSON.stringify({ skill: "xtctx-handoff", skills: ["plan-review"] }) }),
          ]),
          session({ tool: "github", sourceSessionId: "pr-10" }, [
            message(0, { content: "PR #10", metadataJson: JSON.stringify({ skill: "xtctx-handoff" }) }),
          ]),
        ],
        { project: { repoUrl: "github.com/owner/app", name: "app" } },
      ),
    );

    const c1 = await dashboardCookie(ctx, "1");
    const c2 = await dashboardCookie(ctx, "2");
    const overview = (await (
      await call(ctx, "/dashboard/api/overview", { headers: { Cookie: c1 } })
    ).json()) as {
      projects: Array<{ repo_url: string; sessions: number; messages: number; github_items: number }>;
      skills: Array<{ name: string; count: number }>;
    };
    expect(overview.projects).toHaveLength(1);
    expect(overview.projects[0]).toMatchObject({ repo_url: "github.com/owner/app", sessions: 2, messages: 2, github_items: 1 });
    expect(overview.skills).toEqual([
      { name: "xtctx-handoff", count: 2 },
      { name: "plan-review", count: 1 },
    ]);

    const ref = "github:1:claude-code:c1";
    expect((await call(ctx, `/dashboard/api/sessions?session=${encodeURIComponent(ref)}`, { method: "DELETE", headers: { Cookie: c1 } })).status).toBe(403);
    expect((await call(ctx, `/dashboard/api/sessions?session=${encodeURIComponent(ref)}`, { method: "DELETE", headers: { Cookie: c2, Origin: ctx.publicUrl } })).status).toBe(404);
    expect((await call(ctx, `/dashboard/api/sessions?session=${encodeURIComponent(ref)}`, { method: "DELETE", headers: { Cookie: c1, Origin: ctx.publicUrl } })).status).toBe(200);
    expect((await pool.query("SELECT COUNT(*)::int AS n FROM messages WHERE session_ref = $1", [ref])).rows[0].n).toBe(0);
  });

  it("handles dashboard search via POST body only, rejects GET without echoing, and never logs query terms", async () => {
    const ctx = createTestContext(pool);
    const t1 = await mintFixtureToken(ctx, "1");
    const needle = "SENSITIVE_DECISION_NEEDLE_8421";
    await post(
      ctx,
      t1,
      upload([session({ sourceSessionId: "s-search" }, [message(0, { content: `We decided ${needle} today` })])]),
    );
    const c1 = await dashboardCookie(ctx, "1");

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const getRes = await call(ctx, `/dashboard/api/search?q=${encodeURIComponent(needle)}`, {
      method: "GET",
      headers: { Cookie: c1 },
    });
    expect(getRes.status).toBe(405);
    expect(await getRes.text()).not.toContain(needle);

    const postRes = await call(ctx, "/dashboard/api/search", {
      method: "POST",
      headers: { Cookie: c1, Origin: ctx.publicUrl, "Content-Type": "application/json" },
      body: JSON.stringify({ query: needle, mode: "keyword" }),
    });
    expect(postRes.status).toBe(200);
    const body = (await postRes.json()) as { matches: Array<{ excerpt: string }> };
    expect(body.matches).toHaveLength(1);
    expect(body.matches[0].excerpt).toContain(needle);

    const logged = [...logSpy.mock.calls, ...errSpy.mock.calls].flat().join(" ");
    expect(logged).not.toContain(needle);
  });

  it("lists and individually revokes MCP credentials via dashboard API with tenant and origin checks", async () => {
    const ctx = createTestContext(pool);
    const t1 = await mintFixtureToken(ctx, "1");
    const c1 = await dashboardCookie(ctx, "1");
    const c2 = await dashboardCookie(ctx, "2");

    const tok1 = (await (
      await call(ctx, "/api/tokens", {
        method: "POST",
        token: t1,
        body: JSON.stringify({ projects: ["github.com/u1/a"], label: "Client One" }),
      })
    ).json()) as { id: string; token: string };
    const tok2 = (await (
      await call(ctx, "/api/tokens", {
        method: "POST",
        token: t1,
        body: JSON.stringify({ projects: ["github.com/u1/b"], label: "Client Two" }),
      })
    ).json()) as { id: string; token: string };

    const list1 = await call(ctx, "/dashboard/api/credentials", { headers: { Cookie: c1 } });
    expect(list1.status).toBe(200);
    expect(((await list1.json()) as { credentials: unknown[] }).credentials).toHaveLength(2);

    const list2 = await call(ctx, "/dashboard/api/credentials", { headers: { Cookie: c2 } });
    expect(list2.status).toBe(200);
    expect(((await list2.json()) as { credentials: unknown[] }).credentials).toHaveLength(0);

    // Missing Origin is refused (403); User 2 cannot revoke User 1's credential (404).
    expect((await call(ctx, `/dashboard/api/credentials?id=${encodeURIComponent(tok1.id)}`, { method: "DELETE", headers: { Cookie: c1 } })).status).toBe(403);
    expect((await call(ctx, `/dashboard/api/credentials?id=${encodeURIComponent(tok1.id)}`, { method: "DELETE", headers: { Cookie: c2, Origin: ctx.publicUrl } })).status).toBe(404);

    // User 1 revokes only Client One; Client Two and CLI sync stay active.
    const rev = await call(ctx, `/dashboard/api/credentials?id=${encodeURIComponent(tok1.id)}`, {
      method: "DELETE",
      headers: { Cookie: c1, Origin: ctx.publicUrl },
    });
    expect(rev.status).toBe(200);
    const rpc = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "xtctx_cloud_status", arguments: {} } });
    const res1 = await call(ctx, "/mcp", { method: "POST", token: tok1.token, body: rpc });
    expect(res1.status).toBe(401);
    expect(await res1.json()).toMatchObject({ error: "credential_revoked" });
    expect((await call(ctx, "/mcp", { method: "POST", token: tok2.token, body: rpc })).status).toBe(200);
    expect((await call(ctx, "/api/sync-capabilities", { method: "GET", token: t1 })).status).toBe(200);
  });
});

describe("allowlist-only default", () => {
  it("serves no payment routes and refuses accounts that are not allowlisted", async () => {
    const ctx = createTestContext(pool, { allowedGithubIds: "1" });
    const cookie = await dashboardCookie(ctx, "1");

    for (const path of ["/api/stripe/webhook", "/dashboard/api/billing/checkout", "/dashboard/api/billing/portal"]) {
      const res = await call(ctx, path, { method: "POST", headers: { Cookie: cookie, Origin: ctx.publicUrl } });
      expect(res.status, path).toBe(404);
    }

    const overview = (await (await call(ctx, "/dashboard/api/overview", { headers: { Cookie: cookie } })).json()) as Record<string, unknown>;
    expect(overview).not.toHaveProperty("billing");
    expect(overview.access).toBe(true);

    const outsider = await dashboardCookie(ctx, "999");
    expect((await call(ctx, "/dashboard/api/overview", { headers: { Cookie: outsider } })).status).toBe(401);
    expect((await call(ctx, "/dashboard/api/sessions", { headers: { Cookie: outsider } })).status).toBe(401);
  });

  it("deletes an allowlisted account from the dashboard without any extension", async () => {
    const ctx = createTestContext(pool, { allowedGithubIds: "1" });
    const token = await mintFixtureToken(ctx, "1");
    expect((await post(ctx, token, upload([session({ sourceSessionId: "d1" }, [message(0)])]))).status).toBe(200);
    const cookie = await dashboardCookie(ctx, "1");
    const deleted = await call(ctx, "/dashboard/api/account", {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: ctx.publicUrl },
    });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ deleted: true });
    expect((await pool.query("SELECT COUNT(*)::int AS n FROM sessions WHERE user_id = 'github:1'")).rows[0].n).toBe(0);
  });
});

describe("access extension seam", () => {
  function fakeAccess(granted: Set<string>, options: { failDelete?: () => boolean } = {}) {
    const calls: string[] = [];
    const access: AccessExtension = {
      hasAccess: async (userId) => granted.has(userId),
      messageQuota: 2,
      deniedDetail: "Ask the operator for access.",
      beforeAccountDelete: async (userId) => {
        calls.push(`delete:${userId}`);
        return options.failDelete?.()
          ? { ok: false, error: "hook_failed", status: 502 }
          : { ok: true, result: { hook_ran: true } };
      },
      route: async (_request, url) => (url.pathname === "/api/ext/hook" ? Response.json({ ext: true }) : null),
      dashboardRoute: async (_request, url, user) =>
        url.pathname === "/dashboard/api/ext/state"
          ? Response.json({ user: user.userId, granted: granted.has(user.userId) })
          : null,
    };
    return { access, calls };
  }

  it("gates by the extension, applies its quota, and serves its routes", async () => {
    const granted = new Set<string>();
    const { access } = fakeAccess(granted);
    const ctx = createTestContext(pool, { allowedGithubIds: "1", access });

    expect(await (await call(ctx, "/api/ext/hook", { method: "POST" })).json()).toEqual({ ext: true });

    const cookie = await dashboardCookie(ctx, "999");
    expect((await call(ctx, "/dashboard/api/sessions", { headers: { Cookie: cookie } })).status).toBe(403);
    const overview = (await (await call(ctx, "/dashboard/api/overview", { headers: { Cookie: cookie } })).json()) as Record<string, unknown>;
    expect(overview.access).toBe(false);
    expect(await (await call(ctx, "/dashboard/api/ext/state", { headers: { Cookie: cookie } })).json()).toEqual({
      user: "github:999",
      granted: false,
    });
    expect((await call(ctx, "/dashboard/api/ext/missing", { headers: { Cookie: cookie } })).status).toBe(404);
    expect((await call(ctx, "/dashboard/api/ext/state")).status).toBe(401);

    granted.add("github:999");
    expect((await call(ctx, "/dashboard/api/sessions", { headers: { Cookie: cookie } })).status).toBe(200);

    const mintRes = await call(ctx, "/dashboard/api/tokens", {
      method: "POST",
      headers: { Cookie: cookie, Origin: ctx.publicUrl },
    });
    const minted = (await mintRes.json()) as { token: string; scopes: string[] };
    expect(minted.scopes).toEqual(["read", "sync:write"]);
    expect((await call(ctx, "/api/me", { method: "DELETE", token: minted.token })).status).toBe(403);

    // 1 message fits quota=2; a batch of 2 more (1+2=3 > 2) fails atomically.
    expect((await post(ctx, minted.token, upload([session({ sourceSessionId: "q1" }, [message(0)])]))).status).toBe(200);
    const over = await post(ctx, minted.token, upload([session({ sourceSessionId: "q2" }, [message(0), message(1)])]));
    expect(over.status).toBe(402);
    expect(await over.json()).toMatchObject({ error: "quota_exceeded", quota: 2, current: 1, incoming: 2 });
    expect((await pool.query("SELECT COUNT(*)::int AS n FROM sessions WHERE user_id = 'github:999'")).rows[0].n).toBe(1);

    // An allowlisted account is never capped.
    const own = await mintFixtureToken(ctx, "1");
    const big = upload([session({ sourceSessionId: "a1" }, [message(0), message(1), message(2)])]);
    expect((await post(ctx, own, big)).status).toBe(200);

    granted.delete("github:999");
    expect((await post(ctx, minted.token, upload([session({ sourceSessionId: "q3" }, [message(0)])]))).status).toBe(401);
  });

  it("refuses deletion while the pre-delete hook fails, from both the dashboard and the CLI", async () => {
    let fail = true;
    const { access, calls } = fakeAccess(new Set(["github:999"]), { failDelete: () => fail });
    const ctx = createTestContext(pool, { allowedGithubIds: "1", access });
    const cli = await mintFixtureToken(ctx, "999");
    expect((await post(ctx, cli, upload([session({ sourceSessionId: "x1" }, [message(0)])]))).status).toBe(200);
    const cookie = await dashboardCookie(ctx, "999");
    const dashDelete = () =>
      call(ctx, "/dashboard/api/account", { method: "DELETE", headers: { Cookie: cookie, Origin: ctx.publicUrl } });

    expect((await dashDelete()).status).toBe(502);
    expect((await call(ctx, "/api/me", { method: "DELETE", token: cli })).status).toBe(502);
    expect((await pool.query("SELECT COUNT(*)::int AS n FROM sessions WHERE user_id = 'github:999'")).rows[0].n).toBe(1);

    fail = false;
    const deleted = await dashDelete();
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ hook_ran: true, deleted: true });
    expect((await pool.query("SELECT COUNT(*)::int AS n FROM users WHERE id = 'github:999'")).rows[0].n).toBe(0);
    expect(calls).toEqual(["delete:github:999", "delete:github:999", "delete:github:999"]);
  });
});

it("creates and revokes a no-store scoped dashboard credential without uploading rights", async () => {
  const ctx = createTestContext(pool);
  const c1 = await dashboardCookie(ctx, "1");
  const c2 = await dashboardCookie(ctx, "2");
  const uploader = await mintFixtureToken(ctx, "1");
  const other = await mintFixtureToken(ctx, "2");
  const alpha = { repoUrl: "github.com/user1/alpha", name: "alpha" };
  const beta = { repoUrl: "github.com/user2/beta", name: "beta" };
  expect((await post(ctx, uploader, upload([session({}, [message(0, { content: "orchid" })])], { project: alpha }))).status).toBe(200);
  expect((await post(ctx, other, upload([session({}, [message(0, { content: "telescope" })])], { project: beta }))).status).toBe(200);
  const create = (projects: string[], origin?: string) => call(ctx, "/dashboard/api/credentials", {
    method: "POST",
    headers: { Cookie: c1, ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify({ label: "My reader", projects }),
  });
  expect((await create([alpha.repoUrl])).status).toBe(403);
  expect((await create([], ctx.publicUrl)).status).toBe(400);
  expect(await (await create([beta.repoUrl], ctx.publicUrl)).json()).toEqual({ error: "unknown_project" });
  expect((await create([alpha.repoUrl, alpha.repoUrl], ctx.publicUrl)).status).toBe(400);
  const minted = await create([alpha.repoUrl], ctx.publicUrl);
  expect(minted.status).toBe(201);
  expect(minted.headers.get("Cache-Control")).toContain("no-store");
  const { id, token, projects, endpoint, expires_in } = await minted.json() as { id: string; token: string; projects: string[]; endpoint: string; expires_in: number };
  expect(projects).toEqual([alpha.repoUrl]); expect(endpoint).toBe(ctx.publicUrl + "/mcp"); expect(expires_in).toBe(90 * 86400);
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "xtctx_cloud_recent_sessions", arguments: {} } });
  const result = await call(ctx, "/mcp", { method: "POST", token, body });
  expect(result.status).toBe(200);
  const text = await result.text();
  expect(text).toContain(alpha.repoUrl); expect(text).not.toContain(beta.repoUrl);
  expect((await post(ctx, token, upload([]))).status).toBe(401);
  const p = "/dashboard/api/credentials?id=" + encodeURIComponent(id);
  expect((await call(ctx, p, { method: "DELETE", headers: { Cookie: c2, Origin: ctx.publicUrl } })).status).toBe(404);
  expect((await call(ctx, p, { method: "DELETE", headers: { Cookie: c1, Origin: ctx.publicUrl } })).status).toBe(200);
  expect((await call(ctx, "/mcp", { method: "POST", token, body })).status).toBe(401);
  expect((await call(ctx, "/api/sync-capabilities", { token: uploader })).status).toBe(200);
});
