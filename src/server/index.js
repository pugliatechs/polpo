const http = require('http');
const express = require('express');
const path = require('path');
const InstanceManager = require('./instances');
const { createApiRouter } = require('./api');
const { setupWebSocket } = require('./websocket');
const { SessionController, parseAllowedPermissionModes } = require('./session-control');
const { PendingApprovals } = require('./approvals');
const { BrowserGuard, loadSiteConfig, defaultSiteFile, parseGrantMaxMinutes } = require('./browser-guard');
const { parseMaxBytes: parseScreenshotMaxBytes } = require('./browser-screenshot');
const { CampaignManager } = require('../campaign');
const { parseAgentMay } = require('../campaign/decisions');
const { defaultBudgets } = require('../campaign/definition');
const {
  AuthState,
  generateToken,
  createAuthMiddleware,
  createStaticAuthMiddleware,
  validateSession,
  createSession,
  setSessionCookie,
  verifyPin,
  matchTotpStep,
} = require('./auth');
const { EndorseGuard } = require('./endorse-guard');
const { PushManager } = require('./push');
const { createHostGuard, isLoopbackHost, parseAllowedHosts } = require('./host-guard');
const { makeLogger } = require('../util/logger');

const log = makeLogger('polpo');

/**
 * Simple in-memory rate limiter.
 * @param {number} windowMs - Time window in milliseconds
 * @param {number} max      - Max requests per window per IP
 */
function rateLimit(windowMs, max) {
  const hits = new Map(); // ip -> { count, resetAt }
  // Periodic cleanup to prevent memory leak
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of hits) {
      if (now > entry.resetAt) hits.delete(ip);
    }
  }, windowMs * 2);
  cleanup.unref();

  return (req, res, next) => {
    const ip = req.ip || req.socket.remoteAddress;
    const now = Date.now();
    let entry = hits.get(ip);
    if (!entry || now > entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(ip, entry);
    }
    entry.count++;
    if (entry.count > max) {
      res.set('Retry-After', Math.ceil((entry.resetAt - now) / 1000));
      return res.status(429).json({ error: 'Too many requests' });
    }
    next();
  };
}

const DEFAULT_HOST = '127.0.0.1';

function listenOn(srv, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    srv.once('error', onError);
    srv.listen(port, host, () => {
      srv.removeListener('error', onError);
      resolve(srv.address());
    });
  });
}
// Addresses that already cover loopback when polpo listens on them.
const WILDCARD_HOSTS = new Set(['0.0.0.0', '::']);

function needsLoopbackListener(host) {
  return !isLoopbackHost(host) && !WILDCARD_HOSTS.has(String(host));
}

function createServer(options = {}) {
  // 0 is a real value (any free port), so only a missing port falls back.
  const port = options.port !== undefined && options.port !== null
    ? options.port
    : (process.env.POLPO_PORT || 7890);
  // Loopback by default: the tunnels dial localhost, and a LAN or VPN
  // address is something the operator asks for with --host.
  const host = options.host || process.env.POLPO_HOST || DEFAULT_HOST;
  const verbose = options.verbose || false;

  // Auth state — can be updated after creation (e.g. after tunnel starts)
  const authState = new AuthState(options.auth || {});
  const getAuthState = () => authState;
  // Shared by the dashboard login and message approvals, so a code used
  // by one is never good for the other.
  const endorseGuard = new EndorseGuard({ getAuthState });

  // Anyone who can reach the port can drive the agents, so a network
  // address without auth is refused unless the operator said so with
  // `--auth none`.
  if (!isLoopbackHost(host) && !authState.enabled && !options.allowUnauthenticatedNetwork) {
    throw new Error(
      `Refusing to listen on ${host} without authentication: anyone who can reach it could run commands on this machine. ` +
      'Add --auth token (or pin, paranoid), or pass --auth none to accept that risk.'
    );
  }

  const hostGuard = createHostGuard({
    allowedHosts: options.allowedHosts || parseAllowedHosts(process.env.POLPO_ALLOWED_HOSTS),
    bindHost: host,
  });

  const app = express();
  const server = http.createServer(app);
  // Polpo's own sessions, hooks and bridges connect to 127.0.0.1. When
  // --host names one LAN or VPN address, that address does not cover
  // loopback, so the same app also listens there.
  const loopbackServer = needsLoopbackListener(host) ? http.createServer(app) : null;
  // Opened on demand by openTunnelListener().
  let tunnelListener = null;
  const instanceManager = new InstanceManager();

  // DNS rebinding: refuse a Host header polpo does not expect, before any
  // route runs, public ones included.
  app.use(hostGuard.middleware);

  app.use(express.json({ limit: '15mb' }));

  // Security headers
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-XSS-Protection', '0'); // disabled in favor of CSP
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; " +
      "script-src 'self' 'unsafe-inline'; " +
      "style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data: blob:; " +
      "connect-src 'self' ws: wss:; " +
      "media-src 'self' data:; " +
      "frame-ancestors 'none'"
    );
    next();
  });

  // CSRF protection: block cross-origin requests to API endpoints.
  // Browsers send Origin or Referer headers on cross-origin requests.
  // A malicious page at evil.com fetching http://localhost:7890/api/* will
  // be blocked because its Origin won't match the Host header.
  app.use('/api', (req, res, next) => {
    const origin = req.headers['origin'];
    if (origin) {
      const host = req.headers['host'];
      try {
        const originHost = new URL(origin).host;
        if (originHost !== host) {
          return res.status(403).json({ error: 'Cross-origin request blocked' });
        }
      } catch {
        return res.status(403).json({ error: 'Invalid origin' });
      }
    }
    next();
  });

  // --- Public routes (before auth) ---

  // Health check. Public, so it says only that polpo is up: the version
  // would tell a scanner which known bugs apply, and the session count
  // whether someone is using it. The dashboard reads the version from
  // /api/version, behind auth.
  app.get('/health', (req, res) => {
    res.json({ status: 'ok' });
  });

  // Auth mode endpoint (public, no auth required)
  app.get('/api/auth/mode', (req, res) => {
    res.json({ mode: authState.mode || null, mfaEnabled: authState.mfaEnabled });
  });

  // Auth page and its assets (served to unauthenticated users)
  app.get('/auth.html', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'web', 'auth.html'));
  });
  app.get('/auth', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'web', 'auth.html'));
  });
  app.get('/logo-96.png', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'web', 'logo-96.png'));
  });
  app.get('/favicon.png', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'web', 'favicon.png'));
  });
  // PWA assets — must be served before auth middleware
  app.get('/manifest.json', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'web', 'manifest.json'));
  });
  // Per-process token appended to the cache name so a server restart
  // (which is exactly when freshly-edited assets need to be picked up)
  // invalidates every browser's SW cache without requiring a package
  // version bump. The token is short enough not to bloat the SW source
  // and stable for the lifetime of this process.
  const swBootToken = Date.now().toString(36);
  app.get('/sw.js', (req, res) => {
    const { version } = require('../../package.json');
    const swPath = path.join(__dirname, '..', 'web', 'sw.js');
    const swContent = require('fs').readFileSync(swPath, 'utf8')
      .replace('__POLPO_VERSION__', version + '-' + swBootToken);
    res.setHeader('Service-Worker-Allowed', '/');
    res.setHeader('Content-Type', 'application/javascript');
    res.setHeader('Cache-Control', 'no-cache');
    res.send(swContent);
  });
  app.get('/icon-192.png', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'web', 'icon-192.png'));
  });
  app.get('/icon-512.png', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'web', 'icon-512.png'));
  });
  app.get('/apple-touch-icon.png', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'web', 'apple-touch-icon.png'));
  });

  // Rate limit MFA verification: 10 attempts per minute
  const mfaLimiter = rateLimit(60 * 1000, 10);

  // PIN verification
  app.post('/api/auth/verify-pin', mfaLimiter, (req, res) => {
    if (!authState.mfaEnabled || authState.mode !== 'pin') {
      return res.status(400).json({ error: 'PIN auth not enabled' });
    }
    const { code } = req.body;
    if (!code || typeof code !== 'string') {
      return res.status(400).json({ error: 'Missing code' });
    }
    const result = verifyPin(authState, code);
    if (result.valid) {
      const sessionId = createSession(authState);
      const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
      setSessionCookie(res, sessionId, secure);
      return res.json({ success: true });
    }
    const response = { success: false, error: 'Invalid PIN' };
    if (result.regenerated) {
      response.regenerated = true;
      response.error = 'Too many attempts. Check terminal for new PIN.';
    }
    res.status(403).json(response);
  });

  // TOTP verification
  app.post('/api/auth/verify-totp', mfaLimiter, (req, res) => {
    if (!authState.mfaEnabled || authState.mode !== 'paranoid') {
      return res.status(400).json({ error: 'TOTP auth not enabled' });
    }
    const { code } = req.body;
    if (!code || typeof code !== 'string') {
      return res.status(400).json({ error: 'Missing code' });
    }
    const step = matchTotpStep(authState.totpSecret, code);
    if (step !== null) {
      // A code typed to log in never approves a message as well.
      endorseGuard.consume(step);
      const sessionId = createSession(authState);
      const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
      setSessionCookie(res, sessionId, secure);
      return res.json({ success: true });
    }
    res.status(403).json({ success: false, error: 'Invalid code' });
  });

  // --- Auth middleware ---

  // Static files — redirects to auth page if MFA needed
  app.use(createStaticAuthMiddleware(getAuthState));

  // Serve mobile web UI
  app.use(express.static(path.join(__dirname, '..', 'web')));

  // API auth
  app.use('/api', createAuthMiddleware(getAuthState));

  // Rate limit session creation/resume: 10 per minute
  const sessionLimiter = rateLimit(60 * 1000, 10);
  app.post('/api/sessions/new', sessionLimiter);
  app.post('/api/sessions/:sessionId/resume', sessionLimiter);
  app.post('/api/instances/:id/takeover', sessionLimiter);

  // Rate limit uploads: 30 per minute
  app.post('/api/upload', rateLimit(60 * 1000, 30));

  // Push notifications
  const pushManager = new PushManager();

  // Session outbox — per-instance agent→phone file transfer. Wired
  // through to the API router (toggle/list/download) and the websocket
  // layer (prompt directive injection + new-file broadcasts on idle).
  const { SessionOutboxManager } = require('./session-outbox');
  const outboxManager = new SessionOutboxManager();
  // Disconnect-cleanup: when an instance unregisters, drop its outbox
  // dir so we don't leak per-session state across reconnects.
  instanceManager.on('instance:disconnected', (inst) => {
    if (outboxManager.isEnabled(inst.id)) outboxManager.disable(inst.id);
  });

  // API routes
  // getTunnelInfo is a closure-friendly bridge — the api router can be
  // built before bin/polpo.js has wired the tunnel up; the closure
  // resolves the latest value at request time.
  // One session controller for every entry point (dashboard API, the
  // dashboard WebSocket, the gateway), so a takeover made from the phone
  // is respected by a prompt sent through the gateway and vice versa.
  // Browser sessions (docs/gateway.md): a gateway caller may open a
  // session that drives Claude in Chrome, under polpo's browser guard. It
  // needs session control and relayed approvals: every commit outside a
  // grant is put to you. A bad setting stops polpo rather than loosening
  // the guard.
  let browserGuard = null;
  let screenshotMaxBytes;
  if (process.env.POLPO_GATEWAY_BROWSER === '1') {
    if (process.env.POLPO_GATEWAY_SESSION_CONTROL === '1' && process.env.POLPO_GATEWAY_APPROVALS === '1') {
      const siteFile = process.env.POLPO_BROWSER_SITES_FILE || defaultSiteFile();
      // Checked now, so a broken file stops polpo at startup.
      loadSiteConfig(siteFile);
      screenshotMaxBytes = parseScreenshotMaxBytes(process.env.POLPO_BROWSER_SCREENSHOT_MAX_BYTES);
      browserGuard = new BrowserGuard({
        grantMaxMinutes: parseGrantMaxMinutes(process.env.POLPO_BROWSER_GRANT_MAX_MINUTES),
        // Read again for each new session, so an edit applies without a
        // restart. A file broken since then gives the strictest settings.
        loadConfig: () => {
          try {
            return loadSiteConfig(siteFile);
          } catch (err) {
            log.error('Browser site file ignored, every site is "plan": ' + err.message);
            return { levels: new Map(), allowTools: new Set() };
          }
        },
      });
    } else {
      log.warn('POLPO_GATEWAY_BROWSER=1 needs POLPO_GATEWAY_SESSION_CONTROL=1 and POLPO_GATEWAY_APPROVALS=1; browser sessions are off.');
    }
  }

  const sessionController = new SessionController({
    instanceManager, outboxManager, getAuthState, hubPort: port, browserGuard,
  });

  // Approvals the agents wait on, shared by the dashboard and campaigns.
  const approvals = new PendingApprovals(instanceManager);

  // Campaigns (docs/campaigns.md). What a PA may decide on its own is the
  // host's choice, and some decisions are never its: a setting that lists
  // one stops polpo from starting rather than being quietly narrowed.
  const agentMay = parseAgentMay(process.env.POLPO_CAMPAIGN_AGENT_MAY);
  // The same for the permission modes a gateway caller may choose: never
  // bypass, and a typo stops polpo rather than allowing something else.
  const gatewayPermissionModes = parseAllowedPermissionModes(process.env.POLPO_GATEWAY_ALLOWED_PERMISSION_MODES);
  const gatewayApprovals = process.env.POLPO_GATEWAY_APPROVALS === '1';
  // Budgets for a campaign file without its own; a bad value stops polpo.
  const campaignBudgets = defaultBudgets(process.env);
  const campaigns = new CampaignManager({
    instanceManager, sessionController, approvals, agentMay,
    gatewayInheritPermissionMode: process.env.POLPO_GATEWAY_INHERIT_PERMISSION_MODE === '1',
    defaultBudgets: campaignBudgets,
  });
  const loadedCampaigns = campaigns.load();
  if (loadedCampaigns) log.info(`Loaded ${loadedCampaigns} campaign(s); running ones come back paused.`);
  if (agentMay.size) log.warn(`A PA may decide these campaign decisions on its own: ${[...agentMay].join(', ')}`);

  // Messages from other agents into live sessions (docs/gateway.md,
  // "Messages"): held for you until you let them through. A bad setting
  // stops polpo rather than holding or letting through something else.
  let sessionMessages = null;
  if (process.env.POLPO_GATEWAY_MESSAGES === '1') {
    if (options.gateway) {
      const { SessionMessages, parseAutoDeliverSenders, parseHoldSenders, parseTtlMinutes, ANY_SENDER } = require('./session-messages');
      const autoDeliverSenders = parseAutoDeliverSenders(process.env.POLPO_GATEWAY_MESSAGE_SENDERS);
      const holdSenders = parseHoldSenders(process.env.POLPO_GATEWAY_MESSAGE_HOLD_SENDERS);
      const desk = process.env.POLPO_GATEWAY_MESSAGES_DESK === '1';
      sessionMessages = new SessionMessages({
        instanceManager,
        sessionController,
        browserGuard,
        autoDeliverSenders,
        holdSenders,
        desk,
        ttlMinutes: parseTtlMinutes(process.env.POLPO_GATEWAY_MESSAGE_TTL_MINUTES),
      });
      if (autoDeliverSenders.has(ANY_SENDER)) {
        log.warn('Gateway callers may send messages to live sessions, and every message reaches the agent without your review '
          + '(POLPO_GATEWAY_MESSAGE_SENDERS=*): anyone with the gateway key can put text into these sessions.');
      } else {
        log.warn('Gateway callers may send messages to live sessions; each waits for you at the dashboard (POLPO_GATEWAY_MESSAGES=1).');
        if (autoDeliverSenders.size) {
          log.warn(`Messages that name these senders reach the agent without your review: ${[...autoDeliverSenders].join(', ')}. `
            + 'The name is a claim: anyone with the gateway key can give it.');
        }
      }
      if (holdSenders.size) {
        log.warn(`Messages that name these senders always wait for you, whatever the senders list says: ${[...holdSenders].join(', ')}. `
          + 'The name is a claim: a sender that gives another name is not held by it.');
      }
      // The secret itself is set after this (bin/polpo.js); the mode says
      // whether there will be one.
      if (!authState.enabled || authState.mode !== 'paranoid') {
        log.warn('Approving a message as your own instruction needs an authenticator code (--auth paranoid); without it you can only let messages through or turn them down.');
      }
      if (desk) {
        log.warn('Messages also reach Claude sessions open in VSCode or a terminal, through their inbox hook (POLPO_GATEWAY_MESSAGES_DESK=1). '
          + 'Those sessions run with your settings files\' allow rules and their own permission mode.');
      }
    } else {
      log.warn('POLPO_GATEWAY_MESSAGES=1 needs the gateway (--gateway); ignored.');
    }
  } else if (process.env.POLPO_GATEWAY_MESSAGES_DESK === '1') {
    log.warn('POLPO_GATEWAY_MESSAGES_DESK=1 needs POLPO_GATEWAY_MESSAGES=1; ignored.');
  }

  app.use('/api', createApiRouter(instanceManager, getAuthState, pushManager, outboxManager, () => tunnelInfo, sessionController,
    {
      approvals,
      campaigns,
      sessionMessages,
      gatewayApprovals: gatewayApprovals && process.env.POLPO_GATEWAY_SESSION_CONTROL === '1',
      browserGuard,
      screenshotMaxBytes,
      endorseGuard,
    }));

  // Alien Mind handle — declared up here so the gateway router (mounted
  // below) can wire /v1/goals to its coordinator. The mind itself is
  // created inside either the gateway block or the legacy POLPO_MIND
  // block further down, whichever runs first.
  let mind = null;
  // Active tunnel info, set via setTunnelInfo() once bin/polpo.js has
  // brought up cloudflared/localtunnel/ngrok. Never persisted; cleared
  // on stop(). Read by the /api/tunnel route below for QR re-render
  // from the dashboard UI.
  let tunnelInfo = null;

  // Optional: programmatic gateway (/v1/*) for external callers
  let gatewayState = null;
  if (options.gateway) {
    const { loadOrCreateGatewayKey } = require('./gateway-auth');
    const { GatewayTaskManager, TASK_PERMISSION_MODES, DEFAULT_TASK_PERMISSION_MODE } = require('./gateway-tasks');
    const { GatewayUploadStore } = require('./gateway-uploads');
    const { GatewayArtifactStore } = require('./gateway-artifacts');
    const { createGatewayRouter } = require('./gateway');

    // The mind is opt-in (POLPO_MIND=1) and must be created BEFORE the
    // gateway router so the router can wire /v1/goals to its coordinator.
    // If POLPO_MIND isn't set, the gateway routes return 503 cleanly.
    if (process.env.POLPO_MIND === '1' && !mind) {
      try {
        const { createMind } = require('../mind/index');
        const mindAuthToken = authState.enabled ? authState.token : null;
        mind = createMind(instanceManager, {
          verbose: true,
          serverPort: port,
          authToken: mindAuthToken,
        });
      } catch (e) {
        log.error('Mind module failed to load:', e.message);
      }
    }

    const keyInfo = loadOrCreateGatewayKey({
      key: options.gateway.key || undefined,
      configPath: options.gateway.configPath || undefined,
    });

    // File-transfer stores (v1.2.0). Both have their own root dirs in
    // tmpdir; GC for uploads runs every 5 min, scoped per process.
    const uploadStore = new GatewayUploadStore({
      maxBytes: parseInt(process.env.POLPO_GATEWAY_MAX_UPLOAD_SIZE, 10) || undefined,
      autoStartGc: true,
    });
    const artifactStore = new GatewayArtifactStore({});

    // What a gateway task may do with nobody to approve anything. An
    // unknown value falls back to the default rather than to bypass.
    let taskPermissionMode = process.env.POLPO_GATEWAY_TASK_PERMISSION_MODE || DEFAULT_TASK_PERMISSION_MODE;
    if (!TASK_PERMISSION_MODES.has(taskPermissionMode)) {
      log.warn(`POLPO_GATEWAY_TASK_PERMISSION_MODE=${JSON.stringify(taskPermissionMode)} is not one of `
        + `${[...TASK_PERMISSION_MODES].join(', ')}; using ${DEFAULT_TASK_PERMISSION_MODE}`);
      taskPermissionMode = DEFAULT_TASK_PERMISSION_MODE;
    }
    if (taskPermissionMode === 'bypass') {
      log.warn('Gateway tasks run with no permission checks (POLPO_GATEWAY_TASK_PERMISSION_MODE=bypass): '
        + 'anyone holding the gateway key can run any command as this user.');
    } else {
      log.info(`Gateway tasks run in permission mode "${taskPermissionMode}"; approvals fail the task.`);
    }

    const taskManager = new GatewayTaskManager({
      permissionMode: taskPermissionMode,
      instanceManager,
      hubPort: port,
      hubToken: authState.enabled ? authState.token : null,
      maxConcurrent: options.gateway.maxConcurrent || parseInt(process.env.POLPO_GATEWAY_MAX_CONCURRENT, 10) || 4,
      maxTimeoutMs: options.gateway.maxTimeoutMs || parseInt(process.env.POLPO_GATEWAY_MAX_TIMEOUT_MS, 10) || undefined,
      defaultTimeoutMs: options.gateway.defaultTimeoutMs || parseInt(process.env.POLPO_GATEWAY_DEFAULT_TIMEOUT_MS, 10) || undefined,
      uploadStore,
      artifactStore,
    });
    app.use('/v1', createGatewayRouter({
      taskManager,
      getKey: () => keyInfo.key,
      uploadStore,
      instanceManager,
      mind: mind ? { coordinator: mind.coordinator } : null,
      // Driving live sessions from the gateway is opt-in: it reaches into
      // the sessions you are working in, not just ones the gateway made.
      sessionControl: process.env.POLPO_GATEWAY_SESSION_CONTROL === '1' ? sessionController : null,
      // A session the gateway drives keeps its desk permission mode only
      // when asked to; otherwise every approval goes to the dashboard.
      inheritPermissionMode: process.env.POLPO_GATEWAY_INHERIT_PERMISSION_MODE === '1',
      // Reading campaigns needs the key; acting on them is opt-in.
      campaigns,
      campaignControl: process.env.POLPO_GATEWAY_CAMPAIGN_CONTROL === '1',
      // Choosing a mode and answering approvals are opt-in too: with them
      // the agent driving a session stands in for you at the dashboard.
      allowedPermissionModes: gatewayPermissionModes,
      approvals,
      approvalControl: gatewayApprovals,
      browserGuard,
      messages: sessionMessages,
    }));
    if (process.env.POLPO_GATEWAY_SESSION_CONTROL === '1') {
      if (gatewayPermissionModes.size) {
        log.warn(`Gateway callers may run the sessions they drive in these permission modes: ${[...gatewayPermissionModes].join(', ')}`);
      }
      if (gatewayApprovals) {
        log.warn('Gateway callers may answer the approvals of the sessions they drive, relaying your words (POLPO_GATEWAY_APPROVALS=1).');
      }
      if (browserGuard) {
        log.warn('Gateway callers may open browser sessions in your Chrome, on the sites they name; commits outside a grant are put to you (POLPO_GATEWAY_BROWSER=1).');
      }
    } else if (gatewayPermissionModes.size || gatewayApprovals) {
      log.warn('POLPO_GATEWAY_ALLOWED_PERMISSION_MODES and POLPO_GATEWAY_APPROVALS need POLPO_GATEWAY_SESSION_CONTROL=1; ignored.');
    }
    gatewayState = { keyInfo, taskManager, uploadStore, artifactStore };
  }

  // SPA fallback — serve index.html for non-API/non-gateway routes
  app.get('*', (req, res) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/v1')) return;
    res.sendFile(path.join(__dirname, '..', 'web', 'index.html'));
  });

  // WebSocket
  const wss = setupWebSocket(server, instanceManager, getAuthState, pushManager, outboxManager, sessionController, {
    hostGuard,
    extraServers: loopbackServer ? [loopbackServer] : [],
    browserGuard,
    keepDeskSession: sessionMessages && sessionMessages.desk ? (id) => sessionMessages.hookAlive(id) : null,
  });
  if (sessionMessages && sessionMessages.desk) sessionMessages.discover = (id) => wss.adoptClaudeSession(id);

  // Campaign changes reach the dashboard live; a new decision also goes
  // to the phone as a push notification.
  campaigns.on('campaign', (campaign) => wss.broadcastToDashboards({ type: 'campaign:update', campaign }));
  campaigns.on('decision', (decision) => {
    wss.broadcastToDashboards({ type: 'campaign:decision', decision });
    const first = String(decision.text || '').split('\n')[0];
    pushManager.sendToAll('Campaign ' + decision.campaignId + ': ' + decision.kind, first.slice(0, 180),
      'campaign-' + decision.decisionId).catch(() => {});
  });
  campaigns.on('decision_closed', (decision) => wss.broadcastToDashboards({ type: 'campaign:decision_closed', decision }));
  campaigns.on('gate', (e) => wss.broadcastToDashboards({ type: 'campaign:gate', campaignId: e.campaignId, run: e.run }));

  // A message waiting for you reaches the dashboard live and the phone
  // as a push notification; its later states update the dashboard.
  if (sessionMessages) {
    sessionMessages.on('held', (m) => {
      wss.broadcastToDashboards({ type: 'session_message:held', message: m });
      pushManager.sendToAll('Message from ' + m.from, String(m.text).split('\n')[0].slice(0, 180),
        'message-' + m.messageId, '/#message=' + m.messageId).catch(() => {});
    });
    sessionMessages.on('update', (m) => wss.broadcastToDashboards({ type: 'session_message:update', message: m }));
  }

  // Alien Mind meta-agent (opt-in: POLPO_MIND=1). When --gateway is on
  // it was already created above. This block is the dashboard-only path.
  if (process.env.POLPO_MIND === '1' && !mind) {
    try {
      const { createMind } = require('../mind/index');
      const mindAuthToken = authState.enabled ? authState.token : null;
      mind = createMind(instanceManager, {
        verbose: true,
        serverPort: port,
        authToken: mindAuthToken,
      });
    } catch (e) {
      log.error('Mind module failed to load:', e.message);
    }
  }

  if (verbose) {
    instanceManager.on('instance:registered', (inst) => {
      log.info(`Instance registered: ${inst.name} (${inst.id})`);
    });
    instanceManager.on('instance:disconnected', (inst) => {
      log.info(`Instance disconnected: ${inst.name} (${inst.id})`);
    });
    instanceManager.on('instance:status', ({ id, status }) => {
      log.info(`Instance ${id} -> ${status}`);
    });
  }

  return {
    start() {
      return listenOn(server, port, host).then(async (addr) => {
        if (loopbackServer) {
          try {
            await listenOn(loopbackServer, addr.port, '127.0.0.1');
          } catch (err) {
            server.close();
            throw new Error(`Listening on ${host} worked, but 127.0.0.1:${addr.port} did not (${err.message}). Polpo's own sessions connect there.`);
          }
        }
        const { version: pkgVersion } = require('../../package.json');
        console.log(`\n  🐙 Polpo v${pkgVersion} running on http://${host}:${addr.port}`);
        if (loopbackServer) console.log(`     Also on http://127.0.0.1:${addr.port} for polpo's own sessions`);
        if (isLoopbackHost(host)) {
          console.log('     Listening on this machine only. For a phone on LAN or VPN, start with --host <address> and --auth.\n');
        } else {
          console.log(`     Open this URL on your phone (same network)\n`);
        }
        return addr;
      });
    },
    stop() {
      if (mind) { try { mind.destroy(); } catch {} }
      try { campaigns.destroy(); } catch {}
      try { approvals.destroy(); } catch {}
      if (gatewayState) {
        try { gatewayState.taskManager.destroy(); } catch {}
        if (gatewayState.uploadStore) try { gatewayState.uploadStore.destroy(); } catch {}
      }
      return new Promise((resolve) => {
        if (sessionMessages) sessionMessages.stop();
        if (wss.scanner) wss.scanner.stop();
        if (wss.codexScanner) wss.codexScanner.stop();
        if (wss.geminiScanner) wss.geminiScanner.stop();
        if (wss.opencodeScanner) wss.opencodeScanner.stop();
        if (wss.piScanner) wss.piScanner.stop();
        if (wss.gooseScanner) wss.gooseScanner.stop();
        for (const client of wss.clients) {
          client.terminate();
        }
        wss.close();
        if (loopbackServer) loopbackServer.close();
        if (tunnelListener) tunnelListener.close();
        server.close(resolve);
      });
    },
    /**
     * A loopback listener on a free port, for the tunnel provider to dial.
     * Every connection on it is marked as coming through the tunnel, so
     * --trust-localhost never applies to it, whether or not the provider
     * adds X-Forwarded-For. Returns the port; a second call reuses it.
     */
    async openTunnelListener() {
      if (tunnelListener) return tunnelListener.address().port;
      const srv = http.createServer(app);
      srv.on('connection', (socket) => { socket.polpoTunnel = true; });
      wss.attachServer(srv);
      await listenOn(srv, 0, '127.0.0.1');
      tunnelListener = srv;
      return srv.address().port;
    },
    setAuth({ token, mode, totpSecret, trustLocalhost }) {
      if (token !== undefined) {
        authState.token = token;
        // A new agent token gets a fresh, unused login token with it.
        authState.loginToken = token ? generateToken() : null;
        authState.tokenBurned = false;
      }
      if (mode !== undefined) authState.mode = mode;
      if (totpSecret !== undefined) authState.totpSecret = totpSecret;
      if (trustLocalhost !== undefined) authState.trustLocalhost = trustLocalhost;
    },
    /**
     * Register the active tunnel URL (called by bin/polpo.js once the
     * cloudflared/localtunnel/ngrok handshake completes). Held only in
     * process memory — never written to disk. `GET /api/tunnel` returns
     * this so the dashboard UI can re-render the QR on demand.
     *
     * Pass `null` to clear (e.g. tunnel torn down).
     */
    setTunnelInfo(info) {
      tunnelInfo = info ? {
        url: String(info.url),
        provider: info.provider ? String(info.provider) : null,
        startedAt: info.startedAt || Date.now(),
      } : null;
      // The tunnel forwards its public host name in the Host header, so
      // that name, and only the current one, must pass the Host check.
      hostGuard.setTunnelUrl(tunnelInfo ? tunnelInfo.url : null);
    },
    getTunnelInfo() {
      return tunnelInfo ? Object.assign({}, tunnelInfo) : null;
    },
    /**
     * Push a message to every connected dashboard client. Used by the
     * tunnel supervisor to announce a rotated URL so the Mobile Setup
     * QR card re-renders without a reload.
     */
    broadcastToDashboards(message) {
      if (wss && typeof wss.broadcastToDashboards === 'function') {
        wss.broadcastToDashboards(message);
      }
    },
    /**
     * Web-push handle. Exposed so the tunnel supervisor can notify
     * phones whose connection just died with the tunnel: push delivery
     * goes through the platform's push service, NOT through the tunnel,
     * so it reaches a device that can no longer load the dashboard.
     */
    get pushManager() {
      return pushManager;
    },
    get authState() {
      return authState;
    },
    get hostGuard() {
      return hostGuard;
    },
    get endorseGuard() {
      return endorseGuard;
    },
    host,
    get gateway() {
      return gatewayState;
    },
    instanceManager,
    campaigns,
    server,
  };
}

module.exports = { createServer };
