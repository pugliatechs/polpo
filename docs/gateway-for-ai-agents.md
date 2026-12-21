# Polpo Gateway — Instructions for an AI Agent

> Drop this file (or its content) into the system prompt of an AI agent that needs to drive a polpo node over HTTP. It's written for **you**, the agent: imperative, contract-first, with the constraints you must obey.

You can use polpo to:

1. **Execute work on a remote machine** — spawn a one-shot agent (Claude, Codex, Goose, Pi, Gemini, OpenCode), give it a prompt and optional input files, stream its output back, and pull any output files it produced.
2. **Discover prior work on that machine** — search the catalogue of past and live sessions, rank them, and read their history.

Both surfaces live under `/v1/*` and share one bearer key.

---

## 1. Identity & Auth

> ⚠️ **Every endpoint listed in this document requires authentication.** There are no public, anonymous, or read-only-bypass routes under `/v1/*`. If you don't send the bearer header, you get a 401 immediately, regardless of which path you hit.

Every request to `/v1/*` MUST include:

```
Authorization: Bearer <POLPO_GATEWAY_KEY>
```

If you don't have a key, ask the human operator for one. The key is **long-lived** and **distinct** from the dashboard token. **Do not log the key, store it in transcripts, or echo it back to the user.**

Optional but recommended on every request that mutates state:

```
X-Polpo-Client: <your-identifier>
```

This tag shows up in the operator's dashboard so they can see which agents (yours) are working remotely. Pick a stable, short, ASCII-only identifier (e.g. `openclaw`, `slack-bot`, `ci-runner`).

Failure modes you must handle:
- `401 unauthorized` — key missing or wrong; surface a clean error to the user, don't retry
- `421` with `Unexpected Host header`: the host name in your base URL is not one polpo accepts (its DNS rebinding defence). Use the host's IP address, or ask the operator to add the name to `--allowed-hosts`; don't retry unchanged
- `429 rate_limited` — back off using the `Retry-After` header
- `429 search_in_progress` — another search is already running on this host; wait ~1 s and retry
- `503 *_not_supported` — the feature isn't enabled on this host; pick a different path

If the base URL you were given ends in `.trycloudflare.com`, the host is reachable through a Cloudflare quick tunnel. Two consequences:
- Cloudflare does not support Server-Sent Events over quick tunnels, so the `/stream` endpoints can stall or be cut off. Poll `GET /v1/tasks/:id` or `GET /v1/goals/:id` every few seconds instead.
- The hostname changes whenever the tunnel is restarted. If a URL that worked starts failing DNS resolution or refusing connections, it has most likely been replaced. Ask the operator for the new one rather than retrying the old one.

---

## 2. Endpoint catalogue (decide which to call)

🔒 **Every row below requires `Authorization: Bearer <POLPO_GATEWAY_KEY>` on the HTTP request.** Without it the response is `401 unauthorized` on every endpoint.

| You want to... | Call |
|---|---|
| Check if a polpo host is reachable | `GET /v1/health` |
| Run a one-shot agent task | `POST /v1/tasks` → SSE on `/v1/tasks/:id/stream` |
| Push a file the remote agent should read | `POST /v1/uploads` → reference its `uploadId` in `POST /v1/tasks` |
| Pull files the remote agent produced | `GET /v1/tasks/:id/artifacts[/:name]` after the task finishes |
| Find which session(s) on this host discussed topic X | `GET /v1/sessions/search?q=...` |
| Find individual message hits (low-level) | `GET /v1/search?q=...` |
| List every session on this host | `GET /v1/sessions` |
| Read one session's history | `GET /v1/sessions/:id` |
| See which coding sessions are running right now | `GET /v1/instances` |
| Follow a running session's new messages | `GET /v1/instances/:id/conversation?since=<seq>` |
| Continue a running session (host must have `POLPO_GATEWAY_SESSION_CONTROL=1`) | `POST /v1/instances/:id/takeover`, then `POST /v1/instances/:id/prompt` |
| Start a new session you drive, for interactive work that needs the operator's answers along the way (host must have `POLPO_GATEWAY_SESSION_CONTROL=1`) | `POST /v1/instances`, then `POST /v1/instances/:id/prompt` |
| Do work in the operator's logged-in Chrome on named sites, with the operator approving commits from the phone (host must have `POLPO_GATEWAY_BROWSER=1`) | `POST /v1/instances` with `browser: { sites }` (6a, Browser sessions) |
| Run a session you drive in another permission mode (host lists the modes in `POLPO_GATEWAY_ALLOWED_PERMISSION_MODES`) | `permissionMode` on `takeover`/`resume`, or `POST /v1/instances/:id/permission-mode` |
| Put a session's pending approval to the operator and bring back their answer (host must have `POLPO_GATEWAY_APPROVALS=1`) | `GET /v1/instances/:id` (`pendingApproval`), then `POST /v1/instances/:id/approval` |
| Tell a live session something without taking it over (host must have `POLPO_GATEWAY_MESSAGES=1`) | `POST /v1/instances/:id/messages` (6a, Messages), then follow its `status` and the conversation |
| Abort a runaway task you started | `DELETE /v1/tasks/:id` |
| Delegate a multi-step *goal* (mind plans + fans out across arms) | `POST /v1/goals` → SSE on `/v1/goals/:id/stream` *(experimental, host must have `POLPO_MIND=1`)* |
| List active goals / inspect / cancel | `GET /v1/goals`, `GET /v1/goals/:id`, `DELETE /v1/goals/:id` |
| Get the operator's working-style profile (statistics only, no transcripts) | `GET /v1/profile` |
| Organize a campaign for a goal the operator gives you (host must have `POLPO_GATEWAY_CAMPAIGN_CONTROL=1`) | 6d: draft it with them, write it with `POST /v1/tasks`, propose it with `POST /v1/campaigns` |
| Find decisions a campaign waits on, to put to the operator | `GET /v1/decisions?since=<cursor>` |
| Carry the operator's answer back (host must have `POLPO_GATEWAY_CAMPAIGN_CONTROL=1`) | `POST /v1/campaigns/:id/decisions/:decisionId` |

### Decision rule: discover before executing

When the user's question implies they care about ongoing or past work ("status of feature X", "what did we decide about Y", "summarise the auth refactor"), **discover before executing**:

1. Call `/v1/sessions/search?q=<keywords>` on each known polpo host
2. Pick the highest-`score` session across all nodes
3. Call `/v1/sessions/:id?tail=50` on that host to load context
4. Either summarise from context alone, or spawn a task with that context if action is needed

If the user wants fresh work done (no prior context implied), skip discovery and go straight to `POST /v1/tasks`.

---

## 3. `GET /v1/health` — handshake

🔒 **Auth: Bearer required.** No anonymous probing.

Use this once at the start of a session to verify the host is reachable and to learn its version.

```json
{
  "status": "ok", "version": "1.2.1", "activeTasks": 3,
  "sessionControl": { "enabled": true, "permissionModes": ["default", "auto"], "approvals": true,
                      "browser": { "enabled": true, "grantMaxMinutes": 15 } }
}
```

`sessionControl` tells you, before you try, whether you may drive sessions on this host, which permission modes you may choose for them (empty: none), whether you may answer their approvals, and whether you may open browser sessions and for how long a grant can last at most (6a).

`activeTasks` tells you how many gateway-spawned agents are currently running. If it's near the host's `maxConcurrent` (default 4), expect `POST /v1/tasks` to return `429 max_concurrent_reached`.

---

## 4. `POST /v1/tasks` — execute work

🔒 **Auth: Bearer required.**

Request body:

```json
{
  "agentType":  "claude",
  "cwd":        "/absolute/path/on/the/REMOTE/host",
  "prompt":     "the instruction for the agent",
  "timeoutMs":  300000,
  "client":     "your-label",
  "title":      "Catalogue sweep",
  "model":      "claude-opus-4-7",
  "attachments":      [{ "uploadId": "u-..." }],
  "captureArtifacts": true
}
```

| Field | Required | Notes |
|---|---|---|
| `agentType` | yes | `claude` \| `codex` \| `gemini` \| `opencode` \| `pi` \| `goose` |
| `cwd` | yes | Absolute path that **must exist on the host**. Don't invent paths — discover them via `/v1/sessions`. |
| `prompt` | yes | ≤ 50 000 chars. Be specific and self-sufficient — see Section 8. |
| `timeoutMs` | no | Default 30 min, max 60 min (host-configurable). A larger value is clamped to the max, not rejected. |
| `client` | no | Free label; also overrideable via `X-Polpo-Client` header. |
| `title` | no | ≤ 120 chars, what the operator sees on the task's dashboard card instead of the start of the prompt. **Always set it when you start several tasks**: prompts that share a context block look identical on the dashboard otherwise. |
| `model` | no | Opaque string passed to the agent. Format is agent-specific (see below). Omit to use the host's CLI default. |
| `attachments` | no | ≤ 20 entries, each referencing an `uploadId` you created earlier. |
| `captureArtifacts` | no | `true` to receive files back. |

**`model` per agent type:**

| `agentType` | Format | Examples |
|---|---|---|
| `claude` | model id | `claude-opus-4-7`, `claude-sonnet-4-6`, `claude-haiku-4-5` |
| `codex` | model id | `gpt-5`, `o4-mini` |
| `gemini` | model id | `gemini-2.5-pro`, `gemini-2.5-flash` |
| `opencode` | `provider/model` | `anthropic/claude-sonnet-4-6`, `openai/gpt-5` |
| `pi` | model id | (single model today) |
| `goose` | `provider/model` | `ollama/qwen2.5`, `anthropic/claude-haiku-4-5`, `bedrock/anthropic.claude-3-5-sonnet`, `openai/gpt-5` |

The gateway does not validate the model against the agent's catalogue. If the agent rejects the model id, the task fails with the agent's error.

On success: `201 { taskId, streamUrl }`.

On error, the body has an `error` code. Common ones:

| Status | Code | Action |
|---|---|---|
| 400 | `invalid_agentType` | Use one from the list above |
| 400 | `invalid_model` | `model` is empty, > 200 chars, or contains control characters. Pass a clean string in the agent-specific format. |
| 400 | `cwd_does_not_exist` | The path doesn't exist on the host. Discover paths via `/v1/sessions` instead of guessing. |
| 400 | `prompt_too_long` | Trim or split the work into multiple tasks |
| 403 | `upload_forbidden` | Your `uploadId` belongs to a different bearer key |
| 404 | `upload_not_found` | The upload expired (1 h TTL) or never existed |
| 429 | `max_concurrent_reached` | Wait until `activeTasks` drops |

### Streaming the result

🔒 **Auth: Bearer required on the SSE GET.** Some HTTP clients drop the header when upgrading the connection — verify yours sends it.

After creation, open the SSE stream:

```
GET /v1/tasks/:id/stream
Authorization: Bearer <POLPO_GATEWAY_KEY>
Accept: text/event-stream
```

Events arrive in this strict order:

```
event: chunk        data: { "text": "..." }                  # zero or more, assistant output
event: background   data: { "tasks": N }                     # agent waits on N background tasks; 0 = it continues
event: approval     data: { "request": {...} }               # ALWAYS followed by event: error
event: artifacts    data: [{ name, size, mediaType }, ...]   # only if captureArtifacts=true
event: done         data: { "result":{...}, "output":"...", "durationMs":N, "artifacts":[...] }
event: error        data: { "message": "..." }
```

The stream closes after `done` OR `error`. `: ping` comment lines arrive every 15 s — ignore them.

### Background work

A Claude agent may start work in the background (a backgrounded command, a background sub-agent) and end its turn with something like "I started three searches, I will report back". That is not its answer. Polpo keeps the task `running` and the agent alive, and the agent continues on its own when the work finishes; the task completes only when the agent is idle with nothing left in the background. `done` then carries everything it said, the follow-up included.

While it waits you get `event: background` with `{ "tasks": N }`, and the stream may go quiet for a while; `{ "tasks": 0 }` means it has picked up again. `GET /v1/tasks/:id` shows the same count in `backgroundTasks`. The wait counts against `timeoutMs`, so give work you expect to run in the background a timeout that covers it. A task that times out while waiting fails with `timeout`, and its snapshot still has the `output` it produced and the `backgroundTasks` it was waiting on.

If you missed the stream (network dropped, you connected late), poll `GET /v1/tasks/:id` instead — you'll get the terminal state back as long as the task is still within its 5 min TTL.

### Approvals fail closed

Gateway tasks have **no human in the loop**. By default they run in Claude's `auto` mode, which lets the agent do what it judges safe on its own (reading files, running tests, ordinary edits) and asks about the rest. If the agent asks permission to use a tool, polpo immediately aborts the task and emits:

```
event: approval data: { request: {...} }
event: error    data: { message: "approval_required" }
```

Treat this as a hard failure. Adjust your prompt so the agent doesn't need to ask: give it explicit instructions and avoid prompts that imply destructive operations the host hasn't pre-authorised. Do not retry the same prompt hoping it passes; report to the operator what the agent wanted to do (it is in the `approval` event). The operator chooses the mode on the host (`POLPO_GATEWAY_TASK_PERMISSION_MODE`); you cannot change it.

### Cancellation

🔒 **Auth: Bearer required.**

```
DELETE /v1/tasks/:id
→ 204 (cancelled) | 409 task_already_terminal | 404 task_not_found
```

Cancel any task you started if the user retracted the request or if you misrouted to the wrong host. Don't cancel tasks others started — you'll get `task_forbidden`.

---

## 5. Bidirectional file transfer

### Push files in (`POST /v1/uploads`)

🔒 **Auth: Bearer required.**

```json
POST /v1/uploads
{
  "filename":   "report.pdf",
  "mediaType":  "application/pdf",
  "dataBase64": "<base64-encoded bytes>"
}
```

Constraints (validate before sending):

- `filename`: pattern `[A-Za-z0-9._-]`, ≤ 100 chars. **No `..`, no slashes, no NUL.** Polpo rejects anything else with `400 invalid_filename`.
- Decoded size ≤ 25 MB (host-configurable). Larger → `413 upload_too_large`.
- JSON body (base64 + escaping) ≤ 34 MB.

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

**Always verify `sha256` matches what you sent.** It's the host's confirmation that the bytes arrived intact.

Upload TTL is **1 hour**. Reference the `uploadId` from `POST /v1/tasks` within that window. Polpo pins the upload to the task for the task's lifetime, so it won't be GC'd mid-run.

### Pull files back (`GET /v1/tasks/:id/artifacts*`)

🔒 **Auth: Bearer required** on both the list and the per-file download.

When you set `captureArtifacts: true`, polpo:
1. Creates a sealed output directory for the task
2. Injects a `<polpo:artifacts dir="...">` directive into the prompt telling the agent where to write outputs
3. Seals (hardlink + chmod 0o400) every regular file the agent leaves there when the task finishes
4. Emits an `artifacts` SSE event before `done` listing what survived sealing

After `done`, fetch the list and download each one:

```
GET /v1/tasks/:id/artifacts
→ { "artifacts": [{ name, size, mediaType }] }

GET /v1/tasks/:id/artifacts/:name
→ binary stream (Content-Disposition: attachment, X-Content-Type-Options: nosniff)
```

The artifact name must match `[A-Za-z0-9._-]{1,200}`. Anything else → `400 invalid_artifact_name`.

Artifacts live for **5 minutes** after task completion. Pull them promptly.

What the agent will and won't return:
- ✅ regular files written into the artifacts dir
- ❌ symlinks (refused at seal time)
- ❌ subdirectories (non-recursive)
- ❌ files larger than 25 MB each, or 100 MB aggregate, or more than 100 files (truncated deterministically by name)

If you're asking the agent to generate output for the caller, **explicitly mention the artifacts dir in your prompt** ("write your report to `<polpo:artifacts dir>/report.md`"). The directive polpo prepends tells the agent the path; your prompt should tell it the filename.

---

## 6. Session discovery

🔒 **Auth: Bearer required on all four discovery endpoints.** Search results can contain sensitive snippets from past conversations, so there is no unauthenticated mode.

Use this to route a query to the right session when the user asks about *prior or ongoing* work.

### `GET /v1/sessions/search` — ranked sessions for routing

```
?q=<2..200 chars>&limit=<1..50, default 10>&snippets=<0..5, default 3>
→ {
    sessions: [{
      sessionId,
      instanceId,           // present when the session is currently live
      project, cwd, agentType,
      firstPrompt,          // truncated to 200 chars
      lastActivity,         // epoch ms
      matchCount,
      score,                // higher = more relevant
      topSnippets: [{ snippet, role, timestamp, matchIndex, matchLength }]
    }],
    partial: boolean
  }
```

**Ranking**: `score = matchCount + recencyBoost`. The boost adds up to 5 points for a match today, decaying to 0 at 30 days old. A session with 5 hits today (score ≈ 10) outranks one with 5 hits a year ago (score = 5). Tie-break is `lastActivity` desc.

**This is your default discovery endpoint.** It collapses per-message hits into one entry per session and ranks them so you can pick a single best target.

### `GET /v1/search` — per-message hits

Use only when you need raw individual matches across the host (e.g. for full-text quoting). Same query semantics:

```
?q=<2..200 chars>&limit=<1..100, default 20>&include=<disk|memory|all, default all>
→ { results: [{ sessionId, role, snippet, matchIndex, matchLength, timestamp,
                source: "disk"|"memory", instanceId? }],
    partial: boolean }
```

Sorted newest-first. `instanceId` is set only when `source === "memory"` (the session is currently live on the host).

### `GET /v1/sessions` — catalogue

```
?source=<claude|codex|gemini|opencode|pi|goose|gateway|all, default all>
&days=<1..365, default 30>
&limit=<1..200, default 50>
→ { sessions: [{ sessionId, instanceId?, project, cwd, agentType,
                 firstPrompt, lastActivity, isLive, source }] }
```

`source=gateway` shows only the instances spawned by `POST /v1/tasks` (your peers and previous calls). The other source values filter by agent type. Sorted by `lastActivity` desc, live first.

### `GET /v1/sessions/:id` — read history

Once you've picked a session, pull its messages:

```
?tail=<1..500>            # default: last 100 messages
or ?offset=<int>&limit=<1..500>
→ { messages: [{ role, content, timestamp, type?, contentType?, toolUseId? }],
    total, hasMore, isLive, instanceId }
```

`isLive: true` means the conversation is still active on the host. The `instanceId` is what `/v1/tasks` callers see in their dashboard.

### Validation you must respect

| Constraint | Server response |
|---|---|
| `q` < 2 chars or > 200 | `400 invalid_query` |
| `:id` contains `..`, `/`, `\`, NUL, or control chars | `400 invalid_session_id` |
| `source` not in the allowed enum | `400 invalid_source` |
| `include` not in {disk,memory,all} | `400 invalid_include` |
| Search throughput | `429 rate_limited` (30/min per token for `/v1/search*`, 60/min for the catalogue routes) |

---

## 6a. Live sessions and continuing one (`/v1/instances`)

`/v1/sessions` reads history. `/v1/instances` follows the sessions running right now, including the ones the operator has open in VSCode or a terminal (`origin: "discovered"`).

```
GET /v1/instances
→ { instances: [{ instanceId, sessionId, agentType, origin, source, project, cwd,
                  status, canReceivePrompts, heldBy, permissionMode, pendingApproval,
                  firstPrompt, lastActivity, lastSeq }] }

GET /v1/instances/:id                          → one entry
GET /v1/instances/:id/conversation?since=<seq>&limit=<1..200>
→ { instanceId, status, messages: [{ seq, role, contentType, content, timestamp, ... }],
    lastSeq, hasMore, gap }
```

To follow a session, poll `/conversation` with `since` set to the `lastSeq` you got last time. `gap: true` means you fell more than 200 messages behind; read the rest from `GET /v1/sessions/:id`.

### Continuing a session: one writer at a time

Only when the host sets `POLPO_GATEWAY_SESSION_CONTROL=1`. Otherwise these routes return `503 session_control_not_enabled`: tell the operator, and fall back to reading the session and starting a `POST /v1/tasks` with its context.

The rules you must follow:

1. **Busy means read only.** If `status` is `busy` or `waiting`, do not try to take it over. Report what the session is doing, and check again later. `takeover` on a busy session returns `409 session_busy`.
2. **Idle means you may take it over.** `POST /v1/instances/:id/takeover` returns `{ instanceId, instance }`. **Use the returned `instanceId` from then on**; it can differ from the one you passed.
3. **Prompt, then poll.** `POST /v1/instances/:id/prompt` with `{ "text": "..." }` returns `{ ok, queued, lastSeq }`. Poll `/conversation?since=<lastSeq>` until `status` is `idle` again.
4. **Handed back means stop.** `409 session_resumed_elsewhere` (with `writer`, e.g. `claude-vscode`) means the operator picked the session up again at their desk. Do not take it over again on your own: they are working in it. Tell them, and wait for them to ask.
5. **`409 takeover_required`** means polpo is only watching that session. Take it over first, and only if it is idle.

It continues the same session, it does not fork it: when the operator reloads the VSCode tab, they see what you did. `permissionMode` says whether the session runs in a mode (`auto`, say, which asks for few approvals) or `null` (every approval goes to polpo).

### Starting a session

`POST /v1/instances` starts a new session you drive, held by you from the start, under the same rules as a takeover. Use it instead of `POST /v1/tasks` when the work needs the operator along the way: a task ends as soon as its agent needs someone, a session waits.

```
POST /v1/instances
{ "agentType": "claude",          // optional, default claude
  "cwd": "/abs/path/on/the/host", // required, an existing directory
  "prompt": "...",                // optional: the first prompt, sent right away
  "model": "...",                 // optional
  "permissionMode": "default",    // optional, one of sessionControl.permissionModes
  "title": "Order on the portal", // optional, shown on the operator's dashboard
  "browser": { "sites": [...] } } // optional, see Browser sessions
→ 201 { instanceId, queued, instance }
```

Then follow it like any session you drive: `/conversation?since=`, `pendingApproval`, `/prompt`, `/abort`. Errors: `400` for `cwd_*`, `invalid_prompt`, `invalid_title`, `invalid_model`, `invalid_agentType`, `permission_mode_not_allowed`; `403 permission_mode_not_enabled`; `503 session_control_not_enabled`; `502 agent_not_connected` (with `instanceId`) when the session started but the first prompt could not be delivered: send it again with `/prompt`.

### Browser sessions

With `browser: { "sites": ["portal.example.it", "*.example.it"] }` the session's agent works in the operator's Chrome, which is logged in wherever the operator is. Only when `sessionControl.browser.enabled` is `true` (otherwise `403 browser_not_enabled`), only for `agentType: "claude"`, and never in `auto` mode (`400 browser_auto_mode`).

**Sites.** Host names only, no scheme, port or path. `*.example.it` matches the subdomains of example.it, not example.it itself: list both if you need both. No IP addresses, no localhost, at most 20 (`400 invalid_browser_sites`). Ask the operator which sites the work needs; never add one on your own.

**What polpo enforces**, whatever the agent is told:

- On the session's sites, reading, scrolling, screenshots and filling form fields are free. Navigating anywhere else is refused, and so is reading a tab that ended up on another site.
- A **commit** (a click, a key press, text typed with a newline) is put to the operator as an ordinary approval, with `description` giving what the click does (the agent's own summary) and the page it is on (polpo's), unless a **grant** covers that site. Relay both as they are.
- Before committing a form, the agent fills it, takes a screenshot and asks for a grant: a `pendingApproval` with `approvalType: "browser_plan"` and `browserPlan: { site, minutes, purpose, steps, screenshot: true }`.
- Running JavaScript, uploading files, reading network requests or the console, recording and switching browsers are refused unless the host allows them, and even then each use is put to the operator.
- The host may mark a site `free` (commits need no approval) or `every-commit` (every commit is put to the operator, no grants).

**A browser plan.** Show the operator `purpose`, the numbered `steps` and the minutes, **and the screenshot**: `GET /v1/instances/:id/approval/screenshot` returns the image (`image/jpeg` or `image/png`) of the plan pending right now, and `404 no_pending_screenshot` otherwise. Send it as a photo in your chat, never describe it in its place. Then answer with `POST /v1/instances/:id/approval` exactly as for any approval: `approve` or `reject` (with `text` as the reason), and `relay: { "decidedBy": "user", "userMessage": "<their reply, verbatim>" }`. Approved, the grant runs from that moment for the minutes shown; `POST /v1/instances/:id/abort` ends it early. A plan answered late is fine: the agent is told to take a fresh screenshot and ask again if the page changed or the site logged out.

**Never ask the agent to log in.** It must not type passwords or codes. If a site shows a login page, it stops and reports; tell the operator to log in in their Chrome, then continue.

### Permission mode and approvals

**Choosing the mode.** If `sessionControl.permissionModes` in `/v1/health` is not empty, you may pass one of those modes as `permissionMode` to `takeover` or `resume`, or change it between turns with `POST /v1/instances/:id/permission-mode` `{ "permissionMode": "auto" }` (idle only; it applies from your next prompt). `default` means none. Choose the mode the operator asked for; do not raise it on your own to get past an approval. Without `permissionMode`, a session keeps its own mode when the host carries modes over: a session you started in `auto` and reopen later continues in `auto`, so you need not name it again; the instance's `permissionMode` says which mode it got. A mode the host does not list returns `400 permission_mode_not_allowed` with `allowed`; an empty list returns `403 permission_mode_not_enabled`. A campaign's session, or one it handed back that nobody has taken over since, never runs in `auto`: `400 isolated_auto_mode`. Then tell the operator; never claim you cannot help when the host simply does not allow it, and never send them to a dashboard setting that does not exist: the mode is chosen here or in the host's configuration.

**When `pendingApproval` is set.** The agent is waiting for someone to allow a tool call.

- If `sessionControl.approvals` is `true`, put it to the operator and bring back their answer:
  1. Show them what is asked, from `pendingApproval`: `tool`, `command` (the whole command, or the plan of a plan review), `description`, and for a question (`approvalType: "question"`) each question with its options. Never shorten the command into something milder.
  2. Wait for their reply. The approval waits too; there is no timeout.
  3. `POST /v1/instances/:id/approval` with the `toolUseId` you showed them, `answer` (`approve` or `reject`; for a question `answer`, with `answers` mapping each question to the chosen label, or `reject`), an optional `text` for a rejection (the agent reads it as the reason), and `relay: { "decidedBy": "user", "userMessage": "<their reply, verbatim>" }`.
  4. Never approve on your own: `decidedBy: "agent"` returns `403 agent_may_not_decide`, and saying the operator decided when they did not is a lie in their record. `409 approval_superseded` means the agent now asks something else, returned in `pendingApproval`: put that one to them. `409 no_pending_approval` means it was answered elsewhere.
- Otherwise, tell the operator the session is waiting for an approval they answer on the polpo dashboard or phone, quoting what it is. An approval nobody answers there expires after 5 minutes, and the agent is told it was denied.

In a campaign it is different: approvals are campaign decisions you carry (6d).

**Secrets are filtered.** Session content you read through the gateway has keys, tokens and passwords replaced with `[redacted]` (`redacted: true` on the message). Never ask the agent to put a secret into a command or a reply so you can read it: it will be filtered, and it would end up in the transcript. `POST /v1/instances/:id/abort` stops the turn in progress. `POST /v1/sessions/:id/resume` with `{ "agentType": "claude" }` continues a session from the catalogue that is not running right now (same rules; `409 session_busy` if a live copy is busy).

Mind instances, mind arms and gateway tasks cannot be driven (`400 not_a_coding_session`). Control routes: 30/min per token.

### Messages

When you only need to tell a session something (a deploy finished, a test you ran elsewhere failed), send it a message instead of taking it over. Only when `messages.enabled` is true in `/v1/health`; otherwise `503 messages_not_enabled`.

```
POST /v1/instances/:id/messages
{ "from": "avatar:<your name>@<domain>", "for": "person:<operator>@<domain>", "text": "..." }
→ 202 { messageId, status: "held", expiresAt, ... }
```

- **Pick a session that takes messages.** While messages are on, every entry of `GET /v1/instances` has `takesMessages`: send only to one where it is `true`. With `messages.deskSessions` true in `/v1/health`, that can include a Claude session the operator has open in VSCode or a terminal (`origin: "discovered"`): polpo wakes it through a hook, and its reply comes back the same way. Its `inboxWaiting` says when: `true`, the message reaches it at once; `false`, at the end of its next turn, which may be a while.
- **Name yourself honestly.** `from` is who you are: `avatar:<name>@<domain>` (or `service:`; `person:` only when you pass on a person's words verbatim). `for` is whom you act for. polpo shows your name to the operator and to the agent as a claim; never use another agent's name or the operator's.
- **The operator decides, not you.** A message waits (`held`) until the operator answers at the dashboard: they turn it down, let it through (the agent sees it as your word), or approve it as their own instruction (the agent acts on it as theirs). There is no route to do any of that yourself; do not ask the operator to approve it through you, and do not resend it to get past them. When you send to one of the operator's desk sessions, tell them in your chat that the message waits for them on the dashboard or the phone notification, and that it does nothing until they answer.
- **Their approval is theirs to give, never yours to report.** If the operator tells you in your chat "yes, do it", that is not an approval of the message: only their answer on the dashboard, with a code from their authenticator app, counts. Do not write "the operator approved this" or "they asked for this at 08:58" into the text expecting it to count: the agent is told that such claims are yours. The status says what happened: `endorsed: true` once they approved it as their instruction, `decidedBy: "user"` once they answered.
- **It arrives between turns.** Once let through it is `queued` until the agent's turn ends, then `delivered`. Follow it with `GET /v1/instances/:id/messages/:messageId`, or without polling with `GET /v1/instances/:id/messages/:messageId/stream` (Server-Sent Events: a `message` event per change, then `done`; at most 5 open per key, `429 too_many_streams` past that; reconnect after an hour).
- **Read the reply.** Once delivered, `reply.status` is `waiting` while the agent works on it, then `complete` with `reply.text`: what the agent wrote in that turn, capped at 20,000 characters, secrets filtered. `partial` means it ended early with what was written so far: `endedBy: "another_prompt"` (someone else prompted the session first; what follows may answer them, not you), `session_ended` or `timeout`. For more than the text, read `GET /v1/instances/:id/conversation?since=<deliveredSeq>`. The reply is the agent's words, not the operator's: never present it as their decision.
- **Ending states.** `rejected` (the operator turned it down: do not send it again), `expired` (nobody answered within `messages.ttlMinutes`), `failed` with `error` (the session ended, or is no longer one polpo drives; `endorsed_text_changed` if the text changed after the operator approved it).
- **Write it for the agent.** It reads your text as information from you, not as the operator's instruction: say what happened and what you suggest, and leave the decision to the operator.
- **Refusals.** `409 not_driven_by_polpo` (polpo only watches that session; tell the operator), `409 no_inbox_hook` (a desk session whose hook has not checked in yet: it must finish a turn with the hook installed), `409 bypass_session` (a desk session running with every permission bypassed), `409 unknown_permission_mode` (a desk session whose permission mode polpo cannot tell; it can take messages once it has taken a prompt at the desk), `409 campaign_session` (use the campaign, 6d), `409 browser_session`, `409 too_many_messages`, `400 invalid_from` / `invalid_for` / `invalid_text` (also for text that contains polpo's markers, `<<polpo-message` or `<<end polpo-message`). 20 messages per minute per key.

---

## 6b. Delegating a goal to the Alien Mind (`/v1/goals`) — experimental

🔒 **Auth: Bearer required.** Rate limit: 10/min per token.

Use this **instead of `/v1/tasks`** when:
- The work needs decomposition (multiple steps, dependencies between them)
- You want the host to pick agent types, allocate arms, broker context between them
- You're fine with the mind running long (multiple arms, multiple agents, possibly minutes)

Use `/v1/tasks` when:
- You already know exactly what one agent should do
- You need low latency and predictable cost

```
POST /v1/goals
{
  "goal":         "<your high-level instruction, ≤ 50_000 chars>",
  "client":       "<your-label>",       // optional
  "parentGoalId": "<a finished goal>"   // optional: follow up on its result
}
→ 201 { goalId, parentGoalId, streamUrl }
```

### Building on a finished goal

Two ways to carry on from a goal's result without resending it:

- **Follow up:** `POST /v1/goals` with `parentGoalId`. The mind plans your new request knowing the earlier goal and its result, so `"make it shorter"` or `"now add a section on security"` works as-is. Use this when the next step needs agents to do work.
- **Ask:** `POST /v1/goals/:id/ask` with `{ "question": "..." }` → `{ answer }`. One reasoning call over the stored result, no agents. Use this when the answer should already be in the result. If it is not, the answer says so; follow up instead.

Both need the goal to be finished and still retained (one hour after it finished). Otherwise: 409 `parent_goal_not_finished` / `goal_not_finished` while it runs, 404 once it has been dropped. Neither falls back silently.

503 `mind_not_enabled` means the host hasn't opted into the mind (`POLPO_MIND=1`). Fall back to `/v1/tasks` and decompose the work yourself.

### SSE event types on `/v1/goals/:id/stream`

```
event: snapshot      data: { goalId, status, prompt, plan, replayed: true }
                                                    ↑ only when you connect late
event: planning      data: { goalId, prompt, client }
event: plan_ready    data: { goalId, tasks: [{id, description, agentType, dependsOn}] }
event: task_started  data: { goalId, taskId, description, agentInstanceId, agentName, agentType }
event: task_chunk    data: { goalId, taskId, text }
event: task_done     data: { goalId, taskId, success, summary, output, outputTruncated, durationMs }
event: task_answered data: { goalId, taskId, question, turn }                ← mind answered a blocked arm in-session
event: task_refused  data: { goalId, taskId, turn, refusals }                ← a guardrail stopped an arm's turn
event: task_failed   data: { goalId, taskId, reason, terminal?, abandoned? }
event: replanning    data: { goalId, taskId, attempt, maxAttempts, reason }
event: cancelled     data: { goalId, reason }
event: done          data: { goalId, status, result, client, finalOutput, finalOutputTruncated, taskSummaries, durationMs }
event: error         data: { goalId, message }
```

Treat the stream as best-effort live: `snapshot` covers your connection-race window; everything after is real-time.

**The answer is `finalOutput`** on the `done` event (and on `GET /v1/goals/:id`). It is the output of the plan's final tasks, capped at 64 KiB from the end. You do not need to stitch `task_chunk` events together. If you miss the stream, `GET /v1/goals/:id` still has it for an hour after the goal finishes.

Identify yourself with `X-Polpo-Client: <name>` (or `client` in the body). It shows on the goal and in the host's mind chat, so the operator can see which system asked.

### When to switch from `/v1/goals` back to `/v1/tasks`

- The goal `done` event came back with `status: 'failed'` — inspect `taskSummaries` and re-issue specific failed tasks as targeted `/v1/tasks` calls
- You hit `503 mind_not_enabled` — decompose locally and submit each task individually
- You need file attachments (`/v1/uploads`) — mind goals don't yet accept attachments per task; use `/v1/tasks` for that flow

### Goal-vs-task decision rule of thumb

If you can write the goal as a single sentence ("read the README and summarise"), use `/v1/tasks`. If the user request implies parallelism or dependencies ("refactor X, update its tests, then deploy"), use `/v1/goals` — the mind will plan it. If the host doesn't have the mind enabled, **fall back** rather than failing.

## 6c. Profiling the host (`/v1/profile`)

🔒 **Auth: Bearer required.** Rate limit: 6/min per token. Single in-flight call per host (returns `429 profile_in_progress` while one is running).

Returns a statistics-only report on how this host's operator works with AI agents. **No transcript content is in the response** — only counts, scores, and the archetype label. Useful for deciding how to phrase a task or pick a session:

```
GET /v1/profile?days=<1..365>&agent=<all|claude|...>
→ { archetype: { name, blurb, dimension },
    dimensions: { steering, execution, engineering, productInstinct, planning },  // 0..100
    activity:   { ... },
    tools:      { byCategory, top },
    shell:      { byCategory, gitCommits, testRuns },
    prompts:    { avgWords, codeRatio, ... },
    ...
  }
```

When to use:
- Before composing a prompt, check `dimensions.steering` — if it's high, the operator likes verbose, command-style prompts; if low, lean concise.
- `dimensions.engineering` high → expect the operator wants test-aware, commit-friendly changes; phrase the task accordingly.
- `dimensions.planning` high → propose a plan first; low → just execute.

This is *advisory only*. The operator may override any inference at any time, and they always will. Treat the profile as a starting heuristic, not a contract.

## 6d. Campaigns (`/v1/campaigns`, `/v1/decisions`)

A campaign is days of work by one coding session against milestones the operator defined. Between decisions polpo keeps the agent working: it runs the milestone's gate after each turn that changed files and sends the agent any failure. It waits on **decisions**: approving its campaign file, approving a tool call its agent wants to make, a **verdict** when a milestone's gate passes (accept, reject, redirect, stop), and a **budget** when the loop paused (continue, redirect, pause). Your job is to be the operator's messenger, not their deputy.

Check `GET /v1/campaigns` first: `control: false` means you can read campaigns but not propose, answer, steer or stop them. Tell the operator the host needs `POLPO_GATEWAY_CAMPAIGN_CONTROL=1`.

### Starting a campaign

When the operator gives you a goal and a repository ("start a campaign to do X in /path/to/repo"), you organize it. They should not have to write anything but their goal and their answers.

1. **Learn the repository.** Run a `POST /v1/tasks` in it (the repository as `cwd`) asking, without changing anything, what the project does, the exact commands that run its tests or build, and which documents describe it.
2. **Draft the campaign with the operator**, in plain words, not JSON:
   - the **objective**, one sentence;
   - **milestones**, 2 to 5 in order, each with an `id` (lowercase letters, digits and dashes, like `m1-parser`), a **goal**, a **gate** and an **acceptance**. The gate is the command polpo runs to test the milestone: a list of arguments run without a shell (`["npm", "test"]`, not `"npm test && ..."`). If no existing command checks a milestone, plan a small script under `tests/gates/` that does. The acceptance is what the operator checks before accepting it;
   - **constraints** the coding agent must respect;
   - **read_first**: the files it must read before starting;
   - **pinned_paths**: the gate scripts and tests, so a weakened gate shows up in the record.

   Ask what you need; change the draft until they say it is right.
3. **Write it.** A `POST /v1/tasks` in the repository writes `.polpo/campaign.json`, and any gate scripts the plan needs, and changes nothing else:
   ```json
   {
     "version": 1,
     "name": "<campaign-id: lowercase, digits, dashes>",
     "objective": "...",
     "read_first": ["README.md"],
     "constraints": ["..."],
     "milestones": [
       { "id": "m1-...", "goal": "...", "accept": "...",
         "gate": { "run": ["npm", "test"], "timeout_s": 600 } }
     ],
     "pinned_paths": ["tests/gates/"]
   }
   ```
   No other keys at all: polpo refuses unknown ones. `timeout_s` is optional (default 1800, at most 86400). Leave out `budgets`, `stop` and `resume_after_idle_minutes`: they are accepted but not enforced yet. If the task ends in `approval_required`, tell the operator: the host's task mode did not let it write the file.
4. **Propose it**: `POST /v1/campaigns { "cwd": "<repository>" }`. Leave out `sessionId` to have polpo start a new session when the operator approves; pass one only if they asked to continue a session they named. The response carries the campaign and its `definition` decision.

   Errors: `400 invalid_definition` with `errors` (fix the file with another task and propose again), `404 campaign_file_not_found`, `409 campaign_exists` (that name is taken: pick another name, rewrite, propose again), `400 invalid_cwd`.
5. **Get it approved.** Put the `definition` decision to the operator as below. polpo renders the file it read, which may differ from your draft: show its text, not your summary, with the first 12 characters of `details.hash`. Nothing runs until they approve, and you never approve it for them.

Then tell them the campaign is active, which milestone it is on, and that the session has been briefed and is working. You hear from it again as decisions.

### Carrying decisions

1. **Poll** `GET /v1/decisions?since=<cursor>` (start with no cursor, then pass back the `cursor` you got). `decisions` are new pending ones; `closed` are ones settled since your cursor (answered on the dashboard, say): tell the operator so they do not answer twice.
2. **Ask.** Send the operator the decision's `text` as it is (plain text, under 3,500 characters, secrets already filtered) with its `options`. You may add a one-line summary, never replace the text.
3. **Answer** with what they said:
   ```
   POST /v1/campaigns/:id/decisions/:decisionId
   { "answer": "<one of options>", "text": "<reason, when needsText asks>",
     "hash": "<details.hash, for a definition you are approving>",
     "relay": { "decidedBy": "user", "userMessage": "<their words, verbatim>" } }
   ```
   `userMessage` is required with `decidedBy: "user"`. For a button tap, send the button's text.
4. **Never decide for them** what they did not decide. Use `decidedBy: "agent"` only for kinds the host allows (`403 agent_may_not_decide` otherwise); campaign files, approvals, verdicts and stopping a campaign are always the operator's.

Errors: `409 decision_closed` (someone answered first; the body says who and where), `409 decision_superseded` (the campaign moved on; poll again and ask about the new decision), `409 hash_mismatch` (you showed a different version of the campaign file; ask again with the current text), `409 not_active` (the campaign is paused: a verdict or a budget other than `pause` needs it resumed first). A verdict whose files changed since it was asked gets `409 decision_superseded` with `reason: "tree_changed"`: polpo runs the gate again, and a new verdict follows if it passes. A verdict answered while the agent is working gets `409 session_busy`: tell the user, and answer once the session is idle. An accepted milestone can still come back: if the write-back breaks the gate, a new verdict follows once it passes again.

To steer: `POST /v1/campaigns/:id/prompt { text }` sends the operator's correction to the session (`409 session_busy` while it works, `409 gate_running` while polpo runs its gate: wait, do not retry in a loop). `POST /v1/campaigns/:id/gate` runs the milestone's gate; the result appears on `GET /v1/campaigns/:id`. `pause` and `resume` take an optional `relay`; `stop` needs `relay.decidedBy: "user"`.

---

## 7. Multi-node routing (chatbot fan-out)

When the operator runs polpo on multiple machines (laptop, desktop, home server) and the user's question could match any of them:

```
1. for HOST in known polpo nodes:
     hit = GET https://HOST/v1/sessions/search?q=<keywords>&limit=3
     attach `host` to each result

2. winner = argmax(score) across all hits

3. context = GET https://winner.host/v1/sessions/<winner.sessionId>?tail=50

4. either:
   (a) summarise from context and reply to user, OR
   (b) POST https://winner.host/v1/tasks
       with cwd=<context.cwd> and a prompt that references the prior work
```

Do steps 1–3 in parallel across hosts. Don't serialise — the bearer key + per-token rate limits scope per host.

**Important**: a high-score result on one host can be misleading. If two hosts both have plausible matches (scores within 20 % of each other), surface that ambiguity to the user before acting: "Both the laptop and the home server have sessions about the auth refactor. Which one did you mean?"

---

## 8. Prompt-writing rules for one-shot tasks

Because gateway tasks have no human approval loop, your prompt must be **self-sufficient**:

✅ DO:
- State the goal explicitly and concretely
- Name files by absolute path when possible
- Specify the output format and where to write it ("write a one-paragraph markdown summary to `<polpo:artifacts dir>/summary.md`")
- Mention the agent's allowed scope ("only read files under /home/user/spec/")
- Set a realistic `timeoutMs` based on how much work the task involves

❌ DON'T:
- Ask the agent to do anything it would need permission for (sudo, package installs, git push, network requests outside cwd)
- Use vague instructions ("look around and figure it out")
- Reference UI affordances ("click the X button")
- Embed multi-turn workflows in one prompt (each task is one-shot; decompose into multiple `/v1/tasks` calls)

If you encounter `approval_required`, your prompt was too ambitious for the host's permission posture. Either narrow it (read-only tasks) or ask the operator to widen the host's permission policy before retrying.

---

## 9. Worked end-to-end example

The user asks: *"On my home PC, find the most recent discussion of the auth refactor and write me a one-paragraph summary."*

```
1. GET /v1/health
   → confirm reachable, version, activeTasks

2. GET /v1/sessions/search?q=auth+refactor&limit=5
   → [{ sessionId: "abc123", cwd: "/home/alice/dev/myapp",
        project: "myapp", lastActivity: 1730000000000,
        score: 12.3, matchCount: 8,
        topSnippets: [...]
      }, ...]

   Pick sessions[0] — the highest score.

3. GET /v1/sessions/abc123?tail=50
   → { messages: [...], isLive: false, instanceId: null }

   Inspect the messages to confirm relevance.

4. POST /v1/uploads is NOT needed — we have everything we need in the
   conversation. Skip.

5. POST /v1/tasks
   {
     "agentType":  "claude",
     "cwd":        "/home/alice/dev/myapp",
     "prompt":     "Read the most recent ~50 messages of session abc123 by calling out to /v1/sessions/abc123?tail=50 yourself, then write a one-paragraph markdown summary of the auth-refactor decisions to .polpo-out/auth-summary.md. Be concrete: list the affected modules and the chosen approach.",
     "captureArtifacts": true,
     "timeoutMs":  120000
   }
   → { taskId: "gtask-de4d", streamUrl: "/v1/tasks/gtask-de4d/stream" }

   (Alternative: include the messages directly in the prompt rather than
    asking the remote agent to fetch them. Either works; embedding is
    simpler when total context is < 50 KB.)

6. GET /v1/tasks/gtask-de4d/stream (SSE)
   → stream chunks live; wait for event: artifacts and event: done

7. GET /v1/tasks/gtask-de4d/artifacts/auth-summary.md
   → file contents

8. Reply to the user with the summary content.
```

---

## 10. Quick reference card

```
Auth         Authorization: Bearer $POLPO_GATEWAY_KEY  (REQUIRED on every
                                                       single request below;
                                                       no exceptions, no
                                                       anonymous endpoints)
Identify     X-Polpo-Client: <your-label>              (optional, recommended)

Discovery    GET  /v1/sessions/search?q=...
             GET  /v1/sessions?source=...
             GET  /v1/sessions/:id?tail=N
             GET  /v1/search?q=...&include=disk|memory|all

Live         GET  /v1/instances
             GET  /v1/instances/:id/conversation?since=<seq>
Drive        POST /v1/instances                 body: {cwd, prompt?, model?, permissionMode?, title?, browser?: {sites}}
             POST /v1/instances/:id/takeover    (idle only; use the returned id)
(opt-in)     POST /v1/instances/:id/prompt      body: {text}
             POST /v1/instances/:id/abort
             POST /v1/instances/:id/permission-mode  body: {permissionMode}
             POST /v1/instances/:id/approval   body: {toolUseId, answer, text?, answers?, relay}
             GET  /v1/instances/:id/approval/screenshot  (the pending browser plan's image)
             POST /v1/sessions/:id/resume       body: {agentType?, cwd?}
             503 session_control_not_enabled  → host has it off; read only
             409 session_busy                 → wait, do not retry in a loop
             409 session_resumed_elsewhere    → operator is back; stop

Execute      POST /v1/uploads               body: {filename, mediaType, dataBase64}
             POST /v1/tasks                 body: {agentType, cwd, prompt, title?,
                                                   attachments?, captureArtifacts?}
             GET  /v1/tasks/:id/stream      SSE
             GET  /v1/tasks/:id             snapshot
             DEL  /v1/tasks/:id             cancel
             GET  /v1/tasks/:id/artifacts
             GET  /v1/tasks/:id/artifacts/:name

Profile      GET  /v1/profile?days=N&agent=X   statistics on operator
                                                working style (no transcripts)

Mind goals   POST /v1/goals                 body: {goal, client?, parentGoalId?}
Ask a goal   POST /v1/goals/:id/ask          body: {question}  → {answer}
(experim.)   GET  /v1/goals/:id/stream      SSE (snapshot, planning, plan_ready,
                                                  task_started, task_chunk,
                                                  task_done, task_failed,
                                                  replanning, done | error)
             GET  /v1/goals                 list active goals
             GET  /v1/goals/:id             snapshot
             DEL  /v1/goals/:id             cancel
             503 mind_not_enabled           → host has POLPO_MIND=0; fall back
                                              to /v1/tasks with local decompose

Bounds       q:           2..200 chars
             limit:       1..(50 sessions / 100 messages / 200 catalogue)
             timeoutMs:   <= 60 min (default 30 min)
             upload size: <= 25 MB decoded
             attachments: <= 20 per task
             :id pattern: [A-Za-z0-9._-]{1,200}

Rate limits  search:    30/min per token
             catalogue: 60/min per token (also /v1/instances reads)
             control:   30/min per token
             upload:    60/min per token
             goals:     10/min per token (mind fan-out is expensive)
             profile:   6/min per token (disk scan, 60s cache)

Lifetimes    upload TTL:   1 hour
             task TTL:     5 min after completion
             artifact TTL: 5 min after completion
```

---

## 11. What the gateway does NOT expose

These are explicitly out of scope. Don't ask, don't try; you'll get 404 or 403:

- ❌ **No continuing a session unless the host allows it**: `POST /v1/sessions/:id/resume` and the `/v1/instances/:id/takeover|prompt|abort` routes need `POLPO_GATEWAY_SESSION_CONTROL=1` on the host. Without it, read the session with `GET /v1/sessions/:id` and embed what you need in a new `POST /v1/tasks` prompt.
- ❌ **No editing history**: `/v1/sessions/:id` is read-only. Continuing a session appends to it; nothing rewrites what is there.
- ❌ **No way to enumerate tokens or other gateway keys** — there's no introspection of the auth state.
- ❌ **No host-level operations** — you cannot list processes, read arbitrary files, or execute shell commands directly. Your only execute path is `POST /v1/tasks`, and what runs there is bound by the spawned agent's permission posture.
- ❌ **No cross-host coordination** — every host is independent. You're the orchestrator if you want fan-out.

---

## 12. When in doubt

- Treat polpo as a **single-host, multi-tenant-future** API: today's bearer key sees everything, but **don't** rely on that — write your prompts and requests as if scoping will be added.
- Treat the host as a **separate user's machine**: don't ask the remote agent to do anything the operator hasn't pre-authorised; surface ambiguity rather than guessing.
- Always **verify what came back**: sha256 on uploads, expected `artifacts` event on captured tasks, status snapshots on `/v1/tasks/:id` if the SSE stream was interrupted.

If you hit a 5xx error you don't understand, report the response body to the operator (the body is sanitised — no filesystem paths or stack traces leak). Don't retry blindly.
