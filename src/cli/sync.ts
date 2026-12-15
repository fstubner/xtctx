import { resolve } from "node:path";
import { callCloud, loadSavedCredentials, saveCredentials } from "../sync/client.js";
import { setOptedIn } from "../sync/consent.js";
import { previewDiffSync, runDiffSync, type DiffSyncResult, type SyncPreviewResult } from "../sync/diff-sync.js";
import { getCanonicalRepoId } from "../sync/normalizer.js";
import { describeCloudSync } from "../sync/report.js";

const WATCH_INTERVAL_MS = 10_000;

function describe(result: DiffSyncResult): string {
  if (result.busy) return "Another xtctx process is uploading this project right now; it will pick up these changes.";
  const lines = [result.syncedCount === 0 ? "Cloud sync is up to date." : `Sent ${result.syncedCount} message(s) from ${result.sessionCount} session(s) to xtctx cloud.`];
  if (result.redactedCount > 0) {
    lines.push(`Redacted ${result.redactedCount} secret/PII match(es) before upload (local index unchanged).`);
  }
  for (const s of result.skipped) lines.push(`Skipped message ${s.messageId} in ${s.sessionRef}: ${s.reason}.`);
  return lines.join("\n");
}

/**
 * Upload this project's changes once, or with --watch keep doing it in the
 * foreground until interrupted. Same upload as the MCP server's own.
 *
 * Exits non-zero when the upload failed (once: that run; --watch: the last
 * run before Ctrl+C). The outcome is also recorded for `xtctx sync status`.
 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatRuleSummary(counts: Record<string, number>): string {
  const entries = Object.entries(counts).filter(([, n]) => n > 0);
  if (entries.length === 0) return "none";
  return entries.map(([rule, n]) => `${rule}=${n}`).join(", ");
}

export function formatSyncPreview(preview: SyncPreviewResult): string {
  const lines = [
    `Sync dry-run preview (no upload, no state change):`,
    `  Project:  ${preview.projectName} (${preview.repoUrl})`,
    `  Opt-in:   ${preview.optedIn ? "ON" : "OFF (would NOT upload without `xtctx sync enable`)"}`,
    `  Account:  ${preview.loggedIn ? `logged in (${preview.syncOrigin ?? "configured"})` : "not logged in (showing initial upload scope)"}`,
    ...(preview.accountWarning ? [`  Warning:  ${preview.accountWarning}`] : []),
    `  PII mode: ${preview.piiRedactionEnabled ? "ON (emails/phones/SSNs/cards redacted)" : "OFF (secrets only; set sync.redactPii: true in .xtctx/config.yaml to also redact PII)"}`,
  ];

  if (!preview.indexPresent) {
    lines.push("", "No local index (.xtctx/state/xtctx.db) exists yet in this project (0 sessions pending).");
  } else if (preview.sessions.length === 0) {
    lines.push("", "0 pending sessions (up to date with current sync checkpoint).");
  } else {
    lines.push(
      "",
      `Pending upload: ${preview.totals.sessionCount} session(s), ${preview.totals.messageCount} message(s), ~${formatBytes(preview.totals.estimatedBytes)}, ${preview.totals.totalRedacted} redaction match(es) (${formatRuleSummary(preview.totals.redactionCounts)}).`,
    );
    for (const s of preview.sessions) {
      const branch = s.gitBranch ? ` [${s.gitBranch}]` : "";
      lines.push(
        `  - ${s.tool} ${s.sourceSessionId}${branch}: ${s.messageCount} msg(s), ~${formatBytes(s.estimatedBytes)}, redactions: ${formatRuleSummary(s.redactionCounts)}`,
      );
    }
  }

  lines.push("", "Categories included when uploaded:");
  for (const c of preview.categoriesSent) lines.push(`  + ${c}`);
  lines.push("Categories NOT sent:");
  for (const c of preview.categoriesNotSent) lines.push(`  - ${c}`);
  lines.push("", `Redaction scope: ${preview.redactionLimitations}`);
  lines.push("Preview only: nothing was uploaded, sync state was not modified, and project opt-in was unchanged.");
  return lines.join("\n");
}

export async function runSync(options: { projectDir?: string; watch?: boolean; dryRun?: boolean }): Promise<void> {
  const projectDir = resolve(options.projectDir ?? process.cwd());
  if (options.dryRun) {
    if (options.watch) {
      throw new Error("Cannot combine --dry-run with --watch.");
    }
    const preview = await previewDiffSync({ projectDir });
    console.log(formatSyncPreview(preview));
    return;
  }
  let lastError = "";

  const once = async (): Promise<boolean> => {
    try {
      const result = await runDiffSync({ projectDir });
      // Quiet when watching and there is nothing to say.
      if (!options.watch || !result.upToDate || lastError) console.log(describe(result));
      lastError = "";
      process.exitCode = 0;
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Said once per distinct failure, not every ten seconds.
      if (message !== lastError) console.error(`Cloud sync failed: ${message}`);
      lastError = message;
      process.exitCode = 1;
      return false;
    }
  };

  const ok = await once();
  if (!options.watch) return;
  if (!ok && /Not logged in|not opted in/.test(lastError)) return;

  console.log(`Watching ${projectDir}; uploading every ${WATCH_INTERVAL_MS / 1000}s. Ctrl+C to stop.`);
  await new Promise<void>((done) => {
    let busy = false;
    const timer = setInterval(() => {
      if (busy) return;
      busy = true;
      void once().finally(() => {
        busy = false;
      });
    }, WATCH_INTERVAL_MS);
    process.once("SIGINT", () => {
      clearInterval(timer);
      done();
    });
  });
}

/** `xtctx sync enable | disable | status | preview | device <name> | token | credentials | revoke <id>`. */
export async function runSyncSetting(
  action: string,
  options: { projectDir?: string; value?: string; repos?: string[]; label?: string },
): Promise<void> {
  const projectDir = resolve(options.projectDir ?? process.cwd());

  if (action === "preview") {
    const preview = await previewDiffSync({ projectDir });
    console.log(formatSyncPreview(preview));
    return;
  }

  if (action === "enable") {
    await setOptedIn(projectDir, true);
    console.log(`Cloud sync is ON for ${projectDir}.`);
    console.log("Its transcripts are uploaded to your xtctx cloud account while an agent runs xtctx here.");
    if (!(await loadSavedCredentials())) console.log("You are not logged in yet: run `xtctx login`.");
    return;
  }

  if (action === "disable") {
    await setOptedIn(projectDir, false);
    console.log(`Cloud sync is OFF for ${projectDir}. Nothing more is uploaded from it.`);
    console.log("Already-uploaded data stays until you run `xtctx logout --delete-data`.");
    return;
  }

  if (action === "status") {
    for (const [i, line] of (await describeCloudSync(projectDir)).entries()) {
      console.log(i === 0 ? `Cloud sync for ${projectDir}: ${line}` : `  ${line}`);
    }
    return;
  }

  if (action === "device") {
    const creds = await loadSavedCredentials();
    if (!creds) throw new Error("Not logged in. Run `xtctx login --device <name>` instead.");
    const name = options.value?.trim();
    if (!name) {
      console.log(`This device uploads as "${creds.deviceName}". Rename it with: xtctx sync device <name>`);
      return;
    }
    if (name.length > 64) throw new Error("A device name is at most 64 characters.");
    await saveCredentials({ ...creds, deviceName: name });
    console.log(`This device now uploads as "${name}" (from its next upload).`);
    return;
  }

  if (action === "token") {
    const creds = await loadSavedCredentials();
    if (!creds) throw new Error("Not logged in. Run `xtctx login` first.");
    const repos = options.repos?.map((r) => r.trim()).filter(Boolean) ?? [];
    const projects = repos.length > 0 ? repos : [(await getCanonicalRepoId(projectDir)).repoId];
    const res = await callCloud(creds, "POST", "/api/tokens", {
      projects,
      ...(options.label ? { label: options.label } : {}),
    });
    if (res.status === 401) throw new Error("Your xtctx cloud login is no longer valid. Run `xtctx login`.");
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { detail?: string; error?: string };
      throw new Error(`Could not create a token (${errBody.detail ?? errBody.error ?? res.status}).`);
    }
    const body = (await res.json()) as {
      id: string;
      label: string;
      projects: string[];
      token: string;
      mcp_url: string;
      expires_at: string;
    };
    console.error(
      `Read-only token ${body.id} (${body.label}) for ${body.mcp_url}, valid until ${body.expires_at}.\n` +
        `Granted projects: ${body.projects.join(", ")}\n` +
        `Keep it out of files you commit. Revoke individually with: xtctx sync revoke ${body.id}`,
    );
    console.log(body.token);
    return;
  }

  if (action === "credentials" || action === "tokens") {
    const creds = await loadSavedCredentials();
    if (!creds) throw new Error("Not logged in. Run `xtctx login` first.");
    const res = await callCloud(creds, "GET", "/api/credentials");
    if (res.status === 401) throw new Error("Your xtctx cloud login is no longer valid. Run `xtctx login`.");
    if (!res.ok) throw new Error(`Could not list credentials (server answered ${res.status}).`);
    const body = (await res.json()) as {
      credentials: Array<{
        id: string;
        kind: string;
        label: string;
        projects: string[];
        created_at: string;
        expires_at: string | null;
        revoked_at: string | null;
        last_used_at: string | null;
      }>;
    };
    if (body.credentials.length === 0) {
      console.log("No MCP credentials issued yet.");
      return;
    }
    const now = Date.now();
    for (const c of body.credentials) {
      const isExpired = !c.revoked_at && Boolean(c.expires_at) && Date.parse(c.expires_at!) <= now;
      const state = c.revoked_at ? `revoked (${c.revoked_at})` : isExpired ? `expired (${c.expires_at})` : "active";
      console.log(`${c.id} | ${c.kind} | ${c.label} | ${state} | projects: ${c.projects.join(", ")}`);
    }
    return;
  }

  if (action === "revoke") {
    const id = options.value?.trim();
    if (!id) throw new Error("Credential id is required: xtctx sync revoke <credential_id>");
    const creds = await loadSavedCredentials();
    if (!creds) throw new Error("Not logged in. Run `xtctx login` first.");
    const res = await callCloud(creds, "DELETE", `/api/credentials/${encodeURIComponent(id)}`);
    if (res.status === 401) throw new Error("Your xtctx cloud login is no longer valid. Run `xtctx login`.");
    if (res.status === 404) throw new Error(`Credential ${id} not found.`);
    if (!res.ok) throw new Error(`Could not revoke credential (server answered ${res.status}).`);
    console.log(`Revoked MCP credential ${id}. Other clients and your CLI login stay active.`);
    return;
  }

  console.error(
    `Unknown action "${action}". Use enable, disable, status, preview, device, token, credentials, or revoke, or no action to upload once.`,
  );
  process.exitCode = 1;
}
