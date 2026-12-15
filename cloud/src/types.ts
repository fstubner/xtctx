import type { Pool } from "pg";

export interface Embedder {
  readonly provider: string;
  readonly model: string;
  readonly dimensions: number;
  embed(texts: string[]): Promise<number[][]>;
}

export interface UploadLimits {
  maxBodyBytes: number;
  maxMessageBytes: number;
  maxMetadataBytes: number;
  maxSessionsPerRequest: number;
  maxMessagesPerRequest: number;
}

export interface DashboardAssets {
  html: string;
  css: string;
  js: string;
}

export interface CloudContext {
  pool: Pool;
  appRole?: string;
  embedder: Embedder | null;
  embedOnUpload?: boolean;
  embedOnUploadMaxJobs?: number;
  embedOnUploadBudgetMs?: number;
  publicUrl: string;
  jwtSecret?: string;
  githubClientId: string;
  githubClientSecret?: string;
  allowedGithubIds?: string;
  allowedOrigins?: string;
  /**
   * Admits accounts beyond `allowedGithubIds`. Unset in this server: only
   * allowlisted accounts can sign in, sync, search or use MCP.
   */
  access?: AccessExtension;
  uploadLimits: UploadLimits;
  dashboardAssets?: DashboardAssets;
}

export type AccountDeleteCheck =
  | { ok: true; result?: Record<string, unknown> }
  | { ok: false; error: string; status: number };

/**
 * Hooks a deployment that composes this server with its own code can supply,
 * through `runCli({ access })`, to admit GitHub accounts that are not on
 * ALLOWED_GITHUB_IDS. `hasAccess` is never asked about an allowlisted account.
 */
export interface AccessExtension {
  /** Whether a signed-in, non-allowlisted account may sync, search and use MCP. */
  hasAccess(userId: string): Promise<boolean>;
  /** Most messages a non-allowlisted account may hold. Unset means no cap. */
  messageQuota?: number;
  /** Returned as `detail` to a CLI login refused for lack of access. */
  deniedDetail?: string;
  /**
   * Runs before any account's data is deleted. A failure refuses the deletion;
   * `result` is merged into the dashboard's response.
   */
  beforeAccountDelete?(userId: string): Promise<AccountDeleteCheck>;
  /**
   * Requests outside the server's own routes, checked before anything else and
   * without authentication. Return null to fall through.
   */
  route?(request: Request, url: URL): Promise<Response | null>;
  /**
   * `/dashboard/api/*` requests the dashboard does not handle itself, from a
   * signed-in account whether or not it has access. Return null for 404.
   */
  dashboardRoute?(request: Request, url: URL, user: AuthUser): Promise<Response | null>;
  /** Appended to the dashboard's own stylesheet and script. */
  dashboardAssets?: { css?: string; js?: string };
}

export interface AuthUser {
  userId: string;
  username: string;
  deviceId?: string;
  credentialId?: string;
  allowedRepos?: readonly string[];
}

/** The MCP tools. */
export const SCOPE_READ = "read";
/** POST /api/stream, POST /api/coverage, POST /api/tokens. */
export const SCOPE_SYNC_WRITE = "sync:write";
/** DELETE /api/me. Only the CLI's own login carries it. */
export const SCOPE_ACCOUNT_DELETE = "account:delete";

export interface SessionRecord {
  session_ref: string;
  user_id: string;
  device_id: string;
  device_name?: string | null;
  tool: string;
  source_session_id: string;
  repo_url: string;
  project_root: string;
  git_branch: string | null;
  git_commit: string | null;
  started_at: string;
  last_activity_at: string;
  message_count: number;
  preview: string | null;
  updated_at: string;
}

export interface MessageRecord {
  id: string;
  session_ref: string;
  tool: string;
  source_session_id: string;
  timestamp: string;
  role: string;
  content: string;
  message_index: number;
  content_hash: string;
  metadata_json: string;
  indexed_at: string;
}
