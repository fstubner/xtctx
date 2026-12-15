import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { runMigrations } from "../../src/db/pool.js";
import { mintToken } from "../../src/auth/jwt.js";
import { handleCloudRequest } from "../../src/handler.js";
import {
  PUBLIC_URL,
  TEST_JWT_SECRET,
  callTool,
  createTestContext,
  requireTestDatabaseUrl,
  toolText,
} from "./pg-fixture.js";

const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url));
const SCHEMA = "xtctx_upgrade_test";

describe("0001 -> 0002 schema upgrade and legacy credential fail-closed behavior", () => {
  let pool: Pool;

  beforeAll(async () => {
    const url = requireTestDatabaseUrl();
    pool = new Pool({
      connectionString: url,
      options: `-c search_path=${SCHEMA},public`,
    });

    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.query(`CREATE SCHEMA ${SCHEMA}`);
    await pool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'xtctx_app') THEN
          CREATE ROLE xtctx_app NOLOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
        END IF;
        EXECUTE format('GRANT xtctx_app TO %I', current_user);
      END
      $$;
    `);
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => undefined);
      await pool.end();
    }
  });

  it("upgrades an existing 0001 database cleanly and fails closed on legacy unscoped credentials", async () => {
    // 1. Apply ONLY 0001_core_schema.sql and record it in schema_migrations.
    const sql0001 = readFileSync(fileURLToPath(new URL("../../migrations/0001_core_schema.sql", import.meta.url)), "utf8");
    await pool.query(`
      CREATE TABLE schema_migrations (
        id TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await pool.query(sql0001);
    await pool.query("INSERT INTO schema_migrations (id) VALUES ('0001_core_schema.sql')");

    // 2. Seed pre-patch user, session, OAuth code, and OAuth refresh token without 0002 columns.
    await pool.query("INSERT INTO users (id, username) VALUES ('github:1', 'alice')");
    await pool.query("INSERT INTO token_epochs (user_id, epoch) VALUES ('github:1', 0)");
    await pool.query(
      "INSERT INTO devices (id, user_id, device_name, last_seen_at, created_at) VALUES ('github:1:d1', 'github:1', 'dev1', now(), now())",
    );
    await pool.query(
      `INSERT INTO sessions (session_ref, user_id, device_id, tool, source_session_id, repo_url, project_root, started_at, last_activity_at, message_count)
       VALUES ('github:1:claude-code:s1', 'github:1', 'github:1:d1', 'claude-code', 's1', 'github.com/alice/repo', 'repo', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 1)`,
    );
    await pool.query(
      `INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, token_endpoint_auth_method)
       VALUES ('client_legacy', NULL, 'Legacy Client', '["http://127.0.0.1:4321/cb"]'::jsonb, 'none')`,
    );

    const legacyCode = "legacy-code-123";
    const legacyRefresh = "legacy-refresh-123";
    const sha = (v: string) => createHash("sha256").update(v).digest("hex");
    await pool.query(
      `INSERT INTO oauth_codes (code_hash, client_id, user_id, username, epoch, redirect_uri, code_challenge, resource, scope, expires_at)
       VALUES ($1, 'client_legacy', 'github:1', 'alice', 0, 'http://127.0.0.1:4321/cb', 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', $2, 'read', now() + interval '5 minutes')`,
      [sha(legacyCode), `${PUBLIC_URL}/mcp`],
    );
    await pool.query(
      `INSERT INTO oauth_refresh_tokens (token_hash, client_id, user_id, username, epoch, resource, scope, expires_at)
       VALUES ($1, 'client_legacy', 'github:1', 'alice', 0, $2, 'read', now() + interval '30 days')`,
      [sha(legacyRefresh), `${PUBLIC_URL}/mcp`],
    );

    // 3. Run migrations to upgrade 0001 -> 0002 with xtctx_app role grants.
    await runMigrations(pool, MIGRATIONS_DIR, "xtctx_app");

    const applied = await pool.query<{ id: string }>("SELECT id FROM schema_migrations ORDER BY id");
    expect(applied.rows.map((r) => r.id)).toEqual(["0001_core_schema.sql", "0002_mcp_credentials.sql"]);

    const ctx = createTestContext(pool);

    // 4. Legacy unscoped MCP JWT (no jti) fails closed with project_scope_required.
    const legacyJwt = await mintToken(
      ctx,
      { userId: "github:1", username: "alice", epoch: 0, scopes: ["read"] },
      3600,
    );
    const mcpRes = await handleCloudRequest(
      new Request(`${PUBLIC_URL}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${legacyJwt}`,
          "Content-Type": "application/json",
          "MCP-Protocol-Version": "2026-07-28",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "xtctx_cloud_status", arguments: {} } }),
      }),
      ctx,
    );
    expect(mcpRes.status).toBe(401);
    expect(await mcpRes.json()).toMatchObject({ error: "project_scope_required" });

    // 5. Legacy oauth_codes and oauth_refresh_tokens fail closed (400 invalid_grant).
    const codeRes = await handleCloudRequest(
      new Request(`${PUBLIC_URL}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: legacyCode,
          redirect_uri: "http://127.0.0.1:4321/cb",
          client_id: "client_legacy",
          code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
          resource: `${PUBLIC_URL}/mcp`,
        }).toString(),
      }),
      ctx,
    );
    expect(codeRes.status).toBe(400);
    expect(((await codeRes.json()) as { error?: string }).error).toBe("invalid_grant");

    const refreshRes = await handleCloudRequest(
      new Request(`${PUBLIC_URL}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: legacyRefresh,
          client_id: "client_legacy",
        }).toString(),
      }),
      ctx,
    );
    expect(refreshRes.status).toBe(400);
    expect(((await refreshRes.json()) as { error?: string }).error).toBe("invalid_grant");

    // 6. Newly issued scoped credential works under RLS in the upgraded schema.
    const cliJwt = await mintToken(
      ctx,
      { userId: "github:1", username: "alice", epoch: 0, scopes: ["read", "sync:write", "account:delete"] },
      3600,
    );
    const mintRes = await handleCloudRequest(
      new Request(`${PUBLIC_URL}/api/tokens`, {
        method: "POST",
        headers: { Authorization: `Bearer ${cliJwt}`, "Content-Type": "application/json" },
        body: JSON.stringify({ projects: ["github.com/alice/repo"], label: "Post-Upgrade" }),
      }),
      ctx,
    );
    expect(mintRes.status).toBe(200);
    const { token: scopedTok } = (await mintRes.json()) as { token: string };
    const scopedMcp = await callTool(ctx, scopedTok, "xtctx_cloud_recent_sessions", {});
    expect(toolText(scopedMcp)).toContain("github.com/alice/repo");
  });
});
