#!/usr/bin/env node

const { version } = require('../package.json');
const args = process.argv.slice(2);
const command = args[0];

function parseFlags(args) {
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) {
      const key = args[i].slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    }
  }
  return flags;
}

const flags = parseFlags(args);

function printHelp() {
  console.log(`
  🐙 Polpo v${version} — Coding Agent Mobile Controller

  USAGE
    polpo <command> [options]

  COMMANDS
    server      Start the Polpo hub server
    gateway     Start polpo with the programmatic /v1 gateway exposed.
                Same as: server --gateway. For remote callers (CI, bots,
                scripts) that delegate one-shot agent tasks.
    session     Start a coding agent session controllable from your phone
    agent       Start a lightweight stdin/stdout agent (legacy)
    bridge      Start a hook bridge daemon for integration
    hooks       Print hook configuration JSON
    profile     Print your Builder Profile (computed locally from
                Claude / Codex / Gemini / OpenCode / Pi / Goose
                session transcripts on this machine). No network calls.
                  --days N        analysis window (1-365, default 90)
                  --agent NAME    filter by agent type (default all)
                  --json          emit raw JSON instead of human view
    campaign    Campaign records (docs/campaigns.md), read from
                ~/.config/polpo/campaigns. No server needed.
                  list            every campaign and its status
                  verify <id>     check the ledger's hash chain
                  export <id>     write manifest.json and STEERING.md
                    --out DIR     where (default ./campaign-<id>)
    help        Show this help message
    --version   Print version and exit

  SERVER OPTIONS
    --port <n>      Port to listen on (default: 7890)
    --host <addr>   Address to listen on (default: 127.0.0.1, this machine only).
                    For a phone on LAN or VPN, give the VPN address (for example
                    the Tailscale IP) or 0.0.0.0 for every network. A network
                    address needs --auth; polpo refuses to start without it.
    --allowed-hosts <names>  Extra host names the dashboard may be opened
                    under, comma-separated (a Tailscale MagicDNS name, a
                    reverse proxy's domain, this machine's name). Loopback
                    names, IP addresses and the tunnel's name always pass.
                    Env: POLPO_ALLOWED_HOSTS.
    --tunnel [provider]  Start a tunnel for remote phone access
                         Providers: cloudflared, localtunnel, ngrok, ssh
                         Omit provider to auto-detect (tries cloudflared, then localtunnel)
    --tunnel-host <host> SSH tunnel host (required for ssh provider, e.g. user@server)
    --tunnel-port <n>    Remote port for SSH tunnel (default: 80)
    --auth <mode>   Authentication mode (auto-enabled for tunnels):
                      token    — Single-use URL token only (default for tunnels)
                      pin      — Token + 4-digit PIN displayed in terminal
                      paranoid — Token + TOTP via authenticator app
                      none     - No auth, also on a network address. Anyone
                                 who reaches the port can run commands here.
    --token <tok>   Use a specific token instead of auto-generating one
    --trust-localhost  Skip auth for localhost connections (desktop browser)
                       Tunnel/remote connections still require full auth.
                       Trusts every program and account on this machine.
                       Never applies to tunnel traffic, which reaches polpo
                       on a listener of its own.
    --verbose       Enable verbose logging
    --gateway       Also expose the programmatic /v1 gateway API for
                    external callers. Uses a separate POLPO_GATEWAY_KEY
                    (printed on first start, persisted to
                    ~/.config/polpo/gateway.json).

  GATEWAY ENV VARS (only relevant with --gateway or polpo gateway)
    POLPO_GATEWAY_KEY            Override the persisted API key.
    POLPO_GATEWAY_MAX_CONCURRENT Max in-flight tasks (default 4).
    POLPO_GATEWAY_MAX_TIMEOUT_MS Hard cap per-task timeout (default 30min).
    POLPO_GATEWAY_MAX_UPLOAD_SIZE Per-upload byte cap (default 25MB).
    POLPO_GATEWAY_CAMPAIGN_CONTROL=1  Let gateway callers act on campaigns
                                 (answer decisions, prompt, gate, pause).
    POLPO_CAMPAIGN_AGENT_MAY     Decision kinds a PA may decide on its own:
                                 question, budget, resume (default none).

  AGENT OPTIONS
    --name <name>       Display name for this instance
    --type <type>       Instance type: terminal | vscode (default: terminal)
    --project <name>    Project name (default: current directory name)
    --server <url>      Polpo server WebSocket URL (default: ws://127.0.0.1:7890)
    --token <tok>       Auth token (or set POLPO_TOKEN env var)

  SESSION OPTIONS
    --name <name>       Display name for this session
    --cwd <dir>         Project directory to work in (default: current)
    --resume <id>       Resume an existing session
    --model <model>     Model to use (e.g. opus, sonnet for Claude; flash, pro for Gemini;
                        any provider model for OpenCode/Pi)
    --permissions <m>   Permission mode: default | bypass (default: default)
    --agent <type>      Agent type: claude | codex | gemini | opencode | pi (default: claude)
    --server <url>      Polpo server WebSocket URL (default: ws://127.0.0.1:7890)
    --token <tok>       Auth token (or set POLPO_TOKEN env var)

  BRIDGE OPTIONS
    --name <name>       Display name for this instance
    --type <type>       Instance type: terminal | vscode (default: vscode)
    --project <name>    Project name (default: current directory name)
    --server <url>      Polpo server WebSocket URL (default: ws://127.0.0.1:7890)
    --token <tok>       Auth token (or set POLPO_TOKEN env var)
    --cwd <dir>         Working directory (default: current directory)

  EXAMPLES
    # Start the hub server
    polpo server

    # Start the hub on a custom port
    polpo server --port 8080

    # Register a terminal Claude Code instance
    polpo agent --name "Backend refactor" --type terminal

    # Register a VS Code instance
    polpo agent --name "Frontend UI" --type vscode

    # Start a phone-controllable Claude Code session
    polpo session --cwd /path/to/project --name "Backend work"

    # Start a Codex session
    polpo session --agent codex --cwd /path/to/project --name "Codex task"

    # Start a Gemini session
    polpo session --agent gemini --cwd /path/to/project --name "Gemini task"

    # Start an OpenCode session (supports Ollama, OpenAI, Anthropic, etc.)
    polpo session --agent opencode --cwd /path/to/project --name "OpenCode task"

    # Start a Pi session (75+ model providers)
    polpo session --agent pi --cwd /path/to/project --name "Pi task"

    # Resume an existing session from your phone
    polpo session --resume <session-id>

    # Start a hook bridge (usually auto-started by hooks)
    polpo bridge --name "My Project"

    # Print Claude Code hook config to add to settings.json
    polpo hooks

  TUNNEL EXAMPLES
    # Auto-detect best available tunnel provider
    polpo server --tunnel

    # Use a specific provider
    polpo server --tunnel cloudflared
    polpo server --tunnel localtunnel
    polpo server --tunnel ngrok

    # SSH reverse tunnel
    polpo server --tunnel ssh --tunnel-host user@myserver.com
    polpo server --tunnel ssh --tunnel-host user@myserver.com --tunnel-port 8080

  MOBILE ACCESS
    By default polpo listens on this machine only. For a phone on the
    same network or VPN, start it with --host and --auth, for example
      polpo server --host 100.64.0.5 --auth pin
    and open http://<that-address>:7890 on the phone.

    With --tunnel, a public URL and QR code are displayed for scanning
    from any network (no VPN/LAN required).
`);
}

async function runServer() {
  const { createServer } = require('../src/server/index');
  const { generateToken, generatePin, generateTotpSecret, buildTotpUri, loadTotpSecret, saveTotpSecret } = require('../src/server/auth');

  // Determine auth mode
  const useTunnel = !!flags.tunnel;
  let authMode = flags.auth || null;
  let token = flags.token || null;

  // Auto-enable token auth for tunnels (unless explicitly disabled with --auth none)
  if (useTunnel && !authMode) {
    authMode = 'token';
  }

  // Generate token if auth is enabled and none was provided
  if (authMode && authMode !== 'none' && !token) {
    token = generateToken();
  }

  const { parseAllowedHosts, isLoopbackHost } = require('../src/server/host-guard');
  const allowedHosts = flags['allowed-hosts'] !== undefined
    ? parseAllowedHosts(flags['allowed-hosts'])
    : undefined;

  const authOpts = {};
  if (token) {
    authOpts.token = token;
    authOpts.mode = authMode === 'paranoid' ? 'paranoid' : authMode === 'pin' ? 'pin' : null;
  }
  if (flags['trust-localhost']) {
    authOpts.trustLocalhost = true;
  }

  const gatewayEnabled = !!flags.gateway;

  const server = createServer({
    port: parseInt(flags.port) || 7890,
    host: typeof flags.host === 'string' ? flags.host : undefined,
    allowedHosts,
    allowUnauthenticatedNetwork: authMode === 'none',
    verbose: !!flags.verbose,
    auth: Object.keys(authOpts).length > 0 ? authOpts : undefined,
    gateway: gatewayEnabled ? {} : undefined,
  });

  // Set up PIN callback for terminal display
  if (authMode === 'pin') {
    const pin = generatePin();
    server.authState.pin = pin;
    server.authState.onPinRegenerated = (newPin) => {
      console.log(`\n  🔑 New PIN: ${newPin}\n`);
    };
  }

  // Set up TOTP for paranoid mode
  if (authMode === 'paranoid') {
    const os = require('os');
    const configPath = require('path').join(os.homedir(), '.config', 'polpo', 'totp.json');
    let secret = loadTotpSecret(configPath);
    const isNewSecret = !secret;
    if (!secret) {
      secret = generateTotpSecret();
      saveTotpSecret(configPath, secret);
    }
    const totpUri = buildTotpUri(secret, 'Polpo');
    const qrcode = require('qrcode-terminal');
    if (isNewSecret) {
      console.log('\n  ┌─────────────────────────────────────────────┐');
      console.log('  │  🔐 TOTP Setup — scan with AUTHENTICATOR APP │');
      console.log('  └─────────────────────────────────────────────┘\n');
    } else {
      console.log('\n  ┌─────────────────────────────────────────────┐');
      console.log('  │  🔐 TOTP — scan with AUTHENTICATOR APP      │');
      console.log('  └─────────────────────────────────────────────┘\n');
    }
    qrcode.generate(totpUri, { small: true }, (qr) => {
      const indented = qr.split('\n').map((line) => '    ' + line).join('\n');
      console.log(indented);
      console.log(`\n     Secret: ${secret}`);
      if (isNewSecret) {
        console.log('     Add to Google Authenticator, Authy, etc.');
      }
      console.log('');
    });
    server.authState.totpSecret = secret;
  }

  await server.start();

  // A link for the phone: it carries the single-use login token, which
  // only opens the dashboard page, never the agent token.
  const phoneLink = (base) => {
    const loginToken = server.authState.loginToken;
    return loginToken ? `${base}?token=${encodeURIComponent(loginToken)}` : base;
  };

  const networkHost = !isLoopbackHost(server.host);
  if (networkHost && !token) {
    console.log(`  ⚠️  No authentication on ${server.host} (--auth none): anyone who can reach this port can run commands on this machine.\n`);
  }

  if (flags['trust-localhost']) {
    console.log('  🏠 Localhost trusted — desktop browser at http://localhost:' + (parseInt(flags.port) || 7890) + ' (no auth)');
  }

  if (gatewayEnabled && server.gateway) {
    const { keyInfo } = server.gateway;
    console.log('  🛰  Gateway API enabled at /v1');
    if (keyInfo.isNew) {
      console.log('     Generated new API key (persisted to ~/.config/polpo/gateway.json):');
      console.log('     ' + keyInfo.key);
    } else {
      console.log('     Using ' + keyInfo.source + ' API key (see ~/.config/polpo/gateway.json)');
    }
  }

  const port = parseInt(flags.port) || 7890;
  let tunnel = null;
  // Held separately from `tunnel`: when the first attempt fails there is
  // no tunnel yet, but a retry is pending and shutdown must cancel it.
  let tunnelSupervisor = null;

  // Start tunnel if requested.
  //
  // The tunnel runs under a supervisor: quick-tunnel providers die with
  // their child process (crash, OOM, network partition) and Cloudflare
  // mints a NEW URL on every restart. Without supervision the tunnel
  // went silently dead and polpo kept advertising a URL that 404s. The
  // supervisor restarts with backoff and announces each new URL to the
  // dashboard (QR re-render) and to phones (web push, which reaches a
  // device that can no longer load the dashboard because push is
  // delivered by the platform, not through our tunnel).
  if (useTunnel) {
    try {
      const { startTunnel } = require('../src/tunnel/index');
      const { TunnelSupervisor } = require('../src/tunnel/supervisor');
      const { displayQR } = require('../src/tunnel/qr');
      // Runtime tunnel events carry a timestamp like every other log
      // line. Only the startup banner is printed plain.
      const tunnelLog = require('../src/util/logger').makeLogger('tunnel');

      // The tunnel dials a listener of its own, which never counts as
      // localhost, so --trust-localhost cannot let tunnel traffic in.
      const tunnelPort = await server.openTunnelListener();

      const supervisor = new TunnelSupervisor({
        startTunnel,
        tunnelOpts: {
          provider: flags.tunnel,
          port: tunnelPort,
          tunnelHost: flags['tunnel-host'],
          tunnelPort: flags['tunnel-port'] ? parseInt(flags['tunnel-port']) : undefined,
        },
      });
      tunnelSupervisor = supervisor;

      // Coalesce pushes: a flapping provider could otherwise fire one
      // notification per rotation and bury the user in alerts about
      // URLs that are already stale by the time they tap.
      const PUSH_COALESCE_MS = 5 * 60 * 1000;
      let lastPushAt = 0;
      // The URL from a successful first attempt arrives while start() is
      // still running and is printed by the startup banner below. Any URL
      // after that is news: either the tunnel finally came up after a
      // failed start, or it rotated.
      let startupDone = false;
      let announcedUrl = false;

      supervisor.on('url', ({ url }) => {
        // Store the BARE url — the /api/qr-codes route stitches the
        // token in at request time from the current authState.
        if (typeof server.setTunnelInfo === 'function') {
          server.setTunnelInfo({ url, provider: flags.tunnel || 'auto' });
        }

        if (!startupDone) return;   // the startup banner prints this one

        const firstUrl = !announcedUrl;
        announcedUrl = true;
        tunnel = { url, close: () => supervisor.stop() };
        tunnelLog.info(firstUrl ? `Tunnel active: ${url}` : `Tunnel URL changed: ${url}`);
        if (firstUrl && token) {
          // Same details the startup banner prints for a tunnel that came
          // up straight away.
          tunnelLog.info(`Auth enabled (mode: ${authMode || 'token'})`);
          if (authMode === 'pin') tunnelLog.info(`PIN: ${server.authState.pin}`);
        }
        displayQR(phoneLink(url));

        // Tell any connected dashboard to re-render its Mobile Setup QR.
        if (typeof server.broadcastToDashboards === 'function') {
          server.broadcastToDashboards({ type: 'tunnel:changed', url });
        }

        // Tell phones that just lost their connection. Push is delivered
        // out-of-band by the platform push service, so it lands even
        // though the old tunnel URL is dead.
        const now = Date.now();
        if (server.pushManager && (now - lastPushAt) > PUSH_COALESCE_MS) {
          lastPushAt = now;
          server.pushManager
            .sendToAll('Polpo tunnel changed', 'Tap to reconnect on the new URL.', 'tunnel-changed')
            .catch(() => {});
        }
      });

      // Fires inside start(), before the supervisor logs its first retry
      // delay, so the reason comes first in the log.
      supervisor.on('start-failed', ({ error }) => {
        tunnelLog.warn(`Tunnel failed: ${error}`);
        tunnelLog.warn('Retrying in the background; the URL and QR code will be printed here when it comes up.' +
          (networkHost ? ' The server is reachable on LAN meanwhile.' : ''));
      });

      // The tunnel died, or was found connected to nothing. Stop handing
      // out its URL right away: until now the QR code and /api/qr-codes
      // kept advertising a dead hostname for as long as the restart took,
      // or indefinitely when the death went unnoticed.
      supervisor.on('down', () => {
        tunnel = null;
        tunnelLog.warn('Tunnel down; restarting it. The tunnel QR code is hidden until a new URL is up.');
        if (typeof server.setTunnelInfo === 'function') server.setTunnelInfo(null);
        if (typeof server.broadcastToDashboards === 'function') {
          server.broadcastToDashboards({ type: 'tunnel:down' });
        }
      });

      supervisor.on('gave-up', () => {
        // The supervisor has already logged why, with the last error.
        tunnel = null;
        if (typeof server.setTunnelInfo === 'function') server.setTunnelInfo(null);
        if (typeof server.broadcastToDashboards === 'function') {
          server.broadcastToDashboards({ type: 'tunnel:down' });
        }
      });

      const started = await supervisor.start({ retryOnFailure: true });
      startupDone = true;
      if (started.url) {
        announcedUrl = true;
        tunnel = { url: supervisor.url, close: () => supervisor.stop() };

        // The QR carries the login token, never the agent token
        const tunnelUrl = phoneLink(tunnel.url);

        console.log(`  🌐 Tunnel active: ${tunnel.url}`);
        if (token) {
          console.log(`  🔒 Auth enabled (mode: ${authMode || 'token'})`);
          if (authMode === 'pin') {
            console.log(`  🔑 PIN: ${server.authState.pin}`);
          }
        }
        displayQR(tunnelUrl);
      }
      // Otherwise the failure was reported by the 'start-failed' handler
      // above and a retry is pending; LAN addresses print below.
    } catch (err) {
      // Only reached for errors outside the tunnel attempt itself (a bad
      // provider name, a module failing to load): start() no longer
      // rejects on a failed attempt, it retries.
      require('../src/util/logger').makeLogger('tunnel').error(`Tunnel failed: ${err.message}`);
      console.log(networkHost ? '  Server is still running on LAN.\n' : '  Server is still running on this machine.\n');
    }
  }

  // Print the addresses a phone can use. On loopback there are none: the
  // tunnel, when there is one, is the way in.
  if (!tunnel && networkHost) {
    try {
      const os = require('os');
      const addresses = [];
      if (server.host === '0.0.0.0' || server.host === '::') {
        const nets = os.networkInterfaces();
        for (const name of Object.keys(nets)) {
          for (const net of nets[name]) {
            if (net.family === 'IPv4' && !net.internal) {
              addresses.push(net.address);
            }
          }
        }
      } else {
        addresses.push(server.host.includes(':') ? `[${server.host}]` : server.host);
      }
      if (addresses.length > 0) {
        console.log('  📱 Open on your phone (same network):');
        addresses.forEach((addr) => {
          console.log(`     ${phoneLink(`http://${addr}:${port}`)}`);
        });
        if (token && authMode === 'pin') {
          console.log(`\n  🔑 PIN: ${server.authState.pin}`);
        }
        console.log('');
      }
    } catch (e) {
      // not critical
    }
  }

  // Print token for agent/bridge connections
  if (token) {
    console.log(`  🔑 Agent token: ${token}`);
    console.log('     Pass to agents: polpo session --server ws://host:port --token <token>');
    console.log('     Agents send it as an Authorization header. It is not the token in the phone link.\n');
  }

  // Write server info to a well-known file so bridges can auto-discover the token
  const serverInfoPath = require('path').join(require('os').homedir(), '.config', 'polpo', 'server.json');
  try {
    const fsNode = require('fs');
    const serverInfoDir = require('path').dirname(serverInfoPath);
    if (!fsNode.existsSync(serverInfoDir)) {
      fsNode.mkdirSync(serverInfoDir, { recursive: true, mode: 0o700 });
    }
    fsNode.writeFileSync(serverInfoPath, JSON.stringify({
      token: token || null,
      port,
      url: `ws://127.0.0.1:${port}`,
      pid: process.pid,
      startedAt: Date.now(),
    }), { mode: 0o600 });
    // Ensure permissions even if the file already existed
    fsNode.chmodSync(serverInfoPath, 0o600);
  } catch (e) {
    // not critical
  }

  function cleanupServerInfo() {
    try { require('fs').unlinkSync(serverInfoPath); } catch (e) {}
  }

  process.on('SIGINT', async () => {
    console.log('\n  Shutting down...');
    cleanupServerInfo();
    if (tunnelSupervisor) {
      try { tunnelSupervisor.stop(); } catch (e) { /* ignore */ }
    } else if (tunnel) {
      try { tunnel.close(); } catch (e) { /* ignore */ }
    }
    await server.stop();
    process.exit(0);
  });

  process.on('SIGTERM', async () => {
    cleanupServerInfo();
    if (tunnelSupervisor) {
      try { tunnelSupervisor.stop(); } catch (e) { /* ignore */ }
    } else if (tunnel) {
      try { tunnel.close(); } catch (e) { /* ignore */ }
    }
    await server.stop();
    process.exit(0);
  });
}

async function runAgent() {
  const { runStandalone } = require('../src/agent/index');
  await runStandalone({
    name: flags.name,
    type: flags.type,
    project: flags.project,
    serverUrl: flags.server ? flags.server : undefined,
  });
}

async function runSession() {
  const agentType = flags.agent || 'claude';
  const { createAgent } = require('../src/agent/agent-factory');
  const agent = createAgent(agentType, {
    name: flags.name,
    cwd: flags.cwd || process.cwd(),
    resumeSessionId: flags.resume || undefined,
    model: flags.model || undefined,
    permissionMode: flags.permissions || 'default',
    serverUrl: flags.server || undefined,
    token: flags.token || process.env.POLPO_TOKEN || undefined,
  });

  await agent.start();

  // Allow local stdin for testing
  if (process.stdin.isTTY) {
    const readline = require('readline');
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      if (line.trim()) {
        agent.sendPrompt(line.trim());
      }
    });
    console.error(`[${agentType}-agent] Local stdin active — type prompts here or use phone`);
  }

  process.on('SIGINT', () => {
    agent.stop();
    process.exit(0);
  });

  process.on('SIGTERM', () => {
    agent.stop();
    process.exit(0);
  });
}

function runBridge() {
  const { spawn } = require('child_process');
  const bridgePath = require('path').join(__dirname, '..', 'src', 'hooks', 'bridge.js');
  const child = spawn('node', [bridgePath, ...args.slice(1)], {
    stdio: 'inherit',
    env: process.env,
  });
  child.on('exit', (code) => process.exit(code || 0));
  process.on('SIGINT', () => child.kill('SIGINT'));
  process.on('SIGTERM', () => child.kill('SIGTERM'));
}

function printHooks() {
  const path = require('path');
  const polpoDir = path.resolve(__dirname, '..');
  const hooksDir = path.join(polpoDir, 'src', 'hooks');

  const config = {
    hooks: {
      PreToolUse: [
        {
          matcher: '',
          command: `node ${path.join(hooksDir, 'pre-tool-use.js')}`,
        },
      ],
      PostToolUse: [
        {
          matcher: '',
          command: `node ${path.join(hooksDir, 'post-tool-use.js')}`,
        },
      ],
      Notification: [
        {
          matcher: '',
          command: `node ${path.join(hooksDir, 'notification.js')}`,
        },
      ],
      UserPromptSubmit: [
        {
          matcher: '',
          command: `node ${path.join(hooksDir, 'user-prompt-submit.js')}`,
        },
      ],
    },
  };

  console.log('\n  Add this to your Claude Code settings.json (~/.claude/settings.json):\n');
  console.log(JSON.stringify(config, null, 2));
  console.log('\n  Or for phone-based approval mode, set POLPO_APPROVE=1 in the PreToolUse command:');
  console.log(`  "command": "POLPO_APPROVE=1 node ${path.join(hooksDir, 'pre-tool-use.js')}"\n`);

  console.log('  To let messages from other agents reach the Claude sessions you run in VSCode or a terminal');
  console.log('  (POLPO_GATEWAY_MESSAGES=1 and POLPO_GATEWAY_MESSAGES_DESK=1), add these SessionStart and Stop hooks as well:\n');
  console.log(JSON.stringify(deskInboxHook(hooksDir), null, 2));
  console.log('\n  It waits in the background when a session opens and after each turn, and wakes the session when polpo hands it a message.\n');
}

/** The hooks that deliver messages to desk sessions (src/hooks/desk-inbox.sh). */
function deskInboxHook(hooksDir) {
  const path = require('path');
  const entry = () => [
    {
      hooks: [
        {
          type: 'command',
          command: path.join(hooksDir, 'desk-inbox.sh'),
          asyncRewake: true,
          // The script stops waiting at 3500 s, under this limit.
          timeout: 3600,
        },
      ],
    },
  ];
  // Stop: after each turn. SessionStart: as soon as a session opens or is
  // resumed, so a reloaded VSCode window takes messages before its next
  // turn.
  return { hooks: { SessionStart: entry(), Stop: entry() } };
}

// ---- `polpo profile` ----
//
// Runs the Builder Profile analyzer locally and prints a compact human
// summary. Nothing leaves the machine. With --json, emits the raw JSON
// for piping into other tools.
async function runProfile() {
  const { analyzeProfile } = require('../src/server/profile-analyzer');
  const days = clampInt(parseInt(flags.days, 10), 1, 365, 90);
  const validAgents = ['all', 'claude', 'codex', 'gemini', 'opencode', 'pi', 'goose'];
  const agent = validAgents.includes((flags.agent || '').toLowerCase())
    ? flags.agent.toLowerCase()
    : 'all';

  const data = await analyzeProfile({ days, source: agent });

  if (flags.json) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }

  const dims = data.dimensions || {};
  const order = ['steering', 'execution', 'engineering', 'productInstinct', 'planning'];
  const labels = {
    steering: 'Steering',
    execution: 'Execution',
    engineering: 'Engineering',
    productInstinct: 'Product',
    planning: 'Planning',
  };

  console.log('');
  console.log('  🐙 Polpo Builder Profile (' + days + ' days, ' + agent + ')');
  console.log('');
  console.log('  ' + (data.archetype && data.archetype.name ? data.archetype.name : 'Unknown'));
  if (data.archetype && data.archetype.blurb) {
    console.log('  ' + wrapForTerminal(data.archetype.blurb, 70, '  '));
  }
  console.log('');
  for (const k of order) {
    const v = Math.max(0, Math.min(100, Math.round(Number(dims[k]) || 0)));
    const bar = drawBar(v, 24);
    const label = (labels[k] || k).padEnd(13);
    console.log('  ' + label + bar + ' ' + String(v).padStart(3));
  }
  console.log('');

  const a = data.activity || {};
  const t = data.tools || {};
  const s = data.shell || {};
  const lines = [
    ['Sessions', String(a.totalSessions || 0) + ' (analyzed: ' + (a.analyzedSessions || 0) + ')'],
    ['Active days', String(a.activeDays || 0) + ' / ' + String(a.spanDays || 0)],
    ['Sessions / day', String(a.sessionsPerActiveDay || 0)],
    ['Peak hour', a.peakHour != null ? String(a.peakHour) + ':00' : '—'],
    ['Peak day', a.peakDay || '—'],
    ['Tool calls', String(t.total || 0)],
    ['Shell runs', String(s.total || 0)],
    ['Git commits', String(s.gitCommits || 0)],
    ['Test runs', String(s.testRuns || 0)],
  ];
  const labelW = Math.max.apply(null, lines.map(l => l[0].length));
  for (const l of lines) console.log('  ' + l[0].padEnd(labelW + 2) + l[1]);
  console.log('');
  if (data.generatedAt) {
    console.log('  Generated: ' + new Date(data.generatedAt).toLocaleString());
  }
  console.log('');
}

function clampInt(n, min, max, fallback) {
  if (!Number.isFinite(n)) return fallback;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function drawBar(value, width) {
  const filled = Math.round((value / 100) * width);
  return '[' + '█'.repeat(filled) + '·'.repeat(width - filled) + ']';
}

function wrapForTerminal(text, width, indent) {
  const words = String(text).split(/\s+/);
  const lines = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > width) {
      if (cur) lines.push(cur.trim());
      cur = w;
    } else {
      cur = (cur + ' ' + w).trim();
    }
  }
  if (cur) lines.push(cur.trim());
  return lines.join('\n' + indent);
}

function runCampaign() {
  const { CampaignStore } = require('../src/campaign/store');
  const { readLedger } = require('../src/campaign/ledger');
  const { exportCampaign } = require('../src/campaign/export');
  const { ID_RE } = require('../src/campaign/definition');
  const store = new CampaignStore();
  const sub = args[1];
  const id = args[2];

  if (sub === 'list' || sub === undefined) {
    const all = store.loadAll();
    if (!all.length) {
      console.log('No campaigns in ' + store.root);
      return;
    }
    for (const c of all) {
      console.log(c.id.padEnd(28) + ' ' + String(c.status).padEnd(20) + ' ' + c.cwd);
    }
    return;
  }
  if (!id || !ID_RE.test(id)) {
    console.error('Usage: polpo campaign ' + sub + ' <campaign-id>');
    process.exit(1);
  }
  if (sub === 'verify') {
    const r = readLedger(store.ledgerPath(id));
    if (!r.entries.length) {
      console.error('No ledger for campaign ' + id);
      process.exit(1);
    }
    if (r.ok) {
      console.log('Ledger of ' + id + ': ' + r.entries.length + ' entries, chain intact (last ' + r.lastHash.slice(0, 16) + ').');
    } else {
      console.error('Ledger of ' + id + ': the chain breaks at entry ' + r.brokenAt + '.');
      process.exit(2);
    }
    return;
  }
  if (sub === 'export') {
    const out = typeof flags.out === 'string' ? flags.out : require('path').join(process.cwd(), 'campaign-' + id);
    const r = exportCampaign(id, require('path').resolve(out), { store });
    console.log('Wrote ' + r.manifest);
    console.log('Wrote ' + r.steering);
    if (!r.chainOk) console.error('Warning: the ledger chain breaks at entry ' + r.brokenAt + '.');
    return;
  }
  console.error('Unknown campaign command: ' + sub);
  process.exit(1);
}

async function runGateway() {
  // Headless gateway: dashboard routes still exist (one process, one port)
  // but we don't print the phone URL or open a tunnel. The dashboard
  // continues to be reachable on localhost for local oversight.
  flags.gateway = true;
  await runServer();
}

switch (command) {
  case 'server':
    runServer().catch((err) => {
      console.error('Failed to start server:', err.message);
      process.exit(1);
    });
    break;

  case 'gateway':
    runGateway().catch((err) => {
      console.error('Failed to start gateway:', err.message);
      process.exit(1);
    });
    break;

  case 'session':
    runSession().catch((err) => {
      console.error('Failed to start session:', err.message);
      process.exit(1);
    });
    break;

  case 'agent':
    runAgent().catch((err) => {
      console.error('Failed to start agent:', err.message);
      process.exit(1);
    });
    break;

  case 'bridge':
    runBridge();
    break;

  case 'hooks':
    printHooks();
    break;

  case 'campaign':
    try {
      runCampaign();
    } catch (err) {
      console.error('Campaign command failed:', err && err.message);
      process.exit(1);
    }
    break;

  case 'profile':
    runProfile().catch((err) => {
      console.error('Failed to generate profile:', err && err.message);
      process.exit(1);
    });
    break;

  case '--version':
  case '-v':
    console.log(`polpo v${version}`);
    break;

  case 'help':
  case '--help':
  case '-h':
  case undefined:
    printHelp();
    break;

  default:
    console.error(`Unknown command: ${command}`);
    printHelp();
    process.exit(1);
}
