# Cloud sync

Optional, opt-in per project, and self-hostable. Sync talks only to the server URL you explicitly configure (see [Server](#server) and [`cloud/`](../cloud/README.md)). High-confidence secrets are redacted client-side (best effort) before upload, with optional PII scrubbing in `.xtctx/config.yaml`. xtctx stays local unless you do both of these:

1. **Log in:** `xtctx login --sync-url <server URL>` signs you in with GitHub and stores a token, and the URL, in your home directory. It uploads nothing. Without `--sync-url` (or `XTCTX_SYNC_URL`) it refuses: there is no implicit default server in the CLI.
2. **Opt a project in:** `xtctx sync enable`, run in that project. Each project is its own decision.

Either one alone sends nothing. `XTCTX_TOKEN` in the environment counts as logging in, not as opting in.

What it is for: reading, from an agent on another machine, what your agents did here. Your server serves the uploads back over MCP (see [Reading it back](#reading-it-back)).

## What is uploaded

For an opted-in project, only the sessions **that project's own index** (`.xtctx/state/xtctx.db`) attributes to that project, compared the way the index's own reads compare project roots. Sessions an index holds for another folder (a copied `.xtctx/`, a renamed folder) are not sent.

Per session:

- the tool (`claude-code`, `codex`, ...) and the tool's session id
- git branch and commit, when recorded
- first and last activity time
- the preview: the start of the session's first message, up to 160 characters

Per message:

- the message text, role, timestamp and position
- a content hash, and the index's own message id
- these metadata fields and no others: `messageIndex`, `tokenEstimate`, `toolCalls`, `toolName`, `model`, `stepType`, `artifactType`, `artifactName`, `sessionType`, `approvalMode`, `sandboxed`, `layer`, `costUsd`, `gitBranch`, `gitCommit`, `subagent`, `subagentType`. A value among them that looks like an absolute path is dropped.

Per upload:

- a project identity: the normalised git remote (`github.com/you/repo`), or a hash of the folder's location when there is no remote
- the project's folder name (not its path)
- this device's id (random, made at login) and its name, which is a random label like `device-3f9a1c` unless you set one
- the client version (`X-Xtctx-Client: xtctx/<version>`)

**Not uploaded:** the absolute path of the project or of any transcript file (the index's `source_pointer`, Antigravity's `sourcePath`), `referencedFiles`, Copilot CLI's `parentToolCallId`, your hostname, and any metadata field not listed above.

**Message text is uploaded as written**, and it can contain anything your agents saw or printed: file paths, command output, a secret pasted into a chat. Opt in only projects whose transcripts you would put on your server. A message over 64 KB is cut to 64 KB and ends with a `[xtctx: truncated for upload ...]` marker.

The opt-in list is `~/.xtctx/cloud-projects.json` and the login is `~/.xtctx/credentials.json` (readable by you only). Both live in your home directory, not in `.xtctx/config.yaml`, so a repository cannot opt its readers in by committing a file. Nothing is written into your repository for sync.

## When it uploads

- While an agent runs xtctx in an opted-in project, its MCP server uploads every 10 seconds, and once more when it shuts down. Nothing runs when no agent does: there is no daemon. With two agents open in one project, a lock in `~/.xtctx/sync/` lets one server upload at a time.
- `xtctx sync` uploads once, and exits non-zero if that failed. `xtctx sync --watch` repeats every 10 seconds in the foreground until Ctrl+C, and prints a repeated failure once.

Each session's cloud copy is kept equal to the local one. New and changed messages are sent under their local ids, and the server answers with how many messages it holds for the session. When that differs from the local count (a re-read here removed or replaced messages), the whole session is sent with its full list of ids and the server deletes the rest. Uploads are idempotent, so sending something twice changes nothing.

What has been sent is tracked per project and per account in `~/.xtctx/sync/`, not in the index, so logging in as someone else uploads the project to them in full. Rebuilding the index sends everything once more, which changes nothing in the cloud for the same reason. A failed upload is retried in full on the next run.

If the server refuses one message as too large, that message is skipped from then on and recorded, and the rest of the project keeps uploading. `xtctx sync status` lists skipped messages.

## Environment variables

`XTCTX_TOKEN` and `XTCTX_SYNC_URL` override the saved login. `XTCTX_TOKEN` with no server to send it to (no `XTCTX_SYNC_URL` and no saved login) fails with "No sync server is set". An MCP config's `env` block can set them, and a repository can ship such a config, so when they name anything other than your saved login (another token, another server, or no saved login at all) xtctx **refuses to upload** and says why. Set `XTCTX_ALLOW_ENV_CREDENTIALS=1` as well when that is intended, such as on a machine nobody logs in on. `XTCTX_DEVICE_ID` and `XTCTX_DEVICE_NAME` name the device for environment credentials.

## Commands

| Command | What it does |
|---|---|
| `xtctx login --sync-url <url> [--device <name>]` | Sign in to your own server with GitHub (device code). The URL is required (or set `XTCTX_SYNC_URL`) and is saved with the login, so later commands need nothing extra. This login can upload, manage MCP credentials, and delete account data (MCP reads require a project-scoped credential). |
| `xtctx sync enable` / `disable` | Choose whether this project uploads. |
| `xtctx sync status` | Whether this project uploads, as whom, the last upload, the last failure, and skipped messages. `xtctx status` shows the same under `Cloud`. |
| `xtctx sync` | Upload now. `--dry-run` previews without uploading or changing state. `--watch` repeats every 10 seconds. |
| `xtctx sync preview` | Alias for `xtctx sync --dry-run`: shows projects, sessions, counts, and redaction summary without uploading. |
| `xtctx sync device [<name>]` | Show or set the name this device uploads as. |
| `xtctx sync token [--repo <id>...] [--label <name>]` | Print a read-only token scoped to the specified repo IDs (defaults to the current project) for an MCP client without OAuth. |
| `xtctx sync credentials` | List active and revoked read-only MCP credentials (both token and OAuth) with their granted projects. |
| `xtctx sync revoke <id>` | Revoke one MCP credential without signing out other clients or the CLI. |
| `xtctx logout` | Revoke every token and every client sign-in for your account, then forget the local login. |
| `xtctx logout --delete-data` | Delete everything uploaded for your account, then log out. If the server no longer accepts your login it deletes nothing and says so; run `xtctx login` and try again. |

`disable` stops further uploads but does not delete what was already sent; use `logout --delete-data` for that. Deleting also revokes every token issued before it, and they stay revoked when you sign in again.

## Reading it back

Your server is an MCP server at `<your server's URL>/mcp`, for example `https://xtctx-sync.example.com/mcp`, with four tools scoped to the credential's granted projects, named so they cannot collide with the local server's when both are connected:

- `xtctx_cloud_status`: when each of your devices last uploaded each granted project, and how many sessions it holds. Tells "synced, nothing new" from "never synced".
- `xtctx_cloud_recent_sessions`: sessions from every device within the credential's granted projects, newest first; `repo_url` narrows within those granted projects.
- `xtctx_cloud_search_sessions`: searches uploaded transcript messages within the credential's granted projects (`keyword`, `semantic`, or `hybrid` when enabled), reporting any fallback or partial coverage.
- `xtctx_cloud_session_detail`: one session's messages in order (within the credential's granted projects), as `markdown` (default) or `json`.

**MCP clients sign in with OAuth and select projects.** Add the URL to the client, for Claude Code `claude mcp add --transport http xtctx-cloud https://xtctx-sync.example.com/mcp`, and it opens a browser where you sign in with GitHub and choose which uploaded projects that client may read. A client signed in this way can only read (`scope: read`) the granted projects — omitting `repo_url` in a tool call never widens access. Its access token lasts an hour and is refreshed for up to 30 days; it cannot upload or delete, and can be revoked individually (`xtctx sync revoke <id>` or via the dashboard) without signing out other clients or the CLI.

A client without OAuth support can send a token from `xtctx sync token` (scoped to the current project or explicit `--repo` IDs) as an `Authorization: Bearer ...` header. Pre-patch unscoped MCP tokens and legacy OAuth grants without an explicit project grant are rejected (`401`) on `/mcp` and must be re-issued with explicit project selection.

## Server

xtctx's CLI does not configure a default server, so cloud sync works only against one you run or configure. Deploy [`cloud/`](../cloud/README.md) (Node 24 + PostgreSQL 17 with `pgvector`) with Docker Compose or your own PaaS + Postgres provider, list your GitHub account in its `ALLOWED_GITHUB_IDS`, and point `xtctx login --sync-url` at it. The sync URL must be `https`; plain `http` is accepted only for `localhost`.
