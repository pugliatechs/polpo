# Security model

This page says what polpo protects, who it defends against, where requests come in, and what it deliberately trusts. Check a change against it: a change that moves a default, adds an entry point or widens a trust assumption needs a review of this page as well as of the code. To report a vulnerability, see [SECURITY.md](../SECURITY.md).

## What is at stake

Polpo drives coding agents (Claude, Codex, Gemini, OpenCode, Pi, Goose) on the host with the operator's own permissions. Whoever controls polpo can:

- run commands on the host through an agent: create a session in any existing directory, turn on auto-approve, send a prompt;
- read what the agents read and say: transcripts of every session on the host, tool calls, file contents, secrets that pass through them;
- move files in and out (uploads, the session outbox, gateway artifacts).

A developer machine usually also holds SSH keys, cloud tokens and `.env` files. So every defence below protects the whole host, not only polpo.

## Who polpo defends against

| Attacker | Example | Defence |
|---|---|---|
| Someone on the same network | café, hotel or event Wi-Fi; a shared office LAN | Loopback by default; refusal to listen on a network address without auth; token, PIN or TOTP |
| Any web page the operator opens | a page that calls `http://localhost:7890`, or uses DNS rebinding | Origin check; `Host` allow-list; `SameSite` cookie; CSP and `frame-ancestors 'none'` |
| Anyone on the internet, through a tunnel | a leaked or guessed tunnel URL | Auth on by default with `--tunnel`; single-use QR token; PIN or TOTP; rate limits |
| A gateway caller with a stolen key | the `/v1` key copied from a bot's config | Separate key from the dashboard; per-key rate limits; path checks on every file route; tasks in Claude's `auto` mode |
| Content the agents read | a README or web page that tries prompt injection | Out of polpo's reach in general; plans and questions always go to a human, and gateway tasks fail on what `auto` mode still asks about |

## Entry points

| Entry point | Who uses it | Auth |
|---|---|---|
| Dashboard pages | the phone or desktop browser | the single-use login token from the QR link, then PIN or TOTP when enabled, then a session cookie; none in no-auth mode |
| `/api/*` | the dashboard; agents and scripts | session cookie, or the agent token as a Bearer header |
| WebSocket `role=dashboard` | the dashboard | session cookie or token |
| WebSocket `role=agent` | polpo's own sessions, hooks, bridges | the agent token, as an `Authorization: Bearer` header |
| `/api/permission-request` | the permission server inside each Claude session | Bearer token |
| `/v1/*` | external software (bots, CI, scripts) | the gateway Bearer key, always |
| `/v1/instances/:id/messages` | another agent telling a live session something (`POLPO_GATEWAY_MESSAGES=1`) | the gateway key; the message then waits for you at `/api/messages` |
| `/api/messages/inbox/:sessionId` | the inbox hook of a Claude session open in VSCode or a terminal (`POLPO_GATEWAY_MESSAGES_DESK=1`) | the agent token, read from `~/.config/polpo/server.json` and given to curl on stdin |
| `/api/browser-grant` | the permission server inside a browser session | Bearer token |
| Claude in Chrome, in a browser session | the session's agent, in your logged-in Chrome | every call reaches polpo's browser guard (`src/server/browser-guard.js`) |
| Tunnels (cloudflared, ngrok, localtunnel, ssh) | the phone from anywhere | the same auth as the dashboard |
| Skills install (`npx skills add`) | the dashboard | the dashboard's auth |

Every HTTP route and the WebSocket upgrade first pass the `Host` allow-list (`src/server/host-guard.js`). Browser requests to `/api` and WebSocket upgrades also pass the Origin check.

## Trust assumptions

These are deliberate. Each says what an operator accepts by choosing it.

- **Loopback is the default.** Polpo listens on `127.0.0.1` unless `--host` says otherwise. Every program and account on the host can reach it there, so auth matters on loopback too, except with `--trust-localhost`.
- **`--trust-localhost` trusts the whole host.** A request from a loopback address, with no `X-Forwarded-For` and a loopback `Host`, skips auth. Any local program or account gets full control. Tunnel traffic is never local: every provider dials a separate loopback listener whose connections always authenticate, so a provider that adds no `X-Forwarded-For` (ssh, localtunnel) cannot slip in.
- **`--auth none` on a network address trusts the whole network.** It is refused unless asked for by name, and polpo prints a warning when it is.
- **This machine's name does not pass the `Host` check by default.** A LAN attacker who spoofs mDNS or LLMNR controls what `mybox.local` resolves to. An operator who opens polpo by name lists it in `--allowed-hosts`.
- **IP addresses pass the `Host` check.** A page cannot make the browser send `Host: <ip>` except by calling that address directly, and the Origin check refuses that request.
- **The tunnel's name passes while it is current.** A rotated quick-tunnel name stops passing as soon as a new one replaces it.
- **Two tokens, one for links and one for agents.** The login token goes in the QR code and phone links, where it can leak (browser history, screenshots, the tunnel provider, which terminates TLS). It only opens the dashboard page, once, and with PIN or TOTP on it leads only to that step. The agent token opens the API and the WebSocket, is never put in a link, and is refused in a URL.
- **A browser session acts in your Chrome profile.** It is logged in wherever you are. polpo, not the agent, decides on each browser call: an `ask` permission rule for the whole browser server sends every browser call to polpo in every permission mode (in `auto`, the CLI would otherwise let them through without asking), and polpo judges each action of a `browser_batch` itself, since the CLI's rules only see the outer call. Reading and filling are free on the session's sites only; commits need a grant you approved from a screenshot, or your answer each time. The guard does not cover the session's other tools, which is why a browser session cannot run in `auto` mode.
- **A campaign's session loads none of your Claude settings files.** Their `allow` rules are applied before polpo is asked, so with them a campaign agent could commit, push or reach a server without an approval. Without them, whatever its permission mode does not allow comes to you; it gets only polpo's MCP server, and bypass mode is off. It never runs in `auto`: a desk session in `auto` carries over as `default`, and choosing `auto` for it is refused. It refuses messages from your other Claude Code sessions, which would reach its agent without polpo seeing them.
- **Agents and gates never get the session that started polpo.** A polpo started from inside a Claude Code session inherits that session's messaging socket and token and its entrypoint. polpo removes them (`src/util/agent-env.js`) before it starts an agent or a campaign gate, which would otherwise post into that session's inbox and make polpo think the session was picked up again in VSCode. The operator's own variables (providers, models, `CLAUDE_CONFIG_DIR`) pass through.
- **The hooks' bridge lives in a directory only you can use.** The hooks `polpo hooks` prints talk to a bridge over a Unix socket, and take whatever answers there as the bridge. Its socket, state and log are in `$XDG_RUNTIME_DIR/polpo`, else `~/.config/polpo/bridges` (`POLPO_BRIDGE_DIR` overrides): polpo creates the directory `0700`, tightens it if it is open to others, and the hooks give up when it is not a directory owned by you. Another account cannot plant a socket there to collect your prompts and commands or answer your approvals. Anyone who runs as you can, as they can read your sessions anyway.
- **The gateway key is a master key.** Any holder can search every session on the host (see `docs/gateway.md`).
- **A message's sender is a claim.** With `POLPO_GATEWAY_MESSAGES=1`, a gateway caller names the sender of each message it sends, and any holder of the key can give any name. That is why every message waits for you at the dashboard, and why the agent is told the name is unverified and that a message approves nothing. Senders in `POLPO_GATEWAY_MESSAGE_SENDERS` skip the wait, so listing one trusts every holder of the key. `POLPO_GATEWAY_MESSAGE_HOLD_SENDERS` holds a sender whatever that list says, but by its name, so it holds an honest sender and not one that gives another name.
- **Approving a message as your instruction takes a code only you have.** It turns another agent's words into yours, so reaching `/api` is not enough: the agent token opens `/api`, `--trust-localhost` lets every local program in, and a browser session acts in your Chrome, where your dashboard login lives. Each endorsement needs a fresh code from your authenticator app (`--auth paranoid`), used once: a code typed for one message never approves another, even when its approval failed, nor does a code used to log in. A request with any `Authorization` header is refused whatever the code. It is bound to the hash of the text the dashboard showed you, checked again before delivery. The agent is told so by polpo, in the line that opens the block with its random marker, outside the sender's text, and a sender's text may not contain the markers.

## Known gaps

Open items, so a reviewer does not rediscover them as new:

- **Skills install** runs `npx skills add <package> -g -y` with no preview, no confirmation and an unpinned `skills` CLI. A skill is text the agent follows as instructions.
- **localtunnel** 2.0.2 is unmaintained and pulls `axios` 0.21.4, which has known advisories. Auto-detect falls back to it (and to the loca.lt service) when cloudflared is missing.
- **Browser pages are followed from tool results.** A redirect that lands after a result is seen at the next one, and the guard cannot tell a password field from another field: the agent is told never to type credentials, and every commit put to you says what it does and on which page.
- **Sessions driven outside a campaign keep your settings files.** A session you take over from the dashboard, or one a gateway caller drives, still runs with your `allow` rules: a `Bash(git push:*)` rule lets it push without an approval reaching you. It also accepts messages from your other Claude Code sessions on the machine, which polpo does not record. Campaigns are isolated; the operations guard in `docs/departments.md` extends that to every driven session.
- **Messages are let through at `/api`, which the agents can reach.** The agent token opens `/api/messages` as it opens the approval routes, and polpo's sessions hold that token for their permission server; with `--trust-localhost`, any local program reaches `/api` without one. An agent that looks for the token could let a held message through, as it could answer its own approval. Delivered, a message is text the agent acts on with the session's permission mode and, outside a campaign, your settings files' `allow` rules.
- **Desk delivery reaches the sessions at your desk.** With `POLPO_GATEWAY_MESSAGES_DESK=1` and the inbox hook installed, a message reaches Claude sessions you run in VSCode or a terminal. They have your settings files' `allow` rules and the permission mode you gave them, such as `auto`. polpo refuses a session whose last prompt ran in `bypassPermissions` (`409 bypass_session`), as its transcript records it; a mode switched since that last prompt counts from the next one. The check fails closed: a session whose mode polpo cannot read, or does not know, is refused too (`409 unknown_permission_mode`). With `POLPO_GATEWAY_MESSAGE_SENDERS=*` nobody reviews the message first: whoever holds the gateway key can put text into those sessions, and a convincing message can get an agent to act. The agent is told the text comes from another agent, unverified, and approves nothing; that is all that stands between the message and what the session may do. Keep the gateway key as you would a login, and leave `*` off unless every holder of the key is trusted with your desk sessions.
- **The inbox endpoint takes the agent token.** Any holder of it, which includes polpo's own sessions, can wait on another session's inbox and take its messages, so they never reach that session: the same reach the token already gives over held messages and approvals. A hook waits only for a Claude session polpo watches, at most one per session (a newer hook ends the older wait) and 200 in all. When a hook asks for a session polpo has not discovered, polpo looks for that session id's transcript under `~/.claude/projects` (the id must be a UUID) and watches it as it does any desk session; a token holder can make polpo list a past session that way, which the token's reach already covers. A hook ends when the Claude process that started it has gone, so an orphaned hook never takes a message meant for a closed session, and it stays out of one-shot `claude -p` runs. The hook reads `server.json` again before each request and sends nothing unless the polpo process it names is alive, so after polpo stops or crashes, a program that takes over its port gets neither the token nor a way to put text into the session.
- **A message's status carries the agent's reply.** Once a message is delivered, its status and stream return what the agent wrote in the turn that answered, capped and through the same secret filter as the conversation route. They give a caller nothing new: any holder of the gateway key can already read that conversation. The reply is text the agent controls, and a prompt-injected agent can write anything, so a caller treats it as the agent's words, never as the operator's decision. Message streams are capped at 5 per key and 100 per host, and last at most an hour.
- **Phone approval from the hooks lets the tool run when no answer comes.** With `POLPO_APPROVE=1`, the PreToolUse hook denies a tool only when the phone rejects it; a timeout, a missing bridge or any error lets the tool run, so a hook never stalls the session. It is a remote control for a session you watch, not a guard.
- **An agent running as you can read the authenticator secret.** polpo keeps it in `~/.config/polpo/totp.json` (mode `0600`, your account). A session that runs Bash as you, and sets out to, can read it, compute a code and endorse its own message, as it could read the agent token or polpo's code. The code stops what reaches polpo with a credential lying around or through your browser, not a session that attacks your account; for that, run agents under another account or in a sandbox.
- **The dashboard login keeps no record of used codes.** A code that logged you in logs in again while it is valid (two steps either side of now, about two and a half minutes), so someone who sees it over your shoulder or in a screen share in that time has a session too. It never approves a message: approvals refuse any code the login already used.
- **A local program can hold up approvals from this machine.** With `--trust-localhost` anything on the machine reaches `/api` without logging in, so it can type 5 wrong codes and make polpo refuse approvals made from this machine for 10 minutes. A nuisance, not a way in: it gets no approval, and the dashboard you logged in to, such as the phone through the tunnel, is counted apart and keeps working.
- **Endorsements live in memory.** After a restart polpo no longer knows which delivered messages you endorsed: the dashboard shows them as relayed by polpo without a sender, and a held message is gone, so an old endorsement can never be replayed onto a new message. The frame the agent got stays in its transcript as it was.
- **`uuid` 9** has an advisory for `v3`, `v5` and `v6` with a caller-supplied buffer. Polpo only calls `v4()` without one, so it is not affected.

## Checks

- `npm test` covers the defences above: `test/host-guard.test.js`, `test/server-network-exposure.test.js` (a real server: bind default, startup refusals, `Host` and Origin checks on HTTP and WebSocket, the tunnel name, the tunnel listener, `--trust-localhost`), `test/auth.test.js` (including the separation of the login token from the agent token).
- CI runs `npm audit` on the runtime dependencies and fails on a critical advisory. Dependabot proposes dependency and GitHub Actions updates every week.
- CodeQL scans the JavaScript on every push and pull request to `main`, and weekly.
- Before each minor release, read this page against the code: every entry point, every default, every trust assumption. A review of each change does not catch a wrong default that was there before it.
