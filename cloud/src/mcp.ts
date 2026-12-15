import type { AuthUser, CloudContext, MessageRecord, SessionRecord } from "./types.js";
import { getRecentSessions, getSessionMessages, getUploadStatus } from "./db/queries.js";
import { searchMessages } from "./db/search.js";
import { SERVER_NAME, SERVER_VERSION } from "./version.js";

export const MODERN_VERSIONS = ["2026-07-28"];
export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2024-11-05"];

const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

export const ERR = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  headerMismatch: -32020,
  unsupportedVersion: -32022,
} as const;

const SERVER_INFO = { name: SERVER_NAME, version: SERVER_VERSION };
const CACHE_PUBLIC = { ttlMs: 60 * 60 * 1000, cacheScope: "public" } as const;

const INSTRUCTIONS =
  "Transcripts you uploaded to xtctx cloud from your other machines, scoped to the projects granted to this credential. " +
  "Call xtctx_cloud_status first to see which granted projects and devices have uploaded and when; " +
  "then xtctx_cloud_recent_sessions, xtctx_cloud_session_detail, and xtctx_cloud_search_sessions. " +
  "For this machine's own sessions use the local xtctx tools.";

export const MCP_TOOLS = [
  {
    name: "xtctx_cloud_recent_sessions",
    description:
      "List sessions uploaded to your xtctx cloud account within the projects granted to this credential, newest first. " +
      "Optionally pass repo_url to narrow within the granted projects. " +
      "Use it to pick up work done on another machine; this machine's sessions are in the local xtctx tools.",
    inputSchema: {
      type: "object",
      properties: {
        repo_url: {
          type: "string",
          description: "Only sessions from this repository, as xtctx names it (e.g. github.com/user/repo).",
        },
        limit: { type: "integer", minimum: 1, maximum: 25, description: "Max sessions to return, 1-25. Default 5." },
        tool_filter: {
          type: "array",
          items: { type: "string" },
          description: "Only these tools: claude-code, antigravity, cursor, copilot, codex, opencode.",
        },
        branch_filter: { type: "array", items: { type: "string" }, description: "Only these git branches." },
        format: { type: "string", enum: ["markdown", "json"], description: "Default markdown." },
      },
    },
  },
  {
    name: "xtctx_cloud_session_detail",
    description:
      "Return the messages of one uploaded session, in conversation order, by the session_ref that xtctx_cloud_recent_sessions gave.",
    inputSchema: {
      type: "object",
      required: ["session_ref"],
      properties: {
        session_ref: { type: "string", description: "A session_ref from xtctx_cloud_recent_sessions." },
        offset: { type: "integer", minimum: 0, description: "Messages to skip, for paging. Default 0." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max messages to return, 1-100. Default 50." },
        format: { type: "string", enum: ["markdown", "json"], description: "Default markdown." },
      },
    },
  },
  {
    name: "xtctx_cloud_status",
    description:
      "When each of your devices last uploaded each granted project to xtctx cloud, and how many sessions it holds. " +
      "Scoped to the projects granted to this credential.",
    inputSchema: {
      type: "object",
      properties: {
        repo_url: { type: "string", description: "Only this repository (within your granted projects)." },
        format: { type: "string", enum: ["markdown", "json"], description: "Default markdown." },
      },
    },
  },
  {
    name: "xtctx_cloud_search_sessions",
    description:
      "Search uploaded transcript messages within the projects granted to this credential. Supports keyword, semantic, and hybrid when indexed. " +
      "Reports any fallback and partial coverage explicitly. Results retain session references and message positions.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", minLength: 1, maxLength: 1000 },
        mode: { type: "string", enum: ["keyword", "semantic", "hybrid"], default: "hybrid" },
        repo_url: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 25 },
        format: { type: "string", enum: ["json", "markdown"] },
      },
    },
  },
];

class ArgumentError extends Error {}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new ArgumentError(`${key} must be a string`);
  return v;
}

function optionalStrings(args: Record<string, unknown>, key: string): string[] | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string") || v.length > 20) {
    throw new ArgumentError(`${key} must be a list of at most 20 strings`);
  }
  return v as string[];
}

function clampInt(args: Record<string, unknown>, key: string, min: number, max: number, fallback: number): number {
  const v = args[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new ArgumentError(`${key} must be a number`);
  return Math.min(max, Math.max(min, Math.trunc(v)));
}

function format(args: Record<string, unknown>): "markdown" | "json" {
  const v = optionalString(args, "format") ?? "markdown";
  if (v !== "markdown" && v !== "json") throw new ArgumentError(`format must be "markdown" or "json"`);
  return v;
}

const text = (body: string) => ({ content: [{ type: "text", text: body }] });
const oneLine = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
const deviceLabel = (s: { device_name?: string | null; device_id: string }) => s.device_name || s.device_id;

function publicSession(s: SessionRecord) {
  return {
    session_ref: s.session_ref,
    tool: s.tool,
    repo_url: s.repo_url,
    project: s.project_root,
    device: deviceLabel(s),
    git_branch: s.git_branch,
    git_commit: s.git_commit,
    started_at: s.started_at,
    last_activity_at: s.last_activity_at,
    message_count: s.message_count,
    preview: s.preview,
  };
}

function publicMessage(m: MessageRecord) {
  let metadata: unknown = {};
  try {
    metadata = JSON.parse(m.metadata_json);
  } catch {
    // preserve readable response even if metadata was stored malformed
  }
  return { message_index: m.message_index, timestamp: m.timestamp, role: m.role, content: m.content, metadata };
}

export async function handleToolCall(
  ctx: CloudContext,
  user: AuthUser,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  // Fail closed: MCP calls require an explicit non-empty project grant on the credential.
  if (!user.allowedRepos || user.allowedRepos.length === 0) {
    return { isError: true, ...text("Credential has no granted projects.") };
  }
  const allowedRepos = user.allowedRepos;

  try {
    if (name === "xtctx_cloud_search_sessions") {
      const query = optionalString(args, "query")?.trim();
      if (!query || query.length > 1000) throw new ArgumentError("query must contain 1 to 1000 characters");
      const mode = optionalString(args, "mode") ?? "hybrid";
      if (!["keyword", "semantic", "hybrid"].includes(mode)) throw new ArgumentError("Unsupported search mode");
      const fmt = format(args);
      try {
        const result = await searchMessages(ctx, user.userId, {
          query,
          mode,
          repoUrl: optionalString(args, "repo_url"),
          allowedRepos,
          limit: clampInt(args, "limit", 1, 25, 10),
        });
        if (fmt === "json") return text(JSON.stringify(result, null, 2));
        if (result.matches.length === 0) {
          return text(
            `No matches (${result.effective_mode}${result.fallback ? `; ${result.fallback}` : ""}).`,
          );
        }
        const lines = [
          `## Search results (${result.effective_mode})`,
          result.fallback ? `Note: ${result.fallback}` : "",
          result.coverage
            ? `Coverage: ${result.coverage.indexed_messages}/${result.coverage.total_messages} messages vectorized.`
            : "",
          "",
        ].filter(Boolean);
        for (const m of result.matches) {
          lines.push(
            `- **${m.tool}** in ${m.repo_url} · \`${m.session_ref}\` (#${m.message_index}, ${m.timestamp})`,
            `  > ${oneLine(m.excerpt).slice(0, 240)}`,
          );
        }
        return text(lines.join("\n"));
      } catch (error) {
        return { isError: true, ...text(error instanceof Error ? error.message : "Search unavailable") };
      }
    }

    if (name === "xtctx_cloud_recent_sessions") {
      const fmt = format(args);
      const sessions = await getRecentSessions(ctx, user.userId, {
        repoUrl: optionalString(args, "repo_url"),
        allowedRepos,
        limit: clampInt(args, "limit", 1, 25, 5),
        toolFilter: optionalStrings(args, "tool_filter"),
        branchFilter: optionalStrings(args, "branch_filter"),
      });
      if (fmt === "json") return text(JSON.stringify(sessions.map(publicSession), null, 2));
      if (sessions.length === 0) {
        return text(
          "No uploaded sessions match. Call xtctx_cloud_status to see whether this project has uploaded at all.",
        );
      }
      const lines = ["## Sessions in xtctx cloud", ""];
      for (const s of sessions) {
        const branch = s.git_branch ? ` on branch \`${s.git_branch}\`` : "";
        lines.push(
          `- **${s.tool}** from **${deviceLabel(s)}** in ${s.repo_url}${branch}`,
          `  - Last active ${s.last_activity_at} (${s.message_count} messages)`,
          `  - Preview: ${oneLine(s.preview) || "none"}`,
          `  - session_ref: \`${s.session_ref}\``,
        );
      }
      return text(lines.join("\n"));
    }

    if (name === "xtctx_cloud_session_detail") {
      const sessionRef = optionalString(args, "session_ref");
      if (!sessionRef) throw new ArgumentError("session_ref is required");
      const fmt = format(args);
      const offset = clampInt(args, "offset", 0, Number.MAX_SAFE_INTEGER, 0);
      const limit = clampInt(args, "limit", 1, 100, 50);
      const { session, messages } = await getSessionMessages(ctx, user.userId, sessionRef, {
        offset,
        limit,
        allowedRepos,
      });
      if (!session) {
        return {
          isError: true,
          ...text(`Session '${sessionRef}' not found. Use a session_ref from xtctx_cloud_recent_sessions.`),
        };
      }
      const page = { offset, returned: messages.length, total: session.message_count };
      if (fmt === "json") {
        return text(JSON.stringify({ session: publicSession(session), page, messages: messages.map(publicMessage) }, null, 2));
      }
      const lines = [
        `## ${session.tool} session from ${deviceLabel(session)}`,
        `${session.repo_url}${session.git_branch ? ` on \`${session.git_branch}\`` : ""}, ${session.started_at} to ${session.last_activity_at}`,
        `Messages ${offset + 1}-${offset + messages.length} of ${session.message_count}.`,
        "",
      ];
      for (const m of messages) {
        lines.push(`### ${m.role} (#${m.message_index}, ${m.timestamp})`, "", m.content, "");
      }
      if (offset + messages.length < session.message_count) {
        lines.push(`More: call again with offset ${offset + messages.length}.`);
      }
      return text(lines.join("\n"));
    }

    if (name === "xtctx_cloud_status") {
      const fmt = format(args);
      const rows = await getUploadStatus(ctx, user.userId, optionalString(args, "repo_url"), allowedRepos);
      if (fmt === "json") return text(JSON.stringify(rows, null, 2));
      if (rows.length === 0) {
        return text(
          "No uploads are visible to this credential" +
            (args.repo_url ? " for that repository" : "") +
            ". Ensure the project is granted to this credential and run `xtctx sync enable` then `xtctx sync` on the machine that has the sessions.",
        );
      }
      const lines = ["## xtctx cloud uploads", "", "| Project | Device | Last upload | Sessions |", "|---|---|---|---|"];
      for (const r of rows) {
        lines.push(`| ${r.project_name} (${r.repo_url}) | ${r.device_name ?? r.device_id} | ${r.last_upload_at} | ${r.sessions} |`);
      }
      return text(lines.join("\n"));
    }
  } catch (err) {
    if (err instanceof ArgumentError) return { isError: true, ...text(`Invalid arguments: ${err.message}`) };
    throw err;
  }
  return null;
}

export interface RpcOutcome {
  status: number;
  body: Record<string, unknown> | null;
}

const rpcError = (status: number, id: unknown, code: number, message: string, data?: unknown): RpcOutcome => ({
  status,
  body: { jsonrpc: "2.0", id: id ?? null, error: data === undefined ? { code, message } : { code, message, data } },
});

function decodeHeaderValue(value: string): string {
  const m = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(value);
  if (!m) return value;
  try {
    return Buffer.from(m[1], "base64").toString("utf8");
  } catch {
    return "\u0000invalid";
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export async function processMessage(
  ctx: CloudContext,
  user: AuthUser,
  message: unknown,
  headers?: Headers,
): Promise<RpcOutcome> {
  if (!isObject(message) || message.jsonrpc !== "2.0") {
    return rpcError(400, null, ERR.invalidRequest, "Invalid Request: expected a single JSON-RPC 2.0 object");
  }
  const { id, method } = message;

  if (typeof method !== "string") {
    if ("result" in message || "error" in message) return { status: 202, body: null };
    return rpcError(400, id, ERR.invalidRequest, "Invalid Request: missing method");
  }
  if (!("id" in message)) return { status: 202, body: null };
  if (!(typeof id === "string" || (typeof id === "number" && Number.isInteger(id)))) {
    return rpcError(400, null, ERR.invalidRequest, "Invalid Request: id must be a string or an integer");
  }
  if (message.params !== undefined && !isObject(message.params)) {
    return rpcError(400, id, ERR.invalidRequest, "Invalid Request: params must be an object");
  }

  const params = (message.params ?? {}) as Record<string, unknown>;
  const meta = isObject(params._meta) ? params._meta : {};
  const metaVersion = meta[META_VERSION];
  const headerVersion = headers?.get("MCP-Protocol-Version") ?? null;

  const modern =
    method !== "initialize" &&
    (metaVersion !== undefined || (headerVersion !== null && !LEGACY_VERSIONS.includes(headerVersion)));

  if (modern) {
    if (typeof metaVersion !== "string") {
      return rpcError(400, id, ERR.invalidParams, `Missing _meta["${META_VERSION}"]`);
    }
    if (headers && headerVersion === null) {
      return rpcError(400, id, ERR.headerMismatch, "Header mismatch: MCP-Protocol-Version header is required");
    }
    if (headers && headerVersion !== metaVersion) {
      return rpcError(
        400,
        id,
        ERR.headerMismatch,
        `Header mismatch: MCP-Protocol-Version '${headerVersion}' does not match body '${metaVersion}'`,
      );
    }
    if (!MODERN_VERSIONS.includes(metaVersion)) {
      return rpcError(400, id, ERR.unsupportedVersion, "Unsupported protocol version", {
        supported: [...MODERN_VERSIONS, ...LEGACY_VERSIONS],
        requested: metaVersion,
      });
    }
    if (!isObject(meta[META_CAPABILITIES])) {
      return rpcError(400, id, ERR.invalidParams, `Missing _meta["${META_CAPABILITIES}"]`);
    }
    if (headers) {
      const headerMethod = headers.get("Mcp-Method");
      if (headerMethod !== method) {
        return rpcError(
          400,
          id,
          ERR.headerMismatch,
          `Header mismatch: Mcp-Method '${headerMethod ?? ""}' does not match body '${method}'`,
        );
      }
      if (method === "tools/call") {
        const headerName = headers.get("Mcp-Name");
        if (headerName === null || decodeHeaderValue(headerName) !== params.name) {
          return rpcError(400, id, ERR.headerMismatch, "Header mismatch: Mcp-Name does not match params.name");
        }
      }
    }
  } else if (headerVersion !== null && !LEGACY_VERSIONS.includes(headerVersion)) {
    return rpcError(400, id, ERR.invalidRequest, `Unsupported MCP-Protocol-Version '${headerVersion}'`);
  }

  const reply = (result: Record<string, unknown>): RpcOutcome => ({
    status: 200,
    body: {
      jsonrpc: "2.0",
      id,
      result: modern ? { resultType: "complete", ...result, _meta: { [META_SERVER_INFO]: SERVER_INFO } } : result,
    },
  });

  switch (method) {
    case "initialize": {
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      return reply({
        protocolVersion: LEGACY_VERSIONS.includes(requested) ? requested : LEGACY_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case "server/discover":
      return reply({
        supportedVersions: MODERN_VERSIONS,
        capabilities: { tools: {} },
        instructions: INSTRUCTIONS,
        ...CACHE_PUBLIC,
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply(modern ? { tools: MCP_TOOLS, ...CACHE_PUBLIC } : { tools: MCP_TOOLS });
    case "tools/call": {
      const name = params.name;
      if (typeof name !== "string") return rpcError(modern ? 400 : 200, id, ERR.invalidParams, "params.name is required");
      if (params.arguments !== undefined && !isObject(params.arguments)) {
        return rpcError(modern ? 400 : 200, id, ERR.invalidParams, "params.arguments must be an object");
      }
      try {
        const result = await handleToolCall(ctx, user, name, (params.arguments ?? {}) as Record<string, unknown>);
        if (!result) return rpcError(modern ? 400 : 200, id, ERR.invalidParams, `Unknown tool: ${name}`);
        return reply(result);
      } catch (err) {
        console.error(
          JSON.stringify({
            event: "tool_call_failed",
            tool: name,
            userId: user.userId,
            errorType: err instanceof Error ? err.name : "Error",
          }),
        );
        return rpcError(500, id, ERR.internal, "Internal error");
      }
    }
    default:
      return rpcError(modern && headers ? 404 : 200, id, ERR.methodNotFound, `Method not found: ${method}`);
  }
}

export async function handleMcpPost(ctx: CloudContext, user: AuthUser, request: Request, bodyText: string): Promise<Response> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: ERR.parse, message: "Parse error" } }, { status: 400 });
  }
  if (Array.isArray(parsed)) {
    return Response.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: ERR.invalidRequest, message: "Invalid Request: JSON-RPC batches are not supported" },
      },
      { status: 400 },
    );
  }
  const outcome = await processMessage(ctx, user, parsed, request.headers);
  if (!outcome.body) return new Response(null, { status: 202 });
  return Response.json(outcome.body, { status: outcome.status });
}
