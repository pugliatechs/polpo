# Gateway: Programmatic Agent Execution

The polpo gateway turns the dashboard into a **remote intelligent worker** for external software. Any HTTP client with a valid API key can delegate one-shot agent tasks (Claude, Codex, Goose, Pi, Gemini, OpenCode) to the host running polpo, stream the output back as Server-Sent Events, and exchange files in both directions.

Typical use case: your laptop reaches a home PC over VPN, and an external orchestrator (openclaw, a Slack bot, a CI runner, a custom script) delegates concrete work (read this PDF, generate that document, refactor this file) to the agents installed on the PC.

> **Building an AI agent that calls this API?** See [gateway-for-ai-agents.md](gateway-for-ai-agents.md) — a compact, agent-oriented guide you can drop into a system prompt.

## Quick Start

```bash
# Hub + dashboard + gateway, on the same port
polpo server --gateway

# Or headless gateway-only (no phone UI, no tunnel)
polpo gateway
```

On first start polpo prints the API key once and persists it to `~/.config/polpo/gateway.json` (mode 0o600). All `/v1/*` requests must carry `Authorization: Bearer <that-key>`.

```bash
KEY=$(jq -r .key ~/.config/polpo/gateway.json)
curl -s -H "Authorization: Bearer $KEY" http://localhost:7890/v1/health
```

## How It Differs from the Dashboard

| Aspect | Dashboard (`/api/*`) | Gateway (`/v1/*`) |
|--------|----------------------|--------------------|
| Audience | Humans (phone, browser) | Machines (scripts, bots, agents) |
| Auth | Token + optional PIN/TOTP + session cookies | Long-lived Bearer key only |
| Stability | May change between releases | Stable API contract under `/v1` |
| Approvals | Phone-based | Tasks run in Claude's `auto` mode; anything it still asks about fails the task (`approval_required`) |
| Sessions | Long-lived, multi-turn | One-shot tasks; continuing a live session is opt-in (`POLPO_GATEWAY_SESSION_CONTROL=1`) |
| Visibility | Dashboard shows the conversation | Dashboard shows the gateway-spawned arm (`source: 'gateway:<client>'`), can be observed live |

Both surfaces share the same `InstanceManager`. A gateway-spawned arm registers normally so you can watch it from your phone while it works, abort it manually if needed, or even let the Alien Mind coordinate it.

## CLI Surface

```
polpo server --gateway       # dashboard + gateway, same port
polpo gateway                # alias for the above (forward-compat, may go headless later)
```

The `--gateway` flag is purely additive — every other flag (`--tunnel`, `--auth=paranoid`, `--trust-localhost`, etc.) works alongside it.

### Callers on another machine

Polpo listens on `127.0.0.1` by default, so a caller on another machine needs `--host` with the address it connects to, for example the host's VPN address:

```bash
polpo server --gateway --host 100.64.0.5 --auth paranoid
```

`--auth` is required there even though `/v1` has its own key: the dashboard shares the port, and polpo refuses to open it on a network address without authentication. A caller that connects by name rather than by IP (`pc-laptop.vpn` in the fan-out example below) needs that name in `--allowed-hosts` or `POLPO_ALLOWED_HOSTS`; any other name gets `421`, the DNS rebinding defence described in the README's Security section.

## Authentication

`/v1/*` always requires:

```
Authorization: Bearer <POLPO_GATEWAY_KEY>
```

The key is independent from the dashboard token (`POLPO_AUTH_TOKEN`). Two distinct controls, two distinct revocation surfaces.

Precedence for resolving the key on startup:

1. `--gateway-key <value>` flag (not yet exposed in CLI, but accepted by `createServer`)
2. `POLPO_GATEWAY_KEY` env var
3. `~/.config/polpo/gateway.json`
4. Auto-generated on first start, persisted to disk

The middleware uses constant-time comparison (`crypto.timingSafeEqual`) so failed-auth latency doesn't leak the prefix of the expected key.

### Rate Limiting

Per-bearer-token buckets (sha256-hashed) for the file-transfer routes:

| Route | Cap |
|-------|-----|
| `POST /v1/uploads` | 60/min per token |
| `GET /v1/tasks/:id/artifacts*` | 60/min per token |
| `POST /v1/instances/:id/*`, `POST /v1/sessions/:id/resume` | 30/min per token |

Exceeded → `429 rate_limited` with `Retry-After` header. Buckets refill after the window.

Per-IP limits are deliberately not used: with a single shared key today, every caller appears as the same IP behind a VPN/tunnel, so IP buckets are useless. Hashing the bearer is forward-compatible with multi-key setups.

## API Reference

### `GET /v1/health`

```json
{
  "status": "ok", "version": "1.2.0", "activeTasks": 0,
  "sessionControl": { "enabled": true, "permissionModes": ["default", "auto"], "approvals": true }
}
```

`sessionControl` says what a caller driving a session may do on this host: whether it may drive one at all, the permission modes it may choose (empty: none), and whether it may answer approvals. See [Driving a session](#driving-a-session).

### `POST /v1/tasks`

Create a one-shot task. The body:

```json
{
  "agentType":  "claude",
  "cwd":        "/abs/path/on/the/host",
  "prompt":     "the instruction for the agent",
  "timeoutMs":  300000,
  "client":     "remote-claude",
  "title":      "Catalogue sweep",
  "model":      "claude-opus-4-7",
  "attachments":      [{ "uploadId": "u-..." }],
  "captureArtifacts": true
}
```

| Field | Required | Notes |
|-------|----------|-------|
| `agentType` | yes | `claude` \| `codex` \| `gemini` \| `opencode` \| `pi` \| `goose` |
| `cwd` | yes | Absolute path that must exist on the host. Validated before the agent is spawned. |
| `prompt` | yes | ≤ 50 000 chars |
| `timeoutMs` | no | Default `POLPO_GATEWAY_DEFAULT_TIMEOUT_MS` (30 min), hard-capped at `POLPO_GATEWAY_MAX_TIMEOUT_MS` (60 min) |
| `client` | no | Free-form label, also overrideable via `X-Polpo-Client` header. Becomes `source: 'gateway:<client>'` on the spawned instance and shows up in the dashboard. |
| `title` | no | Up to 120 characters, no control characters. Shown on the task's dashboard card instead of the start of its prompt, and returned in the task snapshot. Give one whenever you run several tasks whose prompts open the same way. |
| `model` | no | Opaque string the gateway forwards to the spawned agent. Format is agent-specific (see table below). When omitted, the agent uses whatever its CLI defaults to on the host. |
| `attachments` | no | Up to 20 entries. Each must reference an `uploadId` created earlier by the same caller. |
| `captureArtifacts` | no | When `true`, polpo creates a sealed dir and prepends a `<polpo:artifacts>` directive to the prompt (see [Artifacts](#artifacts)). |

**Model format per agent.** The `model` field is an opaque string at the gateway boundary; each agent interprets it in its own way:

| `agentType` | `model` format | Example |
|---|---|---|
| `claude` | model id from Anthropic's catalogue, passed as `--model` | `claude-opus-4-7`, `claude-sonnet-4-6`, `claude-haiku-4-5` |
| `codex` | model id passed as `-m` | `gpt-5`, `o4-mini` |
| `gemini` | model id passed as `-m` | `gemini-2.5-pro`, `gemini-2.5-flash` |
| `opencode` | provider-prefixed model id, passed as `-m` | `anthropic/claude-sonnet-4-6`, `openai/gpt-5` |
| `pi` | model id passed as `--model` | (single model today; flag accepted) |
| `goose` | `provider/model` slash-form, parsed into `GOOSE_PROVIDER` + `GOOSE_MODEL` env vars | `ollama/qwen2.5`, `anthropic/claude-haiku-4-5`, `bedrock/anthropic.claude-3-5-sonnet`, `openai/gpt-5` |

The gateway validates only that `model` is a non-empty string ≤ 200 chars with no control characters / NUL bytes; it does NOT validate the model id against the agent's own catalogue. If you pass a model the agent doesn't recognise, the task will fail with whatever error the agent surfaces (typically a 4xx from the underlying provider).

Response `201`:

```json
{
  "taskId":    "gtask-deadbeef",
  "streamUrl": "/v1/tasks/gtask-deadbeef/stream"
}
```

Common error responses:

| Status | Body `error` | Cause |
|--------|--------------|-------|
| 400 | `invalid_agentType` | Not in the accepted set |
| 400 | `invalid_cwd` \| `cwd_must_be_absolute` \| `cwd_does_not_exist` \| `cwd_not_a_directory` | Bad cwd. `detail` field contains the offending path. |
| 400 | `invalid_prompt` \| `prompt_too_long` | Empty or > 50 KB |
| 400 | `invalid_model` | `model` is not a string, empty, > 200 chars, or contains control characters / NUL |
| 400 | `invalid_attachments` \| `duplicate_attachment` \| `too_many_attachments` | `attachments` shape problems |
| 400 | `invalid_upload_id` | An `uploadId` doesn't match the UUID-v4 prefix |
| 403 | `upload_forbidden` | The upload was created by a different bearer token |
| 404 | `upload_not_found` | The `uploadId` doesn't exist (or expired and was cleaned up) |
| 410 | `upload_expired` | Past 1-hour TTL |
| 429 | `max_concurrent_reached` | Default 4 concurrent tasks. `limit` and `activeCount` in body. |
| 503 | `agent_ws_timeout` \| `agent_send_failed` | Agent didn't come online in 5 s |

### `GET /v1/tasks/:id/stream` (SSE)

Returns a Server-Sent Events stream. Event types, in order of emission:

```
event: chunk        data: { "text": "..." }              ← assistant output (zero or more)
event: background   data: { "tasks": N }                 ← agent waits on N background tasks (0: it continues)
event: approval     data: { "request": {...} }           ← always followed by error
event: artifacts    data: [{name,size,mediaType}, ...]   ← only if captureArtifacts: true
event: done         data: { "result":{...}, "output":"...", "durationMs":N, "artifacts":[...] }
event: error        data: { "message": "..." }
```

A Claude agent that ends a turn with background work still running (a backgrounded command, a background sub-agent) has not finished: it continues on its own when that work is done. The task stays `running` and the agent alive until the agent is idle with nothing left in the background, within the task's `timeoutMs`. `background` events mark the wait. Other agent types do not report background work and end at their first idle as before.

Comment lines like `: ping` arrive every 15 s to keep proxies from killing the connection — ignore them. The stream closes after `done` or `error`.

A subscriber that joins **after** a task has terminated receives the terminal state replayed once (a `done` or `error`), then the stream closes.

### `GET /v1/tasks/:id`

Snapshot of the task state. Safe to poll instead of streaming.

```json
{
  "id":              "gtask-...",
  "client":          "remote-claude",
  "agentType":       "claude",
  "cwd":             "/...",
  "prompt":          "...",
  "status":          "starting" | "running" | "completed" | "failed" | "cancelled",
  "backgroundTasks": 0,
  "output":          "accumulated assistant text",
  "result":          { "success": true, "summary": "trailing 2 KB of output" } | null,
  "error":           "timeout" | "approval_required" | ... | null,
  "startedAt":       1700000000000,
  "completedAt":     1700000045000,
  "agentInstanceId": "fake-abc1",
  "durationMs":      45000
}
```

`backgroundTasks` is the number of background tasks the agent is waiting on, 0 while it works. On a task that timed out it says how much was still running.

### `DELETE /v1/tasks/:id`

Aborts the agent and marks the task `cancelled`. Idempotent: `204` on success, `409 task_already_terminal` if already finished, `404` if unknown.

### `POST /v1/uploads`

Caller → host file push.

Body (JSON):

```json
{
  "filename":   "report.pdf",
  "mediaType":  "application/pdf",
  "dataBase64": "<base64>"
}
```

Constraints:

- Filename pattern `[A-Za-z0-9._-]`, max 100 chars
- `..`, `/`, `\`, NUL, control chars rejected outright
- Decoded size ≤ `POLPO_GATEWAY_MAX_UPLOAD_SIZE` (default 25 MB)
- JSON body ≤ 34 MB (base64 + JSON-escape overhead)

Response `201`:

```json
{
  "uploadId":  "u-2235e914-e9d3-4d1d-84e5-38075f6cad9f",
  "filename":  "report.pdf",
  "mediaType": "application/pdf",
  "size":      543,
  "sha256":    "e4e86c9c...",
  "expiresAt": 1700003600000
}
```

Lifetime: **1 hour**. Periodic GC reclaims expired uploads. A task that references an upload pins it for the duration of the task, so an upload won't disappear out from under a running task.

Errors:

| Status | `error` | Cause |
|--------|---------|-------|
| 400 | `invalid_filename` | Path traversal, separators, NUL, control chars |
| 400 | `invalid_body` | Missing or non-string `dataBase64`, decoded to 0 bytes |
| 413 | `upload_too_large` | `limit`/`actual` in body |
| 429 | `rate_limited` | 60/min per token |
| 503 | `uploads_not_supported` | Gateway running without an upload store (shouldn't happen) |

### `GET /v1/tasks/:id/artifacts`

After a task with `captureArtifacts: true` finishes, list its sealed output files.

```json
{ "artifacts": [{ "name": "summary.md", "size": 778, "mediaType": "text/markdown; charset=utf-8" }] }
```

### `GET /v1/tasks/:id/artifacts/:name`

Stream a single sealed artifact.

Response headers (always):

- `X-Content-Type-Options: nosniff`
- `Content-Disposition: attachment; filename="<name>"` for non-image types,
   `inline; filename="<name>"` for whitelisted images (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`)
- `Content-Type` is `application/octet-stream` for non-image types

Errors:

| Status | `error` | Cause |
|--------|---------|-------|
| 400 | `invalid_artifact_name` | Name fails `[A-Za-z0-9._-]{1,200}`, or traversal attempt |
| 403 | `task_forbidden` | Artifact belongs to a task created by a different bearer token |
| 404 | `task_not_found` \| `artifact_not_found` | |
| 409 | `task_not_terminal` | Task still running |

## Artifacts

When the caller sets `captureArtifacts: true`, polpo:

1. Creates `<tmpdir>/polpo-gateway-artifacts/<taskId>/write/` (mode 0o700)
2. Prepends a `<polpo:artifacts>` directive to the prompt:

   ```
   <polpo:artifacts dir="/tmp/polpo-gateway-artifacts/gtask-.../write" max-files="100" max-bytes="100000000">
   You are running inside polpo's gateway. If you produce output files
   for the caller, save them into the directory above.
   Only regular files written directly into that directory will be
   returned. Symlinks, subdirectories, and oversized files are ignored.
   Filenames must match [A-Za-z0-9._-] and be at most 200 chars.
   </polpo:artifacts>
   ```

3. On task finalize, the agent has terminated, so the write dir is quiescent. Polpo then **seals** the artifacts:
   - `lstat` each entry — refuse symlinks, sockets, devices, subdirs
   - Enforce per-file size cap (default 25 MB), aggregate cap (100 MB), file count cap (100)
   - Hard-link each surviving file into a sibling `sealed/` dir, then `chmod 0o400`
4. The download endpoint serves only from `sealed/`. Any later mutation in `write/` is invisible.

This split (`write/` open during the run, `sealed/` immutable after) defeats TOCTOU attacks where the agent (or anything else with write access) could swap a real file for a symlink between when polpo lists the artifacts and when the caller downloads one.

Artifacts are removed when the task's TTL fires (default 5 min after `done`).

## Session Discovery

A chatbot or other orchestrator usually wants to **route a query to the right session**, not just execute a fresh task. The gateway exposes four read-only endpoints for that: search across past and live conversations, list the catalogue, and read a single session's history.

All four require the same Bearer key as the rest of `/v1/*`. Per-token rate limits apply: 30/min for the search endpoints, 60/min for the catalogue. Search returns hits from both on-disk past sessions and live in-memory conversations on the host.

> **Trust note**: the gateway key is a master key for these endpoints today. Any holder can search every session on the host. Future multi-key support will scope results by token ownership; the response shape is already forward-compatible (each result carries its origin).

### `GET /v1/search`

Low-level: per-message hits, sorted newest-first. Mirrors the existing dashboard `/api/search` shape, plus an `include` filter and a `source` field on each hit.

```
?q=<2..200 chars>&limit=<1..100, default 20>&include=<disk|memory|all, default all>
→ {
    results: [{
      sessionId, role, snippet, matchIndex, matchLength, timestamp,
      source: "disk" | "memory",
      instanceId?         // present only when source === "memory"
    }],
    partial: boolean
  }
```

Errors: 400 `invalid_query` (length out of bounds), 400 `invalid_include`, 429 `rate_limited`, 429 `search_in_progress` (another scan is already running on the host).

### `GET /v1/sessions/search`

High-level: results grouped per session, ranked for routing. Use this when you don't care about individual matches — you want to pick the right session out of many.

```
?q=<2..200 chars>&limit=<1..50, default 10>&snippets=<0..5, default 3>
→ {
    sessions: [{
      sessionId,
      instanceId,           // null unless this session is currently live
      project, cwd, agentType,
      firstPrompt,          // truncated to 200 chars
      lastActivity,         // epoch ms; live instance's value when available
      matchCount,
      score,                // higher is more relevant
      topSnippets: [{ snippet, role, timestamp, matchIndex, matchLength }]
    }],
    partial: boolean
  }
```

Ranking: `score = matchCount + recencyBoost`, where the boost adds up to 5 points for a match today and decays linearly to 0 at 30 days old. A session with 5 matches today (score ≈ 10) outranks one with 5 matches a year ago (score = 5). Sessions tie-break on `lastActivity` desc.

### `GET /v1/sessions`

Catalogue of every session on the host, live and past, sorted by `lastActivity` desc.

```
?source=<claude|codex|gemini|opencode|pi|goose|gateway|mind|all, default all>
&days=<1..365, default 30>
&limit=<1..200, default 50>
→ {
    sessions: [{
      sessionId,
      instanceId,           // present when the session is live
      project, cwd, agentType,
      firstPrompt,          // truncated to 200 chars
      lastActivity,
      isLive: boolean,
      source: "gateway:<client>" | "mind:<goalId-tail>" | null
    }]
  }
```

`source=gateway` filters to instances spawned via `POST /v1/tasks` (tagged `source: "gateway:<client>"`). `source=mind` filters to arms spawned by the Alien Mind coordinator (tagged `source: "mind:<goalId-tail>"`). Both `gateway` and `mind` tags only exist on **live** instances — the tags are not persisted to the on-disk transcript — so those two filters return live results only. The other `source=*` values filter by agent type and include both live and past sessions.

Errors: 400 `invalid_source`, 429 `rate_limited`.

### `GET /v1/sessions/:id`

Read one session's history. The id is validated against `^[A-Za-z0-9._-]{1,200}$` before any filesystem access; traversal attempts (`..`, `/`, NUL, control chars) return 400 immediately.

If a live instance matches the id, its in-memory conversation is returned. Otherwise polpo falls back to the on-disk transcript via `loadHistory(id)`.

```
?tail=<1..500>             # default: last 100 messages
or ?offset=<int>&limit=<1..500>
→ {
    messages: [{ role, content, timestamp, type?, contentType?, toolUseId? }],
    total,
    hasMore,
    isLive: boolean,
    instanceId: string | null
  }
```

Errors: 400 `invalid_session_id` (regex), 404 `session_not_found` (neither live nor on disk).

### Chatbot routing example

Imagine a Telegram bot fronting your laptop, asked "what's the current status of the auth-refactor feature?" The bot fans out to N polpo nodes over VPN, asks each "which session?", picks the highest-scoring match, then pulls or resumes context:

```bash
KEY=$POLPO_GATEWAY_KEY

# 1. Find candidate sessions across every reachable polpo node
for HOST in pc-laptop.vpn pc-desktop.vpn pc-homeserver.vpn; do
  curl -sf -H "Authorization: Bearer $KEY" \
    "https://$HOST:7890/v1/sessions/search?q=auth+refactor&limit=3" \
    | jq --arg host "$HOST" '.sessions[] | . + {host: $host}'
done | jq -s 'sort_by(-.score) | .[0]' > best.json

HOST=$(jq -r .host best.json)
SID=$(jq -r .sessionId best.json)

# 2. Pull the last 50 messages from the winning session for context
curl -sf -H "Authorization: Bearer $KEY" \
  "https://$HOST:7890/v1/sessions/$SID?tail=50" > history.json

# 3. Now either:
#    (a) summarise locally and reply to the user, or
#    (b) POST /v1/tasks on that host with the relevant cwd to spin up
#        a fresh one-shot agent that has the context, or
#    (c) continue that very session, if the host allows it (see
#        "Live Sessions" below).
```

## Live Sessions (`/v1/instances`)

The session routes above read history. The instance routes follow the sessions that are running right now (the ones the dashboard lists): the coding sessions open in VSCode or a terminal that polpo discovered, the ones started from the dashboard, and gateway tasks. Mind instances are not listed.

Reading is always available. Driving a session (taking it over and sending it prompts) is opt-in, see [Driving a session](#driving-a-session).

### `GET /v1/instances`

```
→ {
    instances: [{
      instanceId,
      sessionId,            // null until the agent reports it
      agentType,
      origin,               // "discovered" | "polpo" | "gateway" | "mind" | "mind-arm"
      source,               // "gateway:<client>", "mind:<goalId-tail>" or null
      project, cwd,
      status,               // "idle" | "busy" | "waiting" | ...
      canReceivePrompts,    // false: polpo is only watching this session
      heldBy,               // "dashboard", "gateway:<client>" or null
      permissionMode,       // Claude's mode while polpo drives it ("auto", ...) or null
      pendingApproval,      // null, or { toolUseId, approvalType, tool, description,
                            //   command, questions, input }; input capped at 2000 chars
      firstPrompt,          // truncated to 200 chars, secrets filtered; null until it has one
      lastActivity,
      lastSeq               // seq of the newest message polpo holds
    }]
  }
```

Sorted by `lastActivity`, newest first. `origin: "discovered"` is a session polpo found running outside itself (VSCode, a terminal). `firstPrompt` of a discovered session comes from its transcript; for a session polpo started, it is the first prompt the session received (from the dashboard, the gateway or a takeover), never a message from another agent.

### `GET /v1/instances/:id`

One instance, same shape as a list entry. Errors: 400 `invalid_instance_id` (`^[A-Za-z0-9-]{1,64}$`), 404 `instance_not_found`.

### `GET /v1/instances/:id/conversation`

Messages newer than `since`, for following a session by polling. Polling works over Cloudflare quick tunnels, where Server-Sent Events do not.

```
?since=<seq, default 0>
&limit=<1..200, default 50>
→ {
    instanceId,
    status,
    messages: [{ seq, role, contentType, content, timestamp,
                 truncated?, redacted?, source?, toolUseId?, isError?, attachments? }],
    lastSeq,              // pass back as ?since= on the next poll
    hasMore,              // more messages after this page
    gap                   // true: you fell more than 200 messages behind
  }
```

Each message's `content` is capped at 20,000 characters (`truncated: true` when cut). Secrets are removed first (`redacted: true`), see [Secrets in session content](#secrets-in-session-content). polpo keeps the last 200 messages per instance; if `gap` is true, read the rest from `GET /v1/sessions/:id`.

The instance routes share the catalogue rate limit (60/min per token).

### Driving a session

With `POLPO_GATEWAY_SESSION_CONTROL=1` set on the host, a caller can continue a coding session: the same session id, the same history, so the work shows up in VSCode once you reload its tab. Without it, every route in this section returns `503 session_control_not_enabled`. It is off by default because it reaches into the sessions you are working in.

A session has one writer at a time. The rule is the same for the dashboard, the phone and the gateway:

- **Busy: read only.** While the agent is working on a turn, a session can be read but not taken over (`409 session_busy`).
- **Idle: take it over and continue.** Once the turn has ended, `takeover` makes polpo the writer, and prompts go to it.
- **Picked up elsewhere: handed back.** If someone writes to the session again in VSCode or a terminal, polpo stops driving it and goes back to watching. The next prompt is refused with `409 session_resumed_elsewhere`, and the dashboard shows the same notice. Take it over again once it is idle.

polpo decides whether a Claude session is idle from its transcript: the last turn ended normally, or nothing has been written to it for `POLPO_SESSION_STALE_MS` (10 minutes by default). Lower it and a long-running tool call can be taken for idle; raise it and a session that crashed mid-turn stays "busy" for longer.

Mind instances, mind arms and gateway tasks have their own lifecycles and cannot be driven (`400 not_a_coding_session`).

**Permission mode.** A Claude session records the permission mode it was used with (`auto`, `acceptEdits`, `plan`, ...). A takeover from the dashboard continues in that mode, so a session you ran in `auto` mode at the desk does not stop to ask the phone about every `git fetch`. A takeover through the gateway does not, unless the host also sets `POLPO_GATEWAY_INHERIT_PERMISSION_MODE=1`: otherwise the caller would get the same automatic approvals you have at your desk. With it, a session only polpo ever drove (one a caller started in `auto`, say, with no prompt from VSCode or a terminal) continues in the mode polpo last drove it in, when that mode is one of `POLPO_GATEWAY_ALLOWED_PERMISSION_MODES`: reopening it does not drop it to asking about every command, and it is a mode the caller could have chosen anyway. A mode used at the desk always decides instead, even one never carried over. A dashboard takeover of such a session asks as before. Either way, whatever the mode still asks about goes to the dashboard, and `bypassPermissions` is never carried over. The mode in use is `permissionMode` on the instance.

**Choosing the mode.** When you can only reach the agent driving the session (a PA on Telegram, say), inheriting is no help: a session you started at the desk usually runs in the default mode. The host can instead list the modes a caller may choose, in `POLPO_GATEWAY_ALLOWED_PERMISSION_MODES` (for example `default,auto`). The caller names one in `permissionMode` on `takeover` or `resume`, or changes it between turns with `POST /v1/instances/:id/permission-mode`. `default` means none: every approval goes to polpo. `bypassPermissions` can never be listed; polpo refuses to start if it is, or if the list has a mode it does not know.

**Approvals.** By default, approvals are not forwarded to the caller: if the agent asks for one, it shows up in `pendingApproval` and on the dashboard, where you answer it, and one nobody answers expires after 5 minutes and the agent is told it was denied. With `POLPO_GATEWAY_APPROVALS=1`, the caller may put the approval to you and bring your answer back with `POST /v1/instances/:id/approval`, quoting your words. Approvals of a session a caller drives then wait until they are answered, as a campaign's do, so a chat round trip has time. Only you decide: an answer needs `relay.decidedBy: "user"` with your words in `relay.userMessage`, and names the `toolUseId` you were shown. A campaign's approvals are answered as campaign decisions instead.

#### `POST /v1/instances/:id/takeover`

```
{ "permissionMode": "auto" }   // optional: one of POLPO_GATEWAY_ALLOWED_PERMISSION_MODES
→ { instanceId, instance }     // instance: the shape of GET /v1/instances/:id
```

The `instanceId` returned can differ from the one you passed: a discovered session is replaced by one polpo drives. Use the returned id from then on. `instance.heldBy` is `gateway:<client>`, from the `X-Polpo-Client` header.

Errors: 409 `session_busy` (with `status`), 400 `no_session`, 400 `not_a_coding_session`, 404 `instance_not_found`, 403 `permission_mode_not_enabled` (the host lists no modes), 400 `permission_mode_not_allowed` (with `allowed`), 400 `permission_mode_unsupported` (not a Claude session).

#### `POST /v1/instances`

Starts a new session the caller drives, held by it from the start (`heldBy: gateway:<client>`) under the same rules as a takeover. Unlike a `/v1/tasks` run it does not end when the agent needs someone: it waits for the approval or the next prompt, so it suits interactive work driven from a chat app.

```
{
  "agentType": "claude",              // optional, default claude
  "cwd": "/abs/path",                 // required: an existing directory, checked as for /v1/tasks
  "prompt": "...",                    // optional: sent once the agent is connected
  "model": "...",                     // optional
  "permissionMode": "default",        // optional: one of POLPO_GATEWAY_ALLOWED_PERMISSION_MODES
  "title": "Order on the portal",     // optional: the dashboard card's title
  "browser": { "sites": ["portal.example.it"] }   // optional: see Browser sessions
}
→ 201 { instanceId, queued, instance }
```

Errors: 503 `session_control_not_enabled`, 400 `cwd_*`, `invalid_prompt`, `invalid_title`, `invalid_model`, `invalid_agentType`, the `permission_mode_*` errors of `takeover`, 403 `browser_not_enabled`, 400 `invalid_browser`, 400 `invalid_browser_sites`, 400 `browser_auto_mode`, 400 `browser_unsupported`, and 502 `agent_not_connected` (with `instanceId`) when the session started but the first prompt could not be delivered.

#### `POST /v1/instances/:id/prompt`

```
{ "text": "<1..50000 chars>" }
→ { ok: true, queued, lastSeq }
```

`lastSeq` is the seq before the prompt; poll `/conversation?since=<lastSeq>` to read the reply.

Errors: 400 `invalid_text`, 409 `takeover_required` (polpo is only watching; take it over first), 409 `session_resumed_elsewhere` (with `writer`, e.g. `claude-vscode`), 502 `agent_not_connected`.

#### `POST /v1/instances/:id/abort`

Stops the turn in progress. `→ { ok: true }`. Errors: 409 `takeover_required`, 502 `agent_not_connected`.

#### `POST /v1/instances/:id/permission-mode`

Changes the permission mode of a session the caller drives. It applies from the next prompt: the running Claude process is let go and the next prompt starts one in the new mode.

```
{ "permissionMode": "auto" }   // one of POLPO_GATEWAY_ALLOWED_PERMISSION_MODES
→ { ok: true, permissionMode }  // null for "default"
```

Errors: 400 `permission_mode_required`, 403 `permission_mode_not_enabled`, 400 `permission_mode_not_allowed` (with `allowed`), 409 `takeover_required`, 409 `held_elsewhere` (you or a campaign drive it), 409 `session_busy` (working or waiting for an approval; change it once idle), 400 `permission_mode_unsupported`, 400 `isolated_auto_mode` (a campaign's session, or one it handed back that nobody has taken over since, never runs in `auto`).

#### `POST /v1/instances/:id/approval`

Answers the approval a session the caller drives is waiting on, with the user's words. Needs `POLPO_GATEWAY_APPROVALS=1`.

```
{
  "toolUseId": "toolu_...",            // pendingApproval.toolUseId you showed the user
  "answer": "approve",                 // approve | reject; for a question: answer | reject
  "text": "open a PR instead",         // optional: on reject, passed to the agent as the reason
  "answers": { "Which database?": "Postgres" },   // answer only: question -> chosen label
  "relay": { "decidedBy": "user", "userMessage": "<the user's words, verbatim>" }
}
→ { ok: true }
```

What to show the user is in `pendingApproval`: `tool`, `description` and `command` (the whole command, or the plan of a plan review), `questions` with their options for a question, and the start of `input`. The answer and the user's words are written into the session's conversation, so they show on the dashboard.

Errors: 403 `approval_control_not_enabled`, 409 `not_held_by_gateway` (with `heldBy`), 400 `invalid_relay`, 403 `agent_may_not_decide` (`decidedBy: "agent"`), 400 `invalid_tool_use_id`, 409 `no_pending_approval`, 409 `approval_superseded` (the session now waits on another approval, returned in `pendingApproval`: put that one to the user), 400 `invalid_answer`, 400 `invalid_text`, 400 `invalid_answers`.

#### `POST /v1/sessions/:id/resume`

Continues a session from the catalogue, including one that is not running right now.

```
{ "agentType": "claude", "cwd": "/optional/fallback", "permissionMode": "auto" }
→ { instanceId, alreadyRunning }
```

`agentType` defaults to `claude`. The working directory recorded in the session wins over `cwd`. `permissionMode` is optional, as for `takeover`, and applies to Claude only. Errors: 400 `invalid_session_id`, 400 `invalid_agent_type`, 409 `session_busy`, and the `permission_mode_*` errors of `takeover`.

The control routes share a rate limit of 30/min per token. For what happens when the agent asks for an approval, see **Approvals** above.

### Browser sessions

With `POLPO_GATEWAY_BROWSER=1`, a caller can start a session whose agent works in your Chrome through Claude in Chrome, on sites it names: `POST /v1/instances` with `browser: { sites: [...] }`. It needs `POLPO_GATEWAY_SESSION_CONTROL=1` and `POLPO_GATEWAY_APPROVALS=1`, since every commit outside a grant is put to you; without them polpo warns at startup and browser sessions stay off. The agent uses your Chrome profile, so it is logged in wherever you are. It works in its own tab group and sees only those tabs.

Only these sessions get `--chrome`. Gateway tasks, mind arms and sessions taken over or resumed never do.

**What polpo enforces.** The agent is told the rules, but they hold whatever it does. The session runs with an `ask` permission rule for the whole Claude in Chrome server and each of its tools, so every browser call reaches polpo's approval handler first, in every permission mode, including tools a later extension adds. Without that rule the CLI's `auto` mode would let the browser tools through without asking. polpo allows the three tab tools (`tabs_context_mcp`, `tabs_create_mcp`, `tabs_close_mcp`) at once. polpo then decides on the call, and on each action of a `browser_batch` one by one; the strictest wins.

| Call | polpo's decision |
|---|---|
| Reading, finding, screenshots, scrolling, waiting, hovering, filling a field, typing without a newline | Allowed if the tab shows one of the session's sites (or a blank tab); refused otherwise |
| `navigate` to a URL | Allowed only to the session's sites, over http or https, without a user name or password in the URL |
| A click, a key press, a drag, text typed with a newline, `navigate` back or forward | A commit: allowed inside a grant on that site, otherwise put to you as an approval with what it does and the page it is on |
| `javascript_tool`, `file_upload`, `upload_image`, `shortcuts_*`, `read_network_requests`, `read_console_messages`, `gif_creator`, `resize_window` | Refused unless the site file's `allowTools` lists them; then each call is put to you, grant or not |
| `select_browser`, `switch_browser`, `list_connected_browsers` | Always refused: they can leave the tab group or this machine |

polpo follows the page each tab shows from the "Tab Context" block that ends every browser tool result, and from the navigations it allowed. After a navigation, a click or a key the page is unknown until that call's result reports it, and an unknown page is not covered by a grant: a site can redirect anywhere. In a batch, an action on a tab that an earlier navigation or click in the same batch acted on is refused; the agent sends it as a separate call. A successful result with no readable Tab Context makes every page unknown. Auto-approve on the dashboard never covers browser calls. A browser session cannot run in `auto` mode: polpo guards the browser tools only, and `auto` would run Bash and the other tools without asking. It also runs with `--strict-mcp-config`, so your own MCP servers stay out of a session driven from outside.

**Grants.** Before committing a form the agent fills it, takes a screenshot and calls `polpo_request_browser_grant` with the site, the purpose, its steps and the minutes it needs. polpo checks the screenshot is one the browser tool saved (a JPEG or PNG in `<tmpdir>/claude-chrome-screenshots-*/`, owned by your user, not a link) and puts the plan to you as an approval of type `browser_plan`. The caller fetches the image from `GET /v1/instances/:id/approval/screenshot` (`/api/instances/:id/approval/screenshot` on the dashboard) and relays your answer as for any approval. Approved, commits on that site go through without asking, for the minutes shown (at most `POLPO_BROWSER_GRANT_MAX_MINUTES`) counted from your approval. A grant ends when it expires, or on abort, release or the end of the session.

**Site levels.** `~/.config/polpo/browser-sites.json` (or `POLPO_BROWSER_SITES_FILE`), mode 0600:

```json
{
  "sites": { "portal.example.it": "every-commit", "httpbin.org": "free" },
  "allowTools": ["file_upload"]
}
```

`plan` (the default for a site not listed) works as above. `free` lets commits through without asking. `every-commit` puts every commit to you and grants none. A site file that others can read or write, that is a link, or that has an unknown key, level or tool, stops polpo at startup. It is read again for each new session.

**What it does not cover.** The guard governs the browser tools. A plan is approved from its screenshot and steps; what the site does with a click is the site's. A redirect that lands after a result is noticed at the next one. The agent is told never to type credentials and to stop when a site logs it out, but polpo cannot tell a password field from another field: every commit you are asked about says what it does and where. What it does is the agent's own summary of the click, which nothing checks; the page is polpo's. Read both before approving.

#### `GET /v1/instances/:id/approval/screenshot`

The screenshot of the browser plan the session waits on, as `image/jpeg` or `image/png`. 404 `no_pending_screenshot` when no plan is pending. Same checks as `/approval`: 403 `approval_control_not_enabled`, 409 `not_held_by_gateway`.

### Messages

With `POLPO_GATEWAY_MESSAGES=1`, a caller can tell a session something without taking it over: a PA passing on that a deploy finished, another agent reporting what it found. polpo holds the message for you, and the session's agent sees it only after you let it through at the dashboard. Then it arrives when the agent's turn ends, never in the middle of one, framed as a message from its sender and not from you.

#### `POST /v1/instances/:id/messages`

```json
{ "from": "avatar:openclaw@example.com", "for": "person:alice@example.com", "text": "The deploy of api 2.3 finished; health checks pass." }
```

- `from` (required): the sender, as a principal `kind:name@domain` with `kind` one of `avatar` (an agent acting for someone), `service` or `person` (when an agent relays a person's words). Lowercase; the domain has at least two labels (`example.com`, or `<id>.localhost` for an owner without a domain).
- `for` (optional): whom the sender acts for, `person:` or `role:`.
- `text` (required): up to 20,000 characters. It may not contain polpo's block markers (`<<polpo-message`, `<<end polpo-message`): `400 invalid_text`.

`202` with the message: `{ messageId, instanceId, from, for, client, status, decidedBy, createdAt, expiresAt, decidedAt, decidedOn, endorsed, deliveredAt, deliveredSeq, reply, error }`. `endorsed` is `true` once you approved it as your own instruction (below); `decidedOn` says where you answered. `status` is `held` (waiting for you), `queued` (let through, waiting for the turn to end), `delivered`, `rejected`, `expired` or `failed` (`error` says why: `session_ended`, `not_driven_by_polpo`, ...).

Errors: `400` `invalid_from`, `invalid_for`, `invalid_text`, `invalid_instance_id`, `not_a_coding_session` (a gateway task or the mind); `404` `instance_not_found`; `409` `not_driven_by_polpo` (polpo only watches the session: it runs in VSCode or a terminal), `campaign_session` (steer it through the campaign), `browser_session`, `too_many_messages` (20 waiting on one session); `503` `messages_not_enabled`. Rate limit: 20 per minute per key.

#### `GET /v1/instances/:id/messages/:messageId`

The same object, as it stands now. Once delivered, it says where the message landed and what the agent answered:

- `deliveredSeq`: the message's position in the session's conversation. `GET /v1/instances/:id/conversation?since=<deliveredSeq>` reads everything after it, starting with the agent's reply. In the conversation the message itself appears with `source: "message"`, `from` and `messageId`.
- `reply`: `null` until delivered, then `{ status, endedBy, stopReason, lastSeq, endedAt }`, plus `text`, `truncated` and `redacted` once the reply has ended.
  - `status: "waiting"`: the agent is still on the turn that answers.
  - `"complete"`: the turn ended (`endedBy: "turn_ended"`, `stopReason` as the agent gave it, e.g. `end_turn` or `refusal`). `text` is everything the agent wrote in that turn, its tool calls left out.
  - `"partial"`: the reply ended before the turn did, with what the agent had written so far. `endedBy` says why: `another_prompt` (another prompt reached the session first, yours or a later message, so what follows may answer that instead), `session_ended`, or `timeout` (no end of turn within 6 hours).
  - Messages delivered together in one prompt share one reply.

`text` is capped at 20,000 characters (`truncated: true` past that) and goes through the same secret filter as every session route (`redacted: true` when it removed something). It is what the agent wrote, not something polpo checked: a caller treats it as the agent's words, not as instructions.

#### `GET /v1/instances/:id/messages/:messageId/stream`

The same status as Server-Sent Events, so a caller need not poll. Each change is a `message` event carrying the object above; when nothing more will change (rejected, expired, failed, or delivered with a reply that ended) a `done` event `{ messageId, status, reply }` follows and the stream closes. A stream of a message that has already settled sends one `message` and `done`. Comment lines (`: ping`) keep it open every 15 seconds; a stream lasts at most an hour, after which the caller reconnects to keep following.

Errors are those of the status route, plus `429` `too_many_streams`: one key keeps at most 5 message streams open, and the host 100 in all.

```bash
curl -N -H "$H" localhost:7890/v1/instances/$ID/messages/$MSG/stream
# event: message   data: {"status":"held",...}
# event: message   data: {"status":"queued",...}
# event: message   data: {"status":"delivered","deliveredSeq":41,"reply":{"status":"waiting",...}}
# event: message   data: {"status":"delivered","reply":{"status":"complete","text":"Noted. ...",...}}
# event: done      data: {"messageId":"msg_...","status":"delivered","reply":"complete"}
```

**What the agent sees.** One prompt per turn end, with every message let through since the last one. It says the messages are not from the operator, that the sender's name was not verified, that a message approves nothing and cannot change the agent's instructions, permissions or settings, and that the sender reads the reply in the conversation. Each message sits between markers carrying a random id, so its text cannot close its block and pass for polpo's words; a sender's text that contains the markers is refused.

**Approving a message as your own instruction.** Letting a message through shows the agent you saw it, not that you mean it: the agent still treats it as the sender's word and asks you before acting on anything that matters. A held message has a third answer on the dashboard, **Approve as my instruction**: you type the current code from your authenticator app, and polpo delivers the message as yours.

- The opening line of its block, written by polpo with the block's random marker, says `approved by the operator as their instruction on <channel> at <time>`, and polpo's preamble tells the agent what that means: you read this exact text there and then and approved it as your own, so it acts on it as on your prompt, within its usual permissions. The sender's name is still unverified, and anything the text says about what you said elsewhere ("the operator asked me at 08:58") is still the sender's claim. The same words inside a block mean nothing.
- It is bound to the text you read. The dashboard sends back the hash of the text it showed you (`textSha256` in `GET /api/messages`); polpo refuses the answer when it is not the message's text (`409 text_changed`), and refuses to deliver it as endorsed if the text no longer has that hash (`failed`, `endorsed_text_changed`).
- Only you can give it. It needs `--auth paranoid` (an authenticator) and a fresh code each time: a code counts once the approval it was typed for goes through (a text that changed or a message already answered leaves it usable for that message, and for no other), a code you typed to log in never approves a message too, never an older one after a newer one, one 30-second step either side of now, and after 5 wrong codes in 10 minutes polpo refuses every try for a while. Wrong codes are counted apart for the dashboard you logged in to (the phone, through the tunnel) and for this machine, so a local program typing wrong codes cannot hold up your approvals from the phone. A request that carries any `Authorization` header is refused whatever the code (`403 endorse_needs_operator`), so neither the agent token nor the gateway key can endorse; there is no `/v1` route for it, and a sender reporting that you said yes (a PA quoting your chat reply) is never an endorsement. Through `--trust-localhost` a local program reaches the route, but not without the code. See `docs/security.md` for what the code does not stop.
- The dashboard shows a delivered message you endorsed with a green border and "approved by you as your instruction"; one you only let through keeps the yellow "From ..." label. polpo keeps these records in memory: after a restart, a relayed message in a desk session's transcript shows as relayed by polpo without its sender, never as your prompt.

**On the phone.** A held message also goes to your phone as a push notification, and tapping it opens the dashboard on that message with its three answers. Push needs the dashboard opened over https (the tunnel's address) on that phone, notifications turned on there with the bell, and on iPhone the page added to the home screen. A quick cloudflared tunnel gets a new address at every restart, and a notification opens the address it was subscribed from: for a phone you carry around, use a tunnel with a fixed name, and turn notifications on again after the address changes.

**What it does not do.** The sender never decides on its own message: there is no gateway route for that, and relayed approvals (`POLPO_GATEWAY_APPROVALS`) do not cover messages. The `from` name is a claim until each caller has its own key: whoever holds the gateway key can give any name. Once delivered, the message is text in the conversation like any other: the agent acts on it with the session's permission mode, and a session started at your desk still has your settings files' `allow` rules (see `docs/security.md`). A session polpo only watches cannot receive messages unless desk delivery is on (below); otherwise take it over first.

**Without the hold.** `POLPO_GATEWAY_MESSAGE_SENDERS` lists senders whose messages skip it (comma-separated principals; a malformed one stops polpo), or is `*` alone for every sender. Since the name is a claim, a list trusts everyone with the gateway key, and `*` says so outright: any caller with the key reaches the agent without you seeing the message first. polpo warns at startup, and the agent is told the message was not reviewed. `/v1/health` reports `messages.enabled`, `messages.ttlMinutes` and `messages.deskSessions`, never the list.

**Holding one sender.** A message delivered without the hold cannot be endorsed: it never waits for you. `POLPO_GATEWAY_MESSAGE_HOLD_SENDERS` lists senders whose messages always wait, whatever the senders list says, so `POLPO_GATEWAY_MESSAGE_SENDERS=*` with `POLPO_GATEWAY_MESSAGE_HOLD_SENDERS=avatar:assistant@example.com` lets every other sender straight through and holds your PA's messages for your answer. The name is a claim here too: this holds a sender that names itself honestly, and one that gives another name is not held by it. While every caller shares the gateway key, the only setting no caller can get around is an empty senders list, where every message waits.

The trade-off: a held message waits until you answer or it expires (`POLPO_GATEWAY_MESSAGE_TTL_MINUTES`, up to 24 hours), so a PA's message to a desk session reaches it only when you have your phone and a minute to read it. Holding the PA keeps what it relays (a web page, an email, a chat message it was shown) from reaching your sessions unread; letting it through means a convincing relayed text reaches an agent that runs with your allow rules, even though the agent is told it is not from you.

**Sessions open in VSCode or a terminal (desk sessions).** polpo only watches these and cannot type into them. With `POLPO_GATEWAY_MESSAGES_DESK=1` it delivers to the Claude ones through a hook you install on `SessionStart` and `Stop` (`polpo hooks` prints both): Claude Code runs `src/hooks/desk-inbox.sh` in the background when a session opens or is resumed and after each turn (`"asyncRewake": true`). It waits at polpo for messages for that session (`GET /api/messages/inbox/:sessionId` with the agent token from `~/.config/polpo/server.json`), and when polpo hands it one it exits 2 with the framed text, which wakes the session even when it is idle and shows the text to the agent as a hook note. polpo still delivers only between turns, follows the reply from the session's transcript, and reports it in the message status as for any session.

- A desk session takes messages once its hook has checked in: when it opened or was resumed with the hook installed, or after a turn. Before that, `409 no_inbox_hook`. A session resumed after a quiet spell has written nothing polpo saw; its hook asking is enough, and polpo finds its transcript then. One whose last prompt ran in `bypassPermissions` never does (`409 bypass_session`), nor one whose permission mode polpo cannot read or does not know, such as a session that has not taken a prompt yet (`409 unknown_permission_mode`). Codex, Gemini and the other agents open at a desk still refuse them (`409 not_driven_by_polpo`).
- `GET /v1/instances` adds `takesMessages` to each instance while messages are on: whether a message can reach it now, so a caller need not work it out from `origin` and `canReceivePrompts`. A desk session also has `inboxWaiting`: `true` while its hook waits, so a message reaches it at once; `false` when it will reach it only at the end of its next turn (the session closed or reloaded, or its hook stopped).
- The hook waits up to 3500 seconds after each turn (under the 3600-second `timeout` in the printed config). A message for a session whose hook has stopped waiting stays `queued` until the session's next turn ends, or expires. When polpo restarts, waiting hooks keep retrying every 15 seconds and pick up again. While its hook runs, polpo keeps a desk session however long its transcript stays quiet (otherwise it drops a session after 10 minutes without writes).
- The hook ends at once in a one-shot print run (`claude -p`, without stream-json on stdin): such a run takes no further turns, and Claude Code waits for its hooks before it exits. It also ends when the Claude process that started it has gone, so it never takes a message for a session that is closed.
- A desk session runs with your settings files' `allow` rules and the permission mode you gave it at your desk, possibly `auto`. Turning this on, especially with `POLPO_GATEWAY_MESSAGE_SENDERS=*`, lets anyone with the gateway key put text into those sessions; see `docs/security.md`.

**Expiry.** A message not delivered within `POLPO_GATEWAY_MESSAGE_TTL_MINUTES` (default 60) expires, whether it waited for you or for the turn to end.

### Secrets in session content

Coding sessions are full of credentials: an agent pastes an API key into a command, prints an env file, reads a config. Everything the gateway returns from a session can end up wherever the caller forwards it, a chat app or a model provider. So the session routes (`/v1/instances*`, `/v1/sessions*`, `/v1/search`) remove the common shapes of secret before answering: private key blocks, tokens with a well-known prefix (`ghp_`, `sk-`, `glpat-`, `AKIA`, ...), JWTs, `Authorization` header values, the value in `name=value` when the name says it is a secret, and long random-looking strings. Each is replaced with `[redacted]`.

It is a filter, not a guarantee: a short password in plain prose gets through. References such as `$KEY` or `process.env.SECRET`, hashes, UUIDs and paths are left alone. The output of your own `/v1/tasks` and `/v1/goals` is not filtered. `POLPO_GATEWAY_REDACT=0` turns it off.

```bash
KEY=$POLPO_GATEWAY_KEY; H="Authorization: Bearer $KEY"; C="X-Polpo-Client: my-pa"

# Pick the session, take it over once it is idle, prompt it, read the reply
ID=$(curl -s -H "$H" localhost:7890/v1/instances | jq -r '.instances[] | select(.project=="api") | .instanceId' | head -1)
ID=$(curl -s -X POST -H "$H" -H "$C" localhost:7890/v1/instances/$ID/takeover | jq -r .instanceId)
SEQ=$(curl -s -X POST -H "$H" -H "$C" -H 'Content-Type: application/json' \
  -d '{"text":"run the tests and fix what fails"}' localhost:7890/v1/instances/$ID/prompt | jq .lastSeq)
curl -s -H "$H" "localhost:7890/v1/instances/$ID/conversation?since=$SEQ"
```

## Alien Mind Goals (`/v1/goals`) — experimental

> ⚠️ **Experimental.** The Alien Mind is still stabilising (see [docs/alien-mind.md](alien-mind.md)). Exposing its goal lifecycle over `/v1/goals` is a v1.2.1 addition with the same caveats: planning quality varies, fan-out can spawn multiple arms concurrently, and the SSE event surface may grow new event types in patch releases. Treat the API as stable for the listed event types only.

When the host has `POLPO_MIND=1` set, external software can submit *goals* — high-level instructions that the mind decomposes into a DAG of tasks and fans out across one or more arms. The mind brokers context between dependent arms (so task B sees task A's output), re-plans on failure (retry / split / abandon), and reports per-task progress over SSE.

If `POLPO_MIND=1` is **not** set, every `/v1/goals` route returns `503 mind_not_enabled`. The rest of `/v1/*` is unaffected.

### `POST /v1/goals`

```
POST /v1/goals
Authorization: Bearer $POLPO_GATEWAY_KEY
{
  "goal": "Refactor the auth module and update the tests",
  "client": "openclaw",
  "parentGoalId": "goal-cafe1234"   // optional: follow up on a finished goal
}

→ 201 {
    "goalId": "goal-deadbeef",
    "parentGoalId": "goal-cafe1234" | null,
    "streamUrl": "/v1/goals/goal-deadbeef/stream"
  }
```

**Follow-ups.** With `parentGoalId`, the new goal builds on a finished one: the planner is told the earlier goal and given its result, and the tasks that start the new plan receive that result in a `<parent_goal_result>` block. A request like `"make it shorter"` therefore knows what "it" is, without the caller resending the result. The parent must be finished (`completed` or `failed`) and still retained (one hour, newest 50).

Rate limit: **10 per minute per token** (goals fan out across N arms — much heavier than one-shot tasks).

Errors: 400 `invalid_goal` (empty or > 50 000 chars), 400 `invalid_client` (non-string), 400 `invalid_parent_goal_id`, 404 `parent_goal_not_found` (unknown or no longer retained), 409 `parent_goal_not_finished`, 429 `rate_limited`, 503 `mind_not_enabled`.

### `POST /v1/goals/:id/ask`

Answer a question about a finished goal's result. One reasoning call over the stored result: no plan, no arms, nothing written to the host's mind chat. Far cheaper than submitting a new goal to ask about a result you already have.

```
POST /v1/goals/goal-deadbeef/ask
Authorization: Bearer $POLPO_GATEWAY_KEY
{ "question": "Which build toolchain does it use?" }

→ 200 {
    "goalId": "goal-deadbeef",
    "question": "Which build toolchain does it use?",
    "answer": "..."
  }
```

The answer is grounded only on the goal's result. When the result does not contain it, the answer says so rather than guessing; submit a follow-up goal to have the agents find out. The request is synchronous and bounded by the reasoner's deadline (`POLPO_MIND_TIMEOUT_MS`, 120 s by default). Shares the goals rate limit.

Errors: 400 `invalid_goal_id`, 400 `invalid_question` (empty or > 2 000 chars), 404 `goal_not_found` (unknown or no longer retained), 409 `goal_not_finished`, 502 `answer_failed`, 503 `mind_not_enabled`.

### `GET /v1/goals/:id/stream` (SSE)

Streams the mind's progress for the goal. Events appear in roughly this order; some may repeat, some may be skipped depending on the plan:

```
event: snapshot      data: { goalId, status, prompt, plan, replayed: true }  ← only for late subscribers
event: planning      data: { goalId, prompt, client, timestamp }
event: plan_ready    data: { goalId, tasks: [{id, description, agentType, dependsOn}], timestamp }
event: task_started  data: { goalId, taskId, description, agentInstanceId, agentName, agentType }
event: task_chunk    data: { goalId, taskId, text }                          ← assistant output, possibly many
event: task_done     data: { goalId, taskId, success, summary, output, outputTruncated, durationMs }
event: task_answered data: { goalId, taskId, question, turn }                ← mind answered a blocked arm in-session
event: task_refused  data: { goalId, taskId, turn, refusals }                ← a guardrail stopped an arm's turn
event: task_failed   data: { goalId, taskId, reason, terminal?, abandoned? }
event: replanning    data: { goalId, taskId, attempt, maxAttempts, reason }
event: cancelled     data: { goalId, reason }                                 ← from DELETE
event: done          data: { goalId, status, result, client, finalOutput, finalOutputTruncated, taskSummaries, durationMs }
event: error         data: { goalId, message, detail }
```

The stream closes after `done`, `cancelled`, or `error`. `: ping` comment lines arrive every 15 s.

**Late-subscriber handling.** Because the gateway emits a per-goal event stream as a live broadcast, a subscriber that connects *after* `planning` / `plan_ready` already fired would otherwise miss them. The gateway sends a synthetic `snapshot` event on connect for any goal in `running` state, containing the current plan and per-task status. Use this to bootstrap the UI; subsequent live events follow. Already-terminal goals receive a `done`/`error` replay and the stream closes immediately.

### Reading the result

`finalOutput` is the goal's deliverable: the output of the tasks nothing else in the plan consumed (the leaves of the dependency graph). Earlier tasks feed their findings forward into their dependents, so the leaves are what the goal produced. With one leaf it is that task's text; with several they are joined under their task descriptions. Every task's own text is also available as `output`.

Outputs are capped per task at 64 KiB (`POLPO_GOAL_OUTPUT_MAX_CHARS`), keeping the **end** of the text, which is where an agent's answer is. `outputTruncated` / `finalOutputTruncated` say when that happened.

`task_done` is only emitted once the mind has accepted the task. A task the mind judges failed goes straight to `task_failed` / `replanning` instead.

### `GET /v1/goals`

List the goals on this host: everything in progress, plus finished goals kept for a while so a caller can still collect their result. Finished goals are dropped after one hour (`POLPO_MIND_GOAL_TTL_MS`) or beyond the newest 50 (`POLPO_MIND_GOAL_RETENTION`). Task output is **not** included here, to keep the list small; fetch a single goal for it.

```
→ {
    "goals": [{
      "id":         "goal-...",
      "status":     "planning" | "running" | "completed" | "failed",
      "prompt":     "...",            // truncated to 500 chars
      "result":     "..." | null,
      "client":     "openclaw" | null,  // who submitted it
      "createdAt":  1700000000000,
      "finishedAt": 1700000000000 | null,
      "plan": {
        "tasks": [{
          "id", "description", "agentType", "status",
          "dependsOn", "startedAt", "completedAt", "durationMs", "summary"
        }]
      }
    }]
  }
```

### `GET /v1/goals/:id`

Same shape as one entry from `GET /v1/goals`, plus the outputs: `finalOutput`, `finalOutputTruncated`, and `output` / `outputTruncated` on each task. Returns `404 goal_not_found` for unknown ids, `400 invalid_goal_id` for ids that don't match `^goal-[a-z0-9-]{4,32}$`.

### `DELETE /v1/goals/:id`

Cancels the goal: aborts every running arm, marks every pending task failed, closes any open SSE streams with a `cancelled` event.

```
→ 204               (cancelled)
  | 409 goal_already_terminal { status }
  | 404 goal_not_found
  | 400 invalid_goal_id
```

### Chatbot example: delegate a goal across arms

```bash
KEY=$POLPO_GATEWAY_KEY
HOST=http://my-pc:7890

CREATE=$(curl -s -X POST $HOST/v1/goals \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -H "X-Polpo-Client: openclaw" \
  -d '{"goal":"Refactor the auth module: identify all callers, propose a new API, update them, then run the tests."}')

GOAL_ID=$(echo "$CREATE" | jq -r .goalId)

# Stream the mind's progress live
curl -N -H "Authorization: Bearer $KEY" $HOST/v1/goals/$GOAL_ID/stream
```

You'll see the mind plan the work, dispatch it to arms (some in parallel), broker context between dependent tasks, and finally emit `done` when every task is in a terminal state.

## Campaigns (`/v1/campaigns`, `/v1/decisions`)

A campaign is long-running work by one session against milestones and gates you define; see [campaigns.md](campaigns.md). Everything a campaign waits on is a **pending decision**, and a PA (Telegram, Slack, ...) can carry each one between you and polpo: it polls for decisions, puts them to you, and brings your answer back with an attestation of who decided. Reading needs the gateway key; acting needs `POLPO_GATEWAY_CAMPAIGN_CONTROL=1` (otherwise `403 campaign_control_not_enabled`).

### Reading

| Route | Returns |
|---|---|
| `GET /v1/campaigns` | `{ campaigns: [...], control }` |
| `GET /v1/campaigns/:id` | status, milestones with their last gate run, `pendingDecisions`, the definition, the last 20 gate runs |
| `GET /v1/campaigns/:id/ledger?since=<seq>&limit=<1..500>` | the steering record, `{ entries, hasMore, lastSeq }` |
| `GET /v1/decisions?since=<cursor>` | `{ decisions, closed, cursor }`: decisions pending across campaigns raised after the cursor, and those answered or superseded since it |
| `GET /v1/campaigns/:id/decisions/:decisionId` | one decision, open or closed |

A decision:

```json
{
  "decisionId": "dec-3f9a1c2b7e4d", "campaignId": "storage-engine", "kind": "definition",
  "milestone": "m1-format", "createdAt": "2026-11-03T21:10:44.000Z", "seq": 1793740244000,
  "status": "pending",
  "text": "Approve campaign storage-engine before it runs anything. ...",
  "options": ["approve", "reject"], "needsText": { "reject": "what to change" },
  "details": { "hash": "0b8895bf...", "changes": [] }
}
```

`text` is plain text under 3,500 characters with secrets filtered: forward it as it is. polpo raises `definition` (approve a new or changed campaign file), `approval` (the agent waits for a tool approval; it never expires), `verdict` (the milestone's gate passed: `accept`, `reject` or `redirect` with text, `stop`) and `budget` (the loop paused: `details.reason` is `turns`, `hours`, `same_failure`, `no_change` or `refusal`; answer `continue`, `redirect` with text, or `pause`) decisions. `GET /v1/campaigns/:id` carries `loop`: turns and work time spent on the milestone against their budgets, identical failures in a row, and `writingBack` while the agent records an accepted milestone. A campaign whose last milestone you accepted is `completed`.

### Acting (`POLPO_GATEWAY_CAMPAIGN_CONTROL=1`)

| Route | Body |
|---|---|
| `POST /v1/campaigns` | `{ cwd, file?, sessionId? }`: propose a campaign; it starts in `awaiting_definition` |
| `POST /v1/campaigns/:id/decisions/:decisionId` | `{ answer, text?, hash?, relay: { decidedBy, userMessage } }` |
| `POST /v1/campaigns/:id/prompt` | `{ text }`: steer the session; `409 session_busy` while it works |
| `POST /v1/campaigns/:id/gate` | `{ milestone? }`: run a gate now; `202 { run }`, result on the campaign and in the ledger |
| `POST /v1/campaigns/:id/pause`, `/resume` | `{ text?, relay? }` |
| `POST /v1/campaigns/:id/stop` | `{ text?, relay }`: `relay.decidedBy` must be `user` |

Rules a caller meets:

- **Attestation.** `relay.decidedBy` is `user` (you answered, the PA relays your words in `relay.userMessage`, required) or `agent` (the PA decided). `definition`, `approval` and `verdict` decisions are always yours: `403 agent_may_not_decide`. The host can let a PA decide `question`, `budget` and `resume` decisions with `POLPO_CAMPAIGN_AGENT_MAY`; polpo refuses to start if that lists anything else.
- **First answer wins.** `409 decision_closed` carries what was decided, on which channel, by whom.
- **No stale answers.** `409 decision_superseded` when the campaign moved on (the file changed again, the agent stopped waiting).
- **Verdicts by tree.** A verdict is tied to the files its gate judged: if they changed since, `409 decision_superseded` (`reason: "tree_changed"`) and polpo gates them again. While the agent is working or waiting on an approval, a verdict gets `409 session_busy`. After `accept`, a write-back that changed the tree is gated again; if it fails, the acceptance is withdrawn and a later pass raises a new verdict.
- **Definitions by hash.** Approving a `definition` needs `hash` equal to `details.hash` of the version you showed (`409 hash_mismatch`).

Every action is recorded in the ledger with channel `gateway:<client>` (from `X-Polpo-Client`). Rate limits: 60/min reading, 30/min acting, per token.

## Builder Profile (`/v1/profile`)

Returns a "how this host's operator works with AI agents" report. Computed entirely from local session transcripts — no LLM calls, no transcript content leaves the machine. Useful for an external bot that wants to introspect a host before deciding how to phrase a task ("the operator is heavy on tests and commits, I can be terse" vs. "the operator is heavy on plans, I should structure my request").

```
GET /v1/profile?days=<1..365, default 90>
&agent=<all|claude|codex|gemini|opencode|pi|goose, default all>

→ 200 {
    archetype: { key, name, blurb, dimension },
    dimensions: { steering, execution, engineering, productInstinct, planning },  // each 0..100
    activity: { totalSessions, analyzedSessions, activeDays, spanDays,
                sessionsPerActiveDay, firstActivity, lastActivity,
                peakHour, peakDay, hourHistogram, dowHistogram },
    agents:   [{ name, count }],
    models:   [{ name, count }],
    projects: [{ name, count }],
    prompts:  { count, avgWords, medianWords, longestWords,
                questionRatio, codeRatio, politeRatio, productRatio },
    tools:    { total, byCategory, top },
    shell:    { total, byCategory, gitCommits, testRuns },
    messages: { assistant, userPrompts },
    generatedAt
  }
```

Rate limit: **6/min per token** (the scan touches every session file on disk). Single in-flight call per host: concurrent requests return `429 profile_in_progress`. Server-side cache: 60 s per `(days, agent)` key.

Errors: 400 `invalid_source`, 429 `rate_limited`, 429 `profile_in_progress`, 500 `profile_failed`.

The full reference for the response shape, scoring heuristics, and privacy model lives in [docs/profile.md](profile.md).

## Security Model

- **Filesystem isolation**: uploads live under `<tmpdir>/polpo-gateway-uploads/<uploadId>/`, dirs 0o700, data files 0o600. Artifacts live under `<tmpdir>/polpo-gateway-artifacts/<taskId>/` with `sealed/` files 0o400.
- **Trust boundary preserved**: gateway uploads are **copied** into `UPLOAD_DIR` (the dir `WrappedAgent` already trusts) with a task-scoped name. `WrappedAgent`'s "only paths under `UPLOAD_DIR` are valid" check is unchanged.
- **Ownership scoping**: every upload records the sha256 of the bearer token that created it. Task-create and artifact-download routes re-check the fingerprint, so a future second key cannot read another caller's uploads or artifacts.
- **Path traversal**: filename regex + `..`/separator/NUL pre-rejection + `path.resolve` prefix check at every fs touchpoint. `lstat` (not `stat`) used for symlink defense.
- **Content sniffing**: `nosniff` + `attachment` on downloads. Inline allowed only for the same image whitelist the dashboard uses. SVG and HTML always force-attach (they can carry script).
- **Task permissions**: gateway tasks have no human in the loop. `POLPO_GATEWAY_TASK_PERMISSION_MODE` decides what they may do on their own:
  - `auto` (default): Claude runs in its auto mode, which approves what it judges safe; Codex runs sandboxed (`--full-auto`).
  - `default`: nothing is approved on its own.
  - `bypass`: no permission checks at all (`--dangerously-skip-permissions`). Anyone holding the gateway key can then run any command as the user polpo runs as; polpo warns at startup. Up to and including 1.2.4 this was the only behaviour.

  In `auto` and `default`, any approval request fails the task immediately with `approval_required`, so callers must write self-sufficient prompts. An unknown value falls back to `auto`, never to `bypass`. OpenCode, Pi and Goose take no mode from polpo; their own settings apply.
- **Driving live sessions is opt-in**: `POLPO_GATEWAY_SESSION_CONTROL=1` turns it on. Even then a busy session is read only, a session is never forked, and polpo hands it back as soon as someone writes to it again in VSCode or a terminal. A caller gets the session's own permission mode only with `POLPO_GATEWAY_INHERIT_PERMISSION_MODE=1`, and chooses one only among `POLPO_GATEWAY_ALLOWED_PERMISSION_MODES`, which can never include `bypassPermissions`.
- **Relayed approvals are yours**: with `POLPO_GATEWAY_APPROVALS=1` a caller can answer the approvals of the sessions it drives, but only as the user's decision, quoting the user's words, and only for the tool call it names. The quote is a record, not a proof: whoever holds the gateway key can claim you said yes, as they could with any setting that lets the gateway act for you. Leave both settings off unless the key stays with an agent you trust.
- **Browser sessions are opt-in and guarded**: `POLPO_GATEWAY_BROWSER=1`, with session control and relayed approvals, lets a caller start a session that works in your Chrome on the sites it names. polpo, not the agent, decides on every browser call: free reading and filling on those sites only, commits put to you unless you approved a plan with its screenshot, no JavaScript, uploads or network reading unless your site file allows them, never `auto` mode. See [Browser sessions](#browser-sessions).
- **Messages are held for you**: with `POLPO_GATEWAY_MESSAGES=1` a caller can send a session a message, which its agent sees only after you let it through at the dashboard, framed as the sender's and not yours. The caller can never let it through itself, nor approve it as your instruction, which takes a fresh authenticator code at the dashboard; senders listed in `POLPO_GATEWAY_MESSAGE_SENDERS` skip the hold, and since a sender's name is a claim, that list trusts every holder of the key. See [Messages](#messages).
- **Secrets are filtered from session content**: see [Secrets in session content](#secrets-in-session-content). Campaign decisions and the campaign ledger go through the same filter.
- **Campaigns are directed, not bypassed**: acting on campaigns is opt-in (`POLPO_GATEWAY_CAMPAIGN_CONTROL=1`); a PA can carry your answer to any decision but never approve a campaign file or an agent's approval on its own, nor stop a campaign; gate commands run only after you approve the pinned campaign file, as an argv without a shell.
- **No filenames in logs**: caller-controlled strings stay out of logs; uploads are recorded by size and sha256 for forensics.
- **No new dependencies**: pure Node 22, no multipart parsers, no third-party crypto.

## Configuration

| Env var | Default | Effect |
|---------|---------|--------|
| `POLPO_GATEWAY_KEY` | persisted to `~/.config/polpo/gateway.json` | Override the API key |
| `POLPO_GATEWAY_MAX_CONCURRENT` | 4 | Concurrent in-flight tasks |
| `POLPO_GATEWAY_DEFAULT_TIMEOUT_MS` | 30 × 60 × 1000 | Timeout for a task that sends no `timeoutMs` |
| `POLPO_GATEWAY_MAX_TIMEOUT_MS` | 60 × 60 × 1000 | Hard cap on per-task `timeoutMs` (a larger request is clamped) |
| `POLPO_GATEWAY_MAX_UPLOAD_SIZE` | 25 × 1024 × 1024 | Per-upload byte cap (decoded) |
| `POLPO_GATEWAY_TASK_PERMISSION_MODE` | `auto` | What a `/v1/tasks` agent may do without approval: `auto`, `default` or `bypass` (see Security Model) |
| `POLPO_GATEWAY_SESSION_CONTROL` | off | `1` lets callers take over and continue live coding sessions |
| `POLPO_GATEWAY_INHERIT_PERMISSION_MODE` | off | `1` lets a session taken over or resumed through the gateway keep its own permission mode (`auto`, ...): the one used at the desk, or for a session only polpo drove, the one polpo last drove it in, among `POLPO_GATEWAY_ALLOWED_PERMISSION_MODES` |
| `POLPO_GATEWAY_ALLOWED_PERMISSION_MODES` | none | Comma list of the modes a caller may choose for a session it drives: `default`, `acceptEdits`, `auto`, `plan`, `dontAsk`. Never `bypassPermissions`; an unknown mode stops polpo from starting |
| `POLPO_GATEWAY_APPROVALS` | off | `1` lets a caller answer, with your words, the approvals of the sessions it drives; those approvals then wait until answered |
| `POLPO_GATEWAY_BROWSER` | off | `1` lets a caller start browser sessions in your Chrome (needs `POLPO_GATEWAY_SESSION_CONTROL=1` and `POLPO_GATEWAY_APPROVALS=1`) |
| `POLPO_GATEWAY_MESSAGES` | off | `1` lets callers send messages to live sessions; each waits until you let it through at the dashboard |
| `POLPO_GATEWAY_MESSAGE_SENDERS` | empty | Comma list of sender principals whose messages skip the hold, or `*` for every sender; anyone with the gateway key can claim these names. A malformed entry stops polpo |
| `POLPO_GATEWAY_MESSAGES_DESK` | off | `1` also delivers messages to Claude sessions open in VSCode or a terminal, through the SessionStart and Stop hooks `polpo hooks` prints (needs `POLPO_GATEWAY_MESSAGES=1`) |
| `POLPO_GATEWAY_MESSAGE_HOLD_SENDERS` | empty | Comma list of sender principals whose messages always wait for you, even with `*` on the senders list. A malformed entry stops polpo |
| `POLPO_GATEWAY_MESSAGE_TTL_MINUTES` | 60 | Minutes a message may wait before it expires, 1 to 1440; another value stops polpo |
| `POLPO_BROWSER_SITES_FILE` | `~/.config/polpo/browser-sites.json` | Per-site commit levels and the tools you unlock; mode 0600, a bad file stops polpo |
| `POLPO_BROWSER_GRANT_MAX_MINUTES` | 15 | Longest grant a browser plan can get, 1 to 60 |
| `POLPO_BROWSER_SCREENSHOT_MAX_BYTES` | 5 × 1024 × 1024 | Largest screenshot a browser plan may attach |
| `POLPO_GATEWAY_REDACT` | on | `0` stops removing secrets from session content the gateway returns |
| `POLPO_GATEWAY_CAMPAIGN_CONTROL` | off | `1` lets callers act on campaigns: propose, answer decisions, prompt, run gates, pause, resume, stop |
| `POLPO_CAMPAIGN_AGENT_MAY` | empty | Decision kinds a PA may decide on its own: any of `question`, `budget`, `resume`. Anything else stops polpo from starting |
| `POLPO_CAMPAIGN_TURNS_PER_MILESTONE` | 60 | Turns per milestone for a campaign file without its own budget; a value that is not a positive integer stops polpo from starting |
| `POLPO_CAMPAIGN_SAME_FAILURE_LIMIT` | 4 | Identical gate failures in a row before the loop pauses, for a campaign file without its own budget |
| `POLPO_CAMPAIGN_ATTRIBUTION` | off | `1` keeps the CLI's co-author line on the commits a campaign's agent makes; otherwise attribution is off in campaign sessions |
| `POLPO_SESSION_STALE_MS` | 10 × 60 × 1000 | A Claude session with no transcript activity for this long counts as idle |

## File Layout (server-side)

```
src/agent/
  one-shot-runner.js    # Shared spawn → prompt → terminate primitive. ALSO consumed
                        #   by the Alien Mind, so the spawn/timeout/teardown logic is
                        #   identical between external HTTP callers and internal mind
                        #   orchestration. Owns: WS handshake, per-run timeout,
                        #   instance-manager event routing, approval fail-closed,
                        #   agent stop + unregister.

src/server/
  upload-constants.js   # shared UPLOAD_DIR, byte caps, regexes, sanitize helpers
  gateway-auth.js       # Bearer middleware, tokenFingerprint, per-token rate limit
  gateway-uploads.js    # GatewayUploadStore: put/get/pin/release/gcExpired
  gateway-artifacts.js  # GatewayArtifactStore: createDir/sealOnFinalize/openSealed/destroyTask
  gateway-tasks.js      # GatewayTaskManager: task records + SSE fanout + attachments
                        #   + artifacts. Delegates spawn-and-lifecycle to OneShotAgentRunner.
  gateway.js            # Express router mounted at /v1
```

### Why the runner is shared

The HTTP gateway and the Alien Mind have the same atomic operation underneath: "spawn an agent, give it one prompt, capture the result, terminate". The shared runner means:

- Bug fixes to spawn timing, approval handling, or teardown ordering land in one place and apply to both call sites.
- A mind-spawned arm shows up in the dashboard with the same kind of source-tag visibility (`source: 'mind:<goalId-tail>'`) that gateway-spawned arms get (`source: 'gateway:<client>'`).
- The session-discovery endpoints documented in the "Session discovery" section above accept `source=mind` alongside `source=gateway` for filtering.

External callers don't need to care about the runner directly — it's a private implementation detail. But if you're reading the codebase or debugging spawn issues, that's where the lifecycle lives.

## Worked Example

A remote caller pushes a markdown spec, asks the host agent to read it and produce a summary file, then pulls the summary back.

```bash
KEY=$POLPO_GATEWAY_KEY
HOST=http://my-pc:7890

# 1. Upload
DATA=$(base64 -w0 ./spec.md)
UP=$(curl -s -X POST $HOST/v1/uploads \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d "{\"filename\":\"spec.md\",\"mediaType\":\"text/markdown\",\"dataBase64\":\"$DATA\"}")
UID=$(echo "$UP" | jq -r .uploadId)

# 2. Create capturing task
T=$(curl -s -X POST $HOST/v1/tasks \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -H "X-Polpo-Client: my-orchestrator" \
  -d "{
    \"agentType\":\"claude\",
    \"cwd\":\"/home/user\",
    \"prompt\":\"Read the attached spec and write a one-paragraph summary to summary.md in the artifacts dir.\",
    \"attachments\":[{\"uploadId\":\"$UID\"}],
    \"captureArtifacts\":true,
    \"timeoutMs\":120000
  }")
TID=$(echo "$T" | jq -r .taskId)

# 3. Stream
curl -N -H "Authorization: Bearer $KEY" $HOST/v1/tasks/$TID/stream

# 4. Pull artifact
curl -s -OJ -H "Authorization: Bearer $KEY" $HOST/v1/tasks/$TID/artifacts/summary.md
cat summary.md
```

The same flow works from any HTTP client: Python `requests`, a curl in a CI job, a Tauri desktop app, an AI agent calling fetch().
