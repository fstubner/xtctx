import { createHash, randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { CloudContext } from "../../src/types.js";
import {
  PUBLIC_URL,
  call,
  callTool,
  createPgTestHarness,
  createTestContext,
  deterministicEmbedder,
  login,
  message,
  post,
  session,
  stubGitHub,
  toolText,
  upload,
} from "./pg-fixture.js";
import { drainEmbeddingQueue } from "../../src/worker-loop.js";

const REDIRECT = "http://127.0.0.1:33418/callback";
const RESOURCE = `${PUBLIC_URL}/mcp`;

class CookieJar {
  private cookies = new Map<string, string>();
  take(res: Response) {
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const eq = pair.indexOf("=");
      this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    return res;
  }
  header() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function registerClient(ctx: CloudContext) {
  const res = await call(ctx, "/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Test Agent",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

async function authorizeFlow(
  ctx: CloudContext,
  clientId: string,
  githubId: number,
  options: {
    challenge?: string;
    method?: string;
    decision?: string;
    projects?: string[];
    customProject?: string;
  } = {},
) {
  const jar = new CookieJar();
  const { challenge } = options.challenge ? { challenge: options.challenge } : pkce();
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: "client-state",
    scope: "read",
    resource: RESOURCE,
    code_challenge: challenge,
    code_challenge_method: options.method ?? "S256",
  });
  const start = jar.take(await call(ctx, `/authorize?${params}`));
  if (start.status !== 302) return { landing: null, page: start };
  const toGithub = new URL(start.headers.get("Location")!);
  if (toGithub.origin !== "https://github.com") return { landing: toGithub.toString(), toGithub };

  stubGitHub(githubId, `user${githubId}`);
  const back = jar.take(
    await call(ctx, `/oauth/github/callback?code=gh-code&state=${toGithub.searchParams.get("state")}`, {
      headers: { Cookie: jar.header() },
    }),
  );
  vi.unstubAllGlobals();
  expect(back.status).toBe(302);
  const nextUrl = new URL(back.headers.get("Location")!);
  if (nextUrl.pathname !== "/authorize") {
    return { landing: nextUrl.toString(), toGithub };
  }

  const consentRes = jar.take(
    await call(ctx, `${nextUrl.pathname}${nextUrl.search}`, { headers: { Cookie: jar.header() } }),
  );
  expect(consentRes.status).toBe(200);
  const html = await consentRes.text();
  const handle = /name="handle" value="([^"]+)"/.exec(html)![1];

  const form = new URLSearchParams({ handle, decision: options.decision ?? "approve" });
  if (options.decision !== "deny") {
    const projects = options.projects ?? ["github.com/a/b"];
    for (const p of projects) form.append("project", p);
    if (options.customProject) form.set("custom_project", options.customProject);
  }

  const approved = jar.take(
    await call(ctx, "/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: jar.header() },
      body: form.toString(),
    }),
  );
  if (approved.status !== 302) {
    return {
      landing: null,
      html,
      status: approved.status,
      csp: approved.headers.get("Content-Security-Policy") ?? "",
      body: await approved.text(),
    };
  }
  return { landing: approved.headers.get("Location")!, html, toGithub };
}

async function exchangeToken(ctx: CloudContext, form: Record<string, string>) {
  const res = await call(ctx, "/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function fullSignIn(ctx: CloudContext, githubId = 1, projects = ["github.com/a/b"]) {
  const clientId = await registerClient(ctx);
  const { verifier, challenge } = pkce();
  const { landing } = await authorizeFlow(ctx, clientId, githubId, { challenge, projects });
  const code = new URL(landing!).searchParams.get("code")!;
  const tokens = await exchangeToken(ctx, {
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT,
    client_id: clientId,
    code_verifier: verifier,
    resource: RESOURCE,
  });
  expect(tokens.status).toBe(200);
  return { clientId, ...(tokens.body as { access_token: string; refresh_token: string; scope: string; expires_in: number }) };
}

const statusRpc = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "xtctx_cloud_status", arguments: {} },
});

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

describe("Postgres-backed MCP OAuth 2.1", () => {
  it("serves OAuth discovery metadata and enforces PKCE S256 + consent escaping", async () => {
    const ctx = createTestContext(pool);

    for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const res = await call(ctx, p);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ resource: RESOURCE, authorization_servers: [PUBLIC_URL], scopes_supported: ["read"] });
    }
    const as = await call(ctx, "/.well-known/oauth-authorization-server");
    expect(await as.json()).toMatchObject({
      issuer: PUBLIC_URL,
      authorization_endpoint: `${PUBLIC_URL}/authorize`,
      token_endpoint: `${PUBLIC_URL}/oauth/token`,
      registration_endpoint: `${PUBLIC_URL}/oauth/register`,
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
    });

    const hostileReg = await call(ctx, "/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "<script>alert(1)</script>", redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_post" }),
    });
    const hostileId = ((await hostileReg.json()) as { client_id: string }).client_id;
    const missingPkce = await call(
      ctx,
      `/authorize?${new URLSearchParams({ response_type: "code", client_id: hostileId, redirect_uri: REDIRECT, state: "s" })}`,
    );
    expect(missingPkce.status).toBe(302);
    expect(new URL(missingPkce.headers.get("Location")!).searchParams.get("error")).toBe("invalid_request");

    const { challenge } = pkce();
    const { html } = await authorizeFlow(ctx, hostileId, 1, { challenge, projects: ["github.com/a/b"] });
    expect(html).not.toContain("<script>");
    expect(html).toContain("&#60;script&#62;");
  });

  it("supports Client ID Metadata Documents and handles Deny / allowlist rejection cleanly", async () => {
    const ctx = createTestContext(pool, { allowedGithubIds: "1" });
    const cimdUrl = "https://client.example/oauth/metadata.json";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        if (String(url) === cimdUrl) {
          return Response.json({ client_id: cimdUrl, client_name: "Example Agent", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" });
        }
        if (String(url).includes("oauth/access_token")) {
          return Response.json({ access_token: "gh-token" });
        }
        if (String(url).includes("api.github.com/user")) {
          return Response.json({ id: 1, login: "user1", name: "user1" });
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );

    const { challenge } = pkce();
    const jar = new CookieJar();
    const start = jar.take(
      await call(
        ctx,
        `/authorize?${new URLSearchParams({ response_type: "code", client_id: cimdUrl, redirect_uri: REDIRECT, state: "s", resource: RESOURCE, code_challenge: challenge, code_challenge_method: "S256" })}`,
      ),
    );
    expect(start.status).toBe(302);
    const ghUrl = new URL(start.headers.get("Location")!);
    const back = jar.take(
      await call(ctx, `/oauth/github/callback?code=gh-code&state=${ghUrl.searchParams.get("state")}`, {
        headers: { Cookie: jar.header() },
      }),
    );
    expect(back.status).toBe(302);
    const consentUrl = new URL(back.headers.get("Location")!);
    const page = await call(ctx, `${consentUrl.pathname}${consentUrl.search}`, { headers: { Cookie: jar.header() } });
    expect(page.status).toBe(200);
    const consentCsp = page.headers.get("Content-Security-Policy") ?? "";
    expect(consentCsp).toContain("form-action 'self' http://127.0.0.1:33418");
    expect(consentCsp).not.toContain("*");
    const pageHtml = await page.text();
    expect(pageHtml).toContain("Published by <strong>client.example</strong>");
    expect(pageHtml).toContain("30 days");
    expect(pageHtml).toContain("xtctx sync revoke");

    // Error pages keep strict form-action 'self' without external origins.
    const errPage = await call(ctx, "/authorize");
    expect(errPage.status).toBe(400);
    expect(errPage.headers.get("Content-Security-Policy")).toContain("form-action 'self';");
    vi.unstubAllGlobals();

    const cid = await registerClient(ctx);
    const denied = await authorizeFlow(ctx, cid, 1, { decision: "deny" });
    expect(new URL(denied.landing!).searchParams.get("error")).toBe("access_denied");
    expect(new URL(denied.landing!).searchParams.get("iss")).toBe(PUBLIC_URL);

    const blocked = await authorizeFlow(ctx, cid, 99);
    expect(new URL(blocked.landing!).searchParams.get("error")).toBe("access_denied");
    expect((await pool.query("SELECT COUNT(*)::int AS n FROM users WHERE id = 'github:99'")).rows[0].n).toBe(0);
  });

  it("issues read-only /mcp tokens, enforces PKCE verifier, rotates refresh tokens, and revokes on logout/delete", async () => {
    const ctx = createTestContext(pool);
    const tokens = await fullSignIn(ctx, 1);
    expect(tokens.scope).toBe("read");
    expect(tokens.expires_in).toBeLessThanOrEqual(3600);

    // Read works on /mcp, write/delete refused on /api/*.
    expect((await call(ctx, "/mcp", { method: "POST", token: tokens.access_token, body: statusRpc })).status).toBe(200);
    expect((await call(ctx, "/api/stream", { method: "POST", token: tokens.access_token, body: "{}" })).status).toBe(401);
    expect((await call(ctx, "/api/me", { method: "DELETE", token: tokens.access_token })).status).toBe(401);

    // Refresh rotates and rejects reuse of consumed refresh token.
    const refreshed = await exchangeToken(ctx, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: tokens.clientId,
    });
    expect(refreshed.status).toBe(200);
    expect(
      (
        await exchangeToken(ctx, {
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
          client_id: tokens.clientId,
        })
      ).status,
    ).toBe(400);

    // Logout revokes tokens and marks mcp_credentials revoked immediately.
    const cli = await login(ctx, 1);
    expect((await call(ctx, "/auth/logout", { method: "POST", token: cli })).status).toBe(200);
    const revokedMcpRes = await call(ctx, "/mcp", { method: "POST", token: String(refreshed.body.access_token), body: statusRpc });
    expect(revokedMcpRes.status).toBe(401);
    expect(
      (await pool.query("SELECT COUNT(*)::int AS n FROM mcp_credentials WHERE user_id = 'github:1' AND revoked_at IS NULL")).rows[0].n,
    ).toBe(0);
    expect(
      (
        await exchangeToken(ctx, {
          grant_type: "refresh_token",
          refresh_token: String(refreshed.body.refresh_token),
          client_id: tokens.clientId,
        })
      ).status,
    ).toBe(400);

    // Re-check PKCE failure + cross-tenant MCP isolation.
    const cid = await registerClient(ctx);
    const { challenge } = pkce();
    const { landing } = await authorizeFlow(ctx, cid, 1, { challenge });
    const badPkce = await exchangeToken(ctx, {
      grant_type: "authorization_code",
      code: new URL(landing!).searchParams.get("code")!,
      redirect_uri: REDIRECT,
      client_id: cid,
      code_verifier: "wrong".repeat(10),
      resource: RESOURCE,
    });
    expect(badPkce.status).toBe(400);

    const alice = await login(ctx, 1);
    const bob = await login(ctx, 2);
    await post(ctx, alice, upload([session({}, [message(0, { content: "alice confidential" })])]));
    const bobMcp = await fullSignIn(ctx, 2, ["github.com/a/b"]);
    const bobRead = await call(ctx, "/mcp", {
      method: "POST",
      token: bobMcp.access_token,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "xtctx_cloud_session_detail", arguments: { session_ref: "github:1:claude-code:s1" } } }),
    });
    expect(await bobRead.text()).not.toContain("alice confidential");
    // Unscoped CLI token (valid JWT without jti) is refused on /mcp with clear reconnect guidance.
    const unscopedRes = await call(ctx, "/mcp", {
      method: "POST",
      token: bob,
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
    });
    expect(unscopedRes.status).toBe(401);
    expect(await unscopedRes.json()).toMatchObject({ error: "project_scope_required" });
    expect(unscopedRes.headers.get("WWW-Authenticate")).toContain("error_description=");

    // Confidential OAuth client must authenticate on refresh_token even if client_id is omitted.
    const confReg = await call(ctx, "/oauth/register", {
      method: "POST",
      body: JSON.stringify({ client_name: "Conf Client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_post" }),
    });
    const conf = (await confReg.json()) as { client_id: string; client_secret: string };
    const { verifier: confVerifier, challenge: confChallenge } = pkce();
    const confAuth = await authorizeFlow(ctx, conf.client_id, 2, { challenge: confChallenge, projects: ["github.com/a/b"] });
    const confTok = await exchangeToken(ctx, {
      grant_type: "authorization_code",
      code: new URL(confAuth.landing!).searchParams.get("code")!,
      redirect_uri: REDIRECT,
      client_id: conf.client_id,
      client_secret: conf.client_secret,
      code_verifier: confVerifier,
      resource: RESOURCE,
    });
    expect(confTok.status).toBe(200);
    const missingClientRefresh = await exchangeToken(ctx, {
      grant_type: "refresh_token",
      refresh_token: String(confTok.body.refresh_token),
    });
    expect(missingClientRefresh.status).toBe(401);
    expect(missingClientRefresh.body.error).toBe("invalid_client");
  });

  it("enforces per-project MCP permissions for both token and OAuth credentials and supports individual revocation", async () => {
    const embedder = deterministicEmbedder();
    const ctx = createTestContext(pool, { embedder });
    const aliceCli = await login(ctx, 1);
    const bobCli = await login(ctx, 2);

    // Upload 2 projects for Alice and 1 project for Bob.
    expect(
      (await post(ctx, aliceCli, upload([session({ sourceSessionId: "s-alpha" }, [message(0, { content: "orchid alpha secret decision" })])], {
        project: { repoUrl: "github.com/alice/alpha", name: "alpha" },
      }))).status,
    ).toBe(200);
    expect(
      (await post(ctx, aliceCli, upload([session({ sourceSessionId: "s-beta" }, [message(0, { content: "telescope beta secret decision" })])], {
        project: { repoUrl: "github.com/alice/beta", name: "beta" },
      }))).status,
    ).toBe(200);
    expect(
      (await post(ctx, bobCli, upload([session({ sourceSessionId: "s-bob" }, [message(0, { content: "orchid bob private decision" })])], {
        project: { repoUrl: "github.com/bob/gamma", name: "gamma" },
      }))).status,
    ).toBe(200);

    await drainEmbeddingQueue({ pool, embedder, maxJobs: 10 });

    // POST /api/tokens rejects missing/empty projects.
    expect((await call(ctx, "/api/tokens", { method: "POST", token: aliceCli, body: "{}" })).status).toBe(400);
    expect((await call(ctx, "/api/tokens", { method: "POST", token: aliceCli, body: JSON.stringify({ projects: [] }) })).status).toBe(400);

    // Token credential A granted ONLY github.com/alice/alpha.
    const tokARes = await call(ctx, "/api/tokens", {
      method: "POST",
      token: aliceCli,
      body: JSON.stringify({ projects: ["github.com/alice/alpha"], label: "Alpha Reader" }),
    });
    expect(tokARes.status).toBe(200);
    const tokA = (await tokARes.json()) as { id: string; token: string; projects: string[] };
    expect(tokA.projects).toEqual(["github.com/alice/alpha"]);

    // OAuth credential B granted ONLY github.com/alice/beta (consent requires >= 1 project).
    const cidB = await registerClient(ctx);
    const emptyConsent = await authorizeFlow(ctx, cidB, 1, { projects: [] });
    expect(emptyConsent.status).toBe(400);
    expect(emptyConsent.csp).toContain("form-action 'self' http://127.0.0.1:33418");
    const oauthB = await fullSignIn(ctx, 1, ["github.com/alice/beta"]);

    // Omitting repo_url MUST NOT broaden access for either credential.
    const aRecent = toolText(await callTool(ctx, tokA.token, "xtctx_cloud_recent_sessions", { limit: 10 }));
    expect(aRecent).toContain("github.com/alice/alpha");
    expect(aRecent).not.toContain("github.com/alice/beta");
    expect(aRecent).not.toContain("github.com/bob/gamma");

    const aStatus = toolText(await callTool(ctx, tokA.token, "xtctx_cloud_status", {}));
    expect(aStatus).toContain("github.com/alice/alpha");
    expect(aStatus).not.toContain("github.com/alice/beta");

    for (const mode of ["keyword", "semantic", "hybrid"] as const) {
      const aSearchBeta = toolText(await callTool(ctx, tokA.token, "xtctx_cloud_search_sessions", { query: "telescope", mode }));
      expect(aSearchBeta).not.toContain("beta secret");
      expect(aSearchBeta).not.toContain("s-beta");
      const aSearchAlpha = toolText(await callTool(ctx, tokA.token, "xtctx_cloud_search_sessions", { query: "orchid", mode }));
      expect(aSearchAlpha).toContain("alpha secret");
      expect(aSearchAlpha).not.toContain("bob private");
      if (mode !== "keyword") {
        // Semantic coverage count must only reflect granted project (1/1, not 2/2).
        expect(aSearchAlpha).toContain("1/1 messages vectorized");
      }
    }

    // Requesting ungranted or empty repo_url or ungranted session_ref returns empty/not-found.
    expect(toolText(await callTool(ctx, tokA.token, "xtctx_cloud_recent_sessions", { repo_url: "github.com/alice/beta" }))).toContain("No uploaded sessions match");
    expect(toolText(await callTool(ctx, tokA.token, "xtctx_cloud_recent_sessions", { repo_url: "" }))).toContain("No uploaded sessions match");
    expect(toolText(await callTool(ctx, tokA.token, "xtctx_cloud_search_sessions", { query: "orchid", mode: "keyword", repo_url: "" }))).toContain("No matches");
    expect(toolText(await callTool(ctx, tokA.token, "xtctx_cloud_status", { repo_url: "" }))).toContain("No uploads are visible to this credential");
    expect(toolText(await callTool(ctx, tokA.token, "xtctx_cloud_session_detail", { session_ref: "github:1:claude-code:s-beta" }))).toContain("not found");
    expect(toolText(await callTool(ctx, tokA.token, "xtctx_cloud_session_detail", { session_ref: "github:2:claude-code:s-bob" }))).toContain("not found");

    // OAuth credential B sees ONLY beta, never alpha.
    const bRecent = toolText(await callTool(ctx, oauthB.access_token, "xtctx_cloud_recent_sessions", { limit: 10 }));
    expect(bRecent).toContain("github.com/alice/beta");
    expect(bRecent).not.toContain("github.com/alice/alpha");
    expect(toolText(await callTool(ctx, oauthB.access_token, "xtctx_cloud_session_detail", { session_ref: "github:1:claude-code:s-alpha" }))).toContain("not found");

    // List credentials and revoke token credential A individually: OAuth B and CLI stay alive!
    const credsRes = await call(ctx, "/api/credentials", { method: "GET", token: aliceCli });
    expect(credsRes.status).toBe(200);
    const credsBody = (await credsRes.json()) as { credentials: Array<{ id: string; kind: string; projects: string[] }> };
    expect(credsBody.credentials).toHaveLength(2);

    const revA = await call(ctx, `/api/credentials/${encodeURIComponent(tokA.id)}`, { method: "DELETE", token: aliceCli });
    expect(revA.status).toBe(200);
    expect((await call(ctx, "/mcp", { method: "POST", token: tokA.token, body: statusRpc })).status).toBe(401);
    expect((await call(ctx, "/mcp", { method: "POST", token: oauthB.access_token, body: statusRpc })).status).toBe(200);
    expect((await call(ctx, "/api/sync-capabilities", { method: "GET", token: aliceCli })).status).toBe(200);

    // Revoke OAuth credential B individually: both its access token and refresh token fail, CLI stays alive.
    const oauthCred = credsBody.credentials.find((c) => c.kind === "oauth")!;
    expect((await call(ctx, `/api/credentials/${encodeURIComponent(oauthCred.id)}`, { method: "DELETE", token: aliceCli })).status).toBe(200);
    expect((await call(ctx, "/mcp", { method: "POST", token: oauthB.access_token, body: statusRpc })).status).toBe(401);
    expect(
      (await exchangeToken(ctx, { grant_type: "refresh_token", refresh_token: oauthB.refresh_token, client_id: oauthB.clientId })).status,
    ).toBe(400);
    expect((await call(ctx, "/api/sync-capabilities", { method: "GET", token: aliceCli })).status).toBe(200);

    // Account deletion removes all mcp_credentials for Alice while preserving Bob.
    expect((await call(ctx, "/api/me", { method: "DELETE", token: aliceCli })).status).toBe(200);
    expect((await pool.query("SELECT COUNT(*)::int AS n FROM mcp_credentials WHERE user_id = 'github:1'")).rows[0].n).toBe(0);
    expect((await pool.query("SELECT COUNT(*)::int AS n FROM sessions WHERE user_id = 'github:2'")).rows[0].n).toBe(1);
  });
});
