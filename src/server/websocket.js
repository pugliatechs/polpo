const WebSocket = require('ws');
const url = require('url');
const { validateWsAuth } = require('./auth');
const InstanceManager = require('./instances');
const { JsonlWatcher } = require('./jsonl-watcher');
const { CodexJsonlAdapter } = require('./codex-jsonl-adapter');
const { GeminiJsonAdapter } = require('./gemini-json-adapter');
const { SessionScanner } = require('./session-scanner');
const { CodexScanner } = require('./codex-scanner');
const { GeminiScanner } = require('./gemini-scanner');
const { OpencodeScanner } = require('./opencode-scanner');
const { PiScanner } = require('./pi-scanner');
const { PiJsonlAdapter } = require('./pi-jsonl-adapter');
const { GooseScanner } = require('./goose-scanner');
const { SessionController, transcriptActivity, readTranscriptTail } = require('./session-control');

// Upper bound on the background-task count an agent may report; anything
// larger is not a real count and is dropped.
const MAX_BACKGROUND_TASKS = 1000;

/**
 * Decide on an upgrade before it is accepted.
 *
 * Host first: a DNS rebinding page sends a Host polpo does not expect
 * (see host-guard.js). Then Origin: browsers always send it on a
 * WebSocket upgrade, and a page at https://evil.com opening
 * ws://localhost:7890 has an Origin that does not match the Host.
 * Non-browser clients (agents) send no Origin and pass this step.
 * Authentication runs afterwards, on the accepted connection, so the
 * close codes the clients know (4001) stay as they are.
 */
function checkUpgrade(req, hostGuard) {
  if (hostGuard && !hostGuard.allowsUpgrade(req)) {
    return { ok: false, code: 421, message: 'Unexpected Host header' };
  }
  const origin = req.headers['origin'];
  if (origin) {
    let originHost;
    try {
      originHost = new URL(origin).host;
    } catch {
      return { ok: false, code: 403, message: 'Invalid origin' };
    }
    if (originHost !== req.headers['host']) {
      return { ok: false, code: 403, message: 'Origin not allowed' };
    }
  }
  return { ok: true };
}

function setupWebSocket(server, instanceManager, getAuthState, pushManager, outboxManager, sessionController, opts = {}) {
  // Prompts from the dashboard go through the same controller as the
  // HTTP API and the gateway; index.js passes the shared instance.
  const controller = sessionController || new SessionController({ instanceManager, outboxManager, getAuthState });

  const wss = new WebSocket.Server({
    server,
    verifyClient: (info, done) => {
      const verdict = checkUpgrade(info.req, opts.hostGuard);
      if (verdict.ok) done(true);
      else done(false, verdict.code, verdict.message);
    },
  });
  // Further listeners for the same app (index.js: loopback beside a LAN
  // address, the tunnel listener). handleUpgrade runs verifyClient as well.
  function attachServer(extra) {
    extra.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    });
  }
  for (const extra of opts.extraServers || []) attachServer(extra);
  wss.attachServer = attachServer;

  // Track mobile/browser clients
  const dashboardClients = new Set();

  // Track JSONL file watchers: instanceId -> JsonlWatcher
  const activeWatchers = new Map();

  // Track session-to-instance mapping for auto-discovered sessions
  const sessionToInstance = new Map(); // sessionId -> instanceId

  // ---- Heartbeat: ping dashboard clients every 30s ----
  const HEARTBEAT_INTERVAL = 30000;
  const heartbeatTimer = setInterval(function () {
    for (const client of dashboardClients) {
      if (client._isAlive === false) {
        dashboardClients.delete(client);
        client.terminate();
        continue;
      }
      client._isAlive = false;
      client.ping();
    }
  }, HEARTBEAT_INTERVAL);
  wss.on('close', function () { clearInterval(heartbeatTimer); });

  function broadcastToDashboards(message) {
    const data = JSON.stringify(message);
    for (const client of dashboardClients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(data);
      }
    }
  }

  // Forward all instance events to dashboard clients.
  //
  // Internal instances are skipped here as well as in getAll(). The
  // snapshot path filters them, but these live events would otherwise
  // still make one appear in the sidebar the moment it registers.
  instanceManager.on('instance:registered', (instance) => {
    if (InstanceManager.isInternalInstance(instance)) return;
    broadcastToDashboards({
      type: 'instance:registered',
      instance: {
        id: instance.id,
        name: instance.name,
        type: instance.type,
        project: instance.project,
        cwd: instance.cwd,
        status: instance.status,
        registeredAt: instance.registeredAt,
        sessionId: instance.sessionId,
        canReceivePrompts: instance.canReceivePrompts,
        firstPrompt: instance.firstPrompt,
        agentType: instance.agentType,
        // Origin tag ('gateway:<client>', 'mind:<goalId-tail>', or null).
        // Required so the dashboard's sidebar grouping can identify
        // arms registered AFTER the dashboard connected (the snapshot
        // path already carries source via instanceManager.getAll()).
        source: instance.source,
      },
    });
  });

  instanceManager.on('instance:disconnected', (instance) => {
    if (InstanceManager.isInternalInstance(instance)) return;
    broadcastToDashboards({
      type: 'instance:disconnected',
      instanceId: instance.id,
    });

    // Clean up JSONL watcher
    const watcher = activeWatchers.get(instance.id);
    if (watcher) {
      watcher.close();
      activeWatchers.delete(instance.id);
    }
  });

  instanceManager.on('instance:status', (data) => {
    broadcastToDashboards({ type: 'instance:status', ...data });
    // Push notification on task completion
    if (pushManager && data.status === 'idle') {
      const inst = instanceManager.get(data.id);
      const name = inst ? (inst.name || 'Agent') : 'Agent';
      pushManager.sendToAll('Task Complete', name + ' finished.', 'done-' + data.id);
    }
    // Outbox: when an instance with outbox enabled goes idle, diff
    // the dir against the previous snapshot and broadcast any newly-
    // produced files so the dashboard can render download chips on
    // the most recent assistant message.
    if (outboxManager && data.status === 'idle' && outboxManager.isEnabled(data.id)) {
      const added = outboxManager.diffSinceLastIdle(data.id);
      if (added.length > 0) {
        broadcastToDashboards({
          type: 'outbox_update',
          instanceId: data.id,
          newFiles: added,
          files: outboxManager.list(data.id),
        });
      }
    }
  });

  instanceManager.on('instance:message', (data) => {
    broadcastToDashboards({ type: 'instance:message', ...data });
    // (v1.2.2 removed the cost-aggregation widget — only Claude API
    // ran through this pipeline and the value was misleading for
    // every other agent, plus for Claude subscription users. The
    // `turn_complete` system message itself still flows through to
    // the dashboard so the conversation shows turn counts; we just
    // don't persist or aggregate cost_usd here anymore.)
  });

  instanceManager.on('instance:approval', (data) => {
    broadcastToDashboards({ type: 'instance:approval', ...data });
    // Push notification for approval requests
    if (pushManager && data.approval) {
      const inst = instanceManager.get(data.id);
      const name = inst ? (inst.name || 'Agent') : 'Agent';
      const tool = data.approval.tool || 'action';
      pushManager.sendToAll('Approval Required', name + ' needs approval for ' + tool, 'approval-' + data.id);
    }
  });

  instanceManager.on('instance:autoApprove', (data) => {
    broadcastToDashboards({ type: 'instance:autoApprove', ...data });
  });

  // Who may drive a session changed: taken over, or handed back after
  // someone picked it up again in VSCode or a terminal.
  instanceManager.on('instance:title', (data) => {
    const inst = instanceManager.get(data.id);
    if (inst && InstanceManager.isInternalInstance(inst)) return;
    broadcastToDashboards({ type: 'instance:title', ...data });
  });

  instanceManager.on('instance:control', (data) => {
    const inst = instanceManager.get(data.id);
    if (inst && InstanceManager.isInternalInstance(inst)) return;
    broadcastToDashboards({ type: 'instance:control', ...data });
  });

  instanceManager.on('instance:session_info', (data) => {
    broadcastToDashboards({ type: 'instance:session_info', ...data });

    // If the scanner already registered a duplicate for this sessionId
    // (race: scanner discovered the JSONL before agent's session_info arrived),
    // unregister the scanner's instance and replace it with the agent-owned one.
    if (data.sessionId && sessionToInstance.has(data.sessionId)) {
      const prevId = sessionToInstance.get(data.sessionId);
      if (prevId && prevId !== data.id) {
        instanceManager.unregister(prevId);
      }
    }

    // Record in sessionToInstance so the auto-discovery scanner
    // won't register a duplicate instance for the same session
    if (data.sessionId) {
      sessionToInstance.set(data.sessionId, data.id);
    }

    // Start watching the JSONL file for this instance
    const inst = instanceManager.get(data.id);
    const agentType = inst ? inst.agentType : 'claude';
    startWatcherForInstance(data.id, data.transcriptPath, agentType);
  });

  /**
   * Start a file watcher for an instance (shared by hook-bridge and auto-discovery).
   * Uses CodexJsonlAdapter for Codex, GeminiJsonAdapter for Gemini, JsonlWatcher for Claude.
   */
  function startWatcherForInstance(instanceId, transcriptPath, agentType) {
    // OpenCode has no transcript file — data comes from SQLite or the spawned process
    if (!transcriptPath || activeWatchers.has(instanceId) || agentType === 'opencode') return;

    const watcher = agentType === 'codex'
      ? new CodexJsonlAdapter(transcriptPath)
      : agentType === 'gemini'
        ? new GeminiJsonAdapter(transcriptPath)
        : agentType === 'pi'
          ? new PiJsonlAdapter(transcriptPath)
          : new JsonlWatcher(transcriptPath);
    activeWatchers.set(instanceId, watcher);

    watcher.on('message', (msg) => {
      instanceManager.addMessage(instanceId, msg);
    });

    watcher.on('message_update', (update) => {
      broadcastToDashboards({
        type: 'instance:message_update',
        id: instanceId,
        ...update,
      });
    });

    watcher.on('status', (status) => {
      instanceManager.updateStatus(instanceId, status);
    });

    watcher.on('error', () => {});

    // Gemini sessions are short-lived (one-shot) — the JSON file may already
    // contain the full conversation by the time the watcher starts.
    // For Claude/Codex, catchUp is false because the phone loads history via
    // the session history API and JSONL files can be very large.
    const shouldCatchUp = agentType === 'gemini';
    watcher.start({ catchUp: shouldCatchUp });
  }

  // --- Auto-discovery: scan for active JSONL sessions ---
  // A desk session whose inbox hook is running stays, however quiet.
  const scanner = new SessionScanner({ keepAlive: opts.keepDeskSession || null });

  scanner.on('session:discovered', (data) => {
    const { sessionId, transcriptPath, cwd, projectName, firstPrompt } = data;

    // Don't duplicate if a bridge already registered this session
    if (sessionToInstance.has(sessionId)) return;

    const instance = instanceManager.register({
      name: firstPrompt || projectName,
      type: 'vscode',
      project: projectName,
      cwd,
      sessionId,
      transcriptPath,
      firstPrompt: firstPrompt || null,
      canReceivePrompts: false, // auto-discovered, no agent socket
    });

    sessionToInstance.set(sessionId, instance.id);
    // Start from what the transcript says. Assuming 'busy' left a session
    // found just after its last turn showing busy until you typed again,
    // since the watcher only sees what is written after it starts, and
    // a busy session cannot be taken over.
    const activity = transcriptActivity(readTranscriptTail(transcriptPath));
    instanceManager.updateStatus(instance.id, activity.state === 'idle' ? 'idle' : 'busy');

    // Start watching the JSONL file
    startWatcherForInstance(instance.id, transcriptPath, 'claude');
  });

  scanner.on('session:inactive', (data) => {
    const instanceId = sessionToInstance.get(data.sessionId);
    if (instanceId) {
      instanceManager.updateStatus(instanceId, 'disconnected');
      instanceManager.unregister(instanceId);
      sessionToInstance.delete(data.sessionId);
    }
  });

  scanner.start();

  // --- Codex auto-discovery: scan for active Codex sessions ---
  const codexScanner = new CodexScanner();

  codexScanner.on('session:discovered', (data) => {
    const { sessionId, transcriptPath, cwd, projectName, firstPrompt } = data;

    if (sessionToInstance.has(sessionId)) return;

    const instance = instanceManager.register({
      name: firstPrompt || projectName || 'Codex',
      type: 'terminal',
      project: projectName || 'codex',
      cwd,
      sessionId,
      transcriptPath,
      firstPrompt: firstPrompt || null,
      canReceivePrompts: false,
      agentType: 'codex',
    });

    sessionToInstance.set(sessionId, instance.id);
    instanceManager.updateStatus(instance.id, 'busy');

    startWatcherForInstance(instance.id, transcriptPath, 'codex');
  });

  codexScanner.on('session:inactive', (data) => {
    const instanceId = sessionToInstance.get(data.sessionId);
    if (instanceId) {
      instanceManager.updateStatus(instanceId, 'disconnected');
      instanceManager.unregister(instanceId);
      sessionToInstance.delete(data.sessionId);
    }
  });

  codexScanner.start();

  // --- Gemini auto-discovery: scan for active Gemini sessions ---
  const geminiScanner = new GeminiScanner();

  geminiScanner.on('session:discovered', (data) => {
    const { sessionId, transcriptPath, cwd, projectName, firstPrompt } = data;

    if (sessionToInstance.has(sessionId)) return;

    const instance = instanceManager.register({
      name: firstPrompt || projectName || 'Gemini',
      type: 'terminal',
      project: projectName || 'gemini',
      cwd,
      sessionId,
      transcriptPath,
      firstPrompt: firstPrompt || null,
      canReceivePrompts: false,
      agentType: 'gemini',
    });

    sessionToInstance.set(sessionId, instance.id);
    instanceManager.updateStatus(instance.id, 'busy');

    startWatcherForInstance(instance.id, transcriptPath, 'gemini');
  });

  geminiScanner.on('session:inactive', (data) => {
    const instanceId = sessionToInstance.get(data.sessionId);
    if (instanceId) {
      instanceManager.updateStatus(instanceId, 'disconnected');
      instanceManager.unregister(instanceId);
      sessionToInstance.delete(data.sessionId);
    }
  });

  geminiScanner.start();

  // --- OpenCode auto-discovery: poll SQLite for active sessions ---
  const opencodeScanner = new OpencodeScanner();

  opencodeScanner.on('session:discovered', (data) => {
    const { sessionId, cwd, projectName, firstPrompt } = data;

    if (sessionToInstance.has(sessionId)) return;

    const instance = instanceManager.register({
      name: firstPrompt || projectName || 'OpenCode',
      type: 'terminal',
      project: projectName || 'opencode',
      cwd,
      sessionId,
      transcriptPath: null,
      firstPrompt: firstPrompt || null,
      canReceivePrompts: false,
      agentType: 'opencode',
    });

    sessionToInstance.set(sessionId, instance.id);
    instanceManager.updateStatus(instance.id, 'busy');
    // No file watcher — OpenCode sessions are in SQLite, not transcript files
  });

  opencodeScanner.on('session:inactive', (data) => {
    const instanceId = sessionToInstance.get(data.sessionId);
    if (instanceId) {
      instanceManager.updateStatus(instanceId, 'disconnected');
      instanceManager.unregister(instanceId);
      sessionToInstance.delete(data.sessionId);
    }
  });

  opencodeScanner.start();

  // --- Pi auto-discovery: scan for active Pi sessions ---
  const piScanner = new PiScanner();

  piScanner.on('session:discovered', (data) => {
    const { sessionId, transcriptPath, cwd, projectName, firstPrompt } = data;

    if (sessionToInstance.has(sessionId)) return;

    const instance = instanceManager.register({
      name: firstPrompt || projectName || 'Pi',
      type: 'terminal',
      project: projectName || 'pi',
      cwd,
      sessionId,
      transcriptPath,
      firstPrompt: firstPrompt || null,
      canReceivePrompts: false,
      agentType: 'pi',
    });

    sessionToInstance.set(sessionId, instance.id);
    instanceManager.updateStatus(instance.id, 'busy');

    startWatcherForInstance(instance.id, transcriptPath, 'pi');
  });

  piScanner.on('session:inactive', (data) => {
    const instanceId = sessionToInstance.get(data.sessionId);
    if (instanceId) {
      instanceManager.updateStatus(instanceId, 'disconnected');
      instanceManager.unregister(instanceId);
      sessionToInstance.delete(data.sessionId);
    }
  });

  piScanner.start();

  // --- Goose auto-discovery: poll SQLite for active sessions ---
  const gooseScanner = new GooseScanner();

  gooseScanner.on('session:discovered', (data) => {
    const { sessionId, cwd, projectName, firstPrompt } = data;

    if (sessionToInstance.has(sessionId)) return;

    const instance = instanceManager.register({
      name: firstPrompt || projectName || 'Goose',
      type: 'terminal',
      project: projectName || 'goose',
      cwd,
      sessionId,
      transcriptPath: null, // Goose uses SQLite, not transcript files
      firstPrompt: firstPrompt || null,
      canReceivePrompts: false,
      agentType: 'goose',
    });

    sessionToInstance.set(sessionId, instance.id);
    instanceManager.updateStatus(instance.id, 'busy');
  });

  gooseScanner.on('session:inactive', (data) => {
    const instanceId = sessionToInstance.get(data.sessionId);
    if (instanceId) {
      instanceManager.updateStatus(instanceId, 'disconnected');
      instanceManager.unregister(instanceId);
      sessionToInstance.delete(data.sessionId);
    }
  });

  gooseScanner.start();

  wss.on('connection', (ws, req) => {
    // Host and Origin were checked before the upgrade (checkUpgrade).
    const authState = typeof getAuthState === 'function' ? getAuthState() : getAuthState;
    if (!validateWsAuth(authState, req)) {
      ws.close(4001, 'Unauthorized');
      return;
    }

    const params = url.parse(req.url, true).query;
    const role = params.role; // 'dashboard' or 'agent'
    const instanceId = params.instanceId;

    if (role === 'dashboard') {
      // Mobile/browser dashboard client
      ws._isAlive = true;
      ws.on('pong', function () { ws._isAlive = true; });
      dashboardClients.add(ws);

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw);
          // Application-level ping/pong for detecting dead connections on mobile
          if (msg.type === 'ping') {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'pong' }));
            }
            return;
          }
          handleDashboardMessage(msg, instanceManager, controller, broadcastToDashboards);
        } catch (e) {
          // ignore malformed messages
        }
      });

      ws.on('close', () => {
        dashboardClients.delete(ws);
      });

      // Send current state snapshot
      ws.send(
        JSON.stringify({
          type: 'snapshot',
          instances: instanceManager.getAll(),
        })
      );
    } else if (role === 'agent' && instanceId) {
      // Agent running alongside a Claude Code instance
      instanceManager.setAgentSocket(instanceId, ws);
      instanceManager.updateStatus(instanceId, 'idle');

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw);
          handleAgentMessage(instanceId, msg, instanceManager, activeWatchers, opts.browserGuard || null);
        } catch (e) {
          // ignore malformed messages
        }
      });

      ws.on('close', () => {
        instanceManager.updateStatus(instanceId, 'disconnected');
        instanceManager.setAgentSocket(instanceId, null);
      });
    } else {
      ws.close(4000, 'Missing role or instanceId parameter');
    }
  });

  // Expose scanners for cleanup
  wss.scanner = scanner;
  wss.adoptClaudeSession = (sessionId) => scanner.adopt(sessionId);
  wss.codexScanner = codexScanner;
  wss.geminiScanner = geminiScanner;
  wss.opencodeScanner = opencodeScanner;
  wss.piScanner = piScanner;
  wss.gooseScanner = gooseScanner;
  // Exposed so callers outside the websocket module (e.g. the tunnel
  // supervisor announcing a rotated URL) can push an event to every
  // connected dashboard without reaching into module internals.
  wss.broadcastToDashboards = broadcastToDashboards;

  return wss;
}

function handleDashboardMessage(msg, instanceManager, controller, broadcastToDashboards) {
  switch (msg.type) {
    case 'send_prompt': {
      // Send a user prompt to an instance. The controller prepends the
      // outbox directive when the session has one, mirrors the original
      // text into the conversation, and refuses a prompt into a session
      // that was picked up again elsewhere since polpo took it over.
      //
      // `clientMsgId`, when present, is a UUID the dashboard generated
      // for its optimistic local render. It is round-tripped through the
      // logged message so the dashboard can reconcile its pending bubble,
      // and echoed on a refusal so it can mark that bubble failed at once.
      const { instanceId, text, attachments, clientMsgId } = msg;
      const out = controller.sendPrompt(instanceId, text, {
        source: 'mobile',
        attachments: attachments || [],
        clientMsgId,
      });
      if (!out.ok && typeof broadcastToDashboards === 'function') {
        broadcastToDashboards({
          type: 'prompt_refused',
          instanceId,
          clientMsgId: typeof clientMsgId === 'string' ? clientMsgId : null,
          error: out.error,
          message: out.message,
        });
      }
      break;
    }
    case 'approve': {
      // Approve a pending tool/action
      const { instanceId } = msg;
      instanceManager.sendToAgent(instanceId, { type: 'approve' });
      instanceManager.clearPendingApproval(instanceId);
      break;
    }
    case 'reject': {
      const { instanceId } = msg;
      instanceManager.sendToAgent(instanceId, { type: 'reject' });
      instanceManager.clearPendingApproval(instanceId);
      break;
    }
    case 'abort': {
      const { instanceId } = msg;
      instanceManager.sendToAgent(instanceId, { type: 'abort' });
      instanceManager.updateStatus(instanceId, 'idle');
      break;
    }
    case 'pause': {
      const { instanceId } = msg;
      instanceManager.sendToAgent(instanceId, { type: 'pause' });
      instanceManager.updateStatus(instanceId, 'paused');
      break;
    }
    case 'resume': {
      const { instanceId } = msg;
      instanceManager.sendToAgent(instanceId, { type: 'resume' });
      instanceManager.updateStatus(instanceId, 'busy');
      break;
    }
  }
}

function handleAgentMessage(instanceId, msg, instanceManager, activeWatchers, browserGuard) {
  switch (msg.type) {
    case 'browser_tabs':
      // Where each tab of a browser session is now, from a tool result's
      // Tab Context. Only for this connection's own instance, and only
      // when it is a browser session; observeTabs checks every entry.
      if (browserGuard && (Array.isArray(msg.tabs) || msg.tabs === null)) browserGuard.observeTabs(instanceId, msg.tabs);
      break;
    case 'status':
      // If JSONL watcher is active, it provides status via stop_reason detection
      if (!activeWatchers.has(instanceId)) {
        // Only a short, known token is forwarded: this value comes from
        // the agent process and ends up in chat and in reasoner prompts.
        const stopReason = typeof msg.stopReason === 'string' && /^[a-z_]{1,32}$/.test(msg.stopReason)
          ? msg.stopReason
          : null;
        // How much background work the agent still has running; a small
        // non-negative integer or nothing.
        const backgroundTasks = Number.isInteger(msg.backgroundTasks)
          && msg.backgroundTasks >= 0 && msg.backgroundTasks <= MAX_BACKGROUND_TASKS
          ? msg.backgroundTasks
          : null;
        instanceManager.updateStatus(instanceId, msg.status, { stopReason, backgroundTasks });
      }
      break;
    case 'message':
      // If JSONL watcher is active, skip hook-delivered messages (watcher provides them)
      if (!activeWatchers.has(instanceId)) {
        instanceManager.addMessage(instanceId, msg.message);
      }
      break;
    case 'approval_request':
      instanceManager.setPendingApproval(instanceId, {
        tool: msg.tool,
        description: msg.description,
        command: msg.command,
      });
      break;
    case 'session_info':
      instanceManager.setSessionInfo(instanceId, msg.sessionId, msg.transcriptPath);
      break;
    case 'output':
      // If JSONL watcher is active, skip hook-based output (JSONL provides full content)
      if (!activeWatchers.has(instanceId)) {
        instanceManager.addMessage(instanceId, {
          role: 'assistant',
          content: msg.content,
          contentType: msg.contentType || 'text',
        });
      }
      break;
  }
}

module.exports = { setupWebSocket, checkUpgrade };
