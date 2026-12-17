/* ==============================
   Polpo — Mobile Web App
   ============================== */

(function () {
  'use strict';

  // ---- Auth ----
  // Clean token from URL after the server sets a session cookie
  var urlParams = new URLSearchParams(location.search);
  if (urlParams.has('token')) {
    // The server's static middleware already set the session cookie
    // on this page load. Remove the token from the URL bar for security.
    urlParams.delete('token');
    var cleanUrl = urlParams.toString()
      ? location.pathname + '?' + urlParams.toString()
      : location.pathname;
    history.replaceState(null, '', cleanUrl);
  }

  // ---- State ----
  let ws = null;
  let instances = new Map();
  let pastSessions = [];
  let activeInstanceId = null;
  let reconnectDelay = 1000;
  let pendingAttachments = [];
  let selectedAgentType = 'claude';

  // ---- Per-agent model registry ----
  //
  // Drives both the new-session model picker and the mid-session "switch
  // model" pill in the detail header. `presets` are well-known names the
  // operator can select with one tap; `customAllowed` controls whether
  // the picker shows a free-text fallback for anything not in the list.
  // `slashSwitch` is true for agents whose CLI honours an in-session
  // model switch via a slash-command (Claude Code only, today); for the
  // others, mid-session switching means respawning the agent process,
  // which we surface as a warning rather than silently doing it.
  var AGENT_MODELS = {
    claude: {
      slashSwitch: true,           // /model <name> works in claude
      slashCommand: '/model',
      customAllowed: true,
      presets: [
        { id: '',                 label: 'Default (per CLAUDE.md / claude defaults)' },
        { id: 'opus',             label: 'Opus 4.7 — best quality' },
        { id: 'sonnet',           label: 'Sonnet 4.6 — balanced' },
        { id: 'haiku',            label: 'Haiku 4.5 — fastest' },
      ],
    },
    codex: {
      slashSwitch: false,
      customAllowed: true,
      presets: [
        { id: '',                 label: 'Default (codex chooses)' },
        { id: 'gpt-5',            label: 'GPT-5' },
        { id: 'gpt-4o',           label: 'GPT-4o' },
        { id: 'o3',               label: 'o3' },
      ],
    },
    gemini: {
      slashSwitch: false,
      customAllowed: true,
      presets: [
        { id: '',                 label: 'Default' },
        { id: 'gemini-2.5-pro',   label: 'Gemini 2.5 Pro' },
        { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
        { id: 'gemini-2.0-flash', label: 'Gemini 2.0 Flash' },
      ],
    },
    opencode: {
      slashSwitch: false,
      customAllowed: true,
      presets: [
        { id: '',                                  label: 'Default (provider config)' },
        { id: 'anthropic/claude-sonnet-4-6',       label: 'Anthropic · Claude Sonnet 4.6' },
        { id: 'openai/gpt-4o',                     label: 'OpenAI · GPT-4o' },
        { id: 'openai/gpt-5',                      label: 'OpenAI · GPT-5' },
        { id: 'ollama/llama3.1',                   label: 'Ollama · Llama 3.1 (local)' },
      ],
    },
    pi: {
      slashSwitch: false,
      customAllowed: true,
      presets: [
        { id: '',                                  label: 'Default (pi config)' },
        { id: 'anthropic/claude-sonnet-4-6',       label: 'Anthropic · Claude Sonnet 4.6' },
        { id: 'openai/gpt-4o',                     label: 'OpenAI · GPT-4o' },
        { id: 'openai/gpt-5',                      label: 'OpenAI · GPT-5' },
      ],
    },
    goose: {
      slashSwitch: false,
      customAllowed: true,
      presets: [
        { id: '',                                  label: 'Default (goose config)' },
        { id: 'anthropic/claude-sonnet-4-5',       label: 'Anthropic · Claude Sonnet 4.5' },
        { id: 'openai/gpt-4o-mini',                label: 'OpenAI · GPT-4o-mini' },
      ],
    },
  };

  // Per-instance client-side model state. Keyed by instanceId so it
  // survives instance switching within the same dashboard load. We
  // intentionally do NOT persist across reloads: the server is the
  // source of truth for what was passed at startup, and any /model
  // slash-command is just a regular prompt — there is no separate
  // server endpoint to query "current model" because Claude's CLI is
  // free to switch silently. Treat this as an advisory hint.
  var instanceModelHint = {};

  // Friendly label for a known model id, falling back to the id itself
  // when the operator picked something custom. Pure helper.
  function modelLabelFor(agentType, modelId) {
    if (!modelId) return 'default';
    var spec = AGENT_MODELS[agentType];
    if (spec) {
      for (var i = 0; i < spec.presets.length; i++) {
        if (spec.presets[i].id === modelId) {
          // Trim "(best quality)" tails so the header pill stays short.
          return spec.presets[i].label.split(' — ')[0];
        }
      }
    }
    return modelId;
  }
  let installedSkills = [];
  let skillSearchResults = [];
  let skillSearchTimeout = null;
  let currentSkillDetail = null;

  // ---- Prompt Templates ----
  var DEFAULT_TEMPLATES = [
    { id: 'continue', label: 'Continue', text: 'continue', agents: ['claude', 'codex', 'gemini', 'opencode', 'pi'] },
    { id: 'run-tests', label: 'Run tests', text: 'Run the test suite and fix any failures.', agents: ['claude', 'codex', 'gemini', 'opencode', 'pi'] },
    { id: 'fix-lint', label: 'Fix lint', text: 'Fix all lint errors and warnings.', agents: ['claude', 'codex', 'gemini', 'opencode', 'pi'] },
    { id: 'explain', label: 'Explain', text: 'Explain what you just did and why.', agents: ['claude', 'gemini', 'opencode', 'pi'] },
    { id: 'commit', label: 'Commit', text: 'Create a git commit for the current changes with a descriptive message.', agents: ['claude', 'codex', 'opencode'] },
    { id: 'review', label: 'Review', text: 'Review the changes you made. Check for bugs, security issues, and edge cases.', agents: ['claude', 'gemini', 'opencode', 'pi'] },
  ];
  var VALID_AGENT_TYPES = ['claude', 'codex', 'gemini', 'opencode', 'pi', 'goose', 'mind'];
  var AGENT_LABELS = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode', pi: 'Pi', goose: 'Goose', mind: 'Mind' };
  function agentLabel(type) { return AGENT_LABELS[type] || 'Claude'; }
  var MAX_TEMPLATE_LENGTH = 500;
  var MAX_CUSTOM_TEMPLATES = 20;
  var customTemplates = loadCustomTemplates();

  // ---- Session Pinning ----
  var pinnedIds = loadPinnedIds();
  function loadPinnedIds() {
    try {
      var raw = localStorage.getItem('polpo_pinned');
      if (!raw) return [];
      var parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(function (id) { return typeof id === 'string'; }).slice(0, 10);
    } catch (e) { return []; }
  }
  function savePinnedIds() {
    try { localStorage.setItem('polpo_pinned', JSON.stringify(pinnedIds.slice(0, 10))); } catch (e) {}
  }
  function togglePin(instanceId) {
    var idx = pinnedIds.indexOf(instanceId);
    if (idx !== -1) { pinnedIds.splice(idx, 1); }
    else if (pinnedIds.length < 10) { pinnedIds.push(instanceId); }
    savePinnedIds();
    renderList();
  }

  function loadCustomTemplates() {
    try {
      var raw = localStorage.getItem('polpo_templates');
      if (!raw) return [];
      var parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(function (t) {
        return t && typeof t.label === 'string' && t.label.length > 0 && t.label.length <= 40
          && typeof t.text === 'string' && t.text.length > 0 && t.text.length <= MAX_TEMPLATE_LENGTH
          && (!t.agents || Array.isArray(t.agents));
      }).slice(0, MAX_CUSTOM_TEMPLATES);
    } catch (e) { return []; }
  }

  function saveCustomTemplates(templates) {
    try { localStorage.setItem('polpo_templates', JSON.stringify(templates.slice(0, MAX_CUSTOM_TEMPLATES))); } catch (e) {}
  }
  let notificationsEnabled = localStorage.getItem('polpo_notifications') === 'true';
  let pendingApprovalCount = 0;

  // ---- DOM refs ----
  const $connectionStatus = document.getElementById('connection-status');
  const $instanceCount = document.getElementById('instance-count');
  const $emptyState = document.getElementById('empty-state');
  const $instanceList = document.getElementById('instance-list');
  const $viewList = document.getElementById('view-list');
  const $viewDetail = document.getElementById('view-detail');
  const $detailName = document.getElementById('detail-name');
  const $detailStatus = document.getElementById('detail-status');
  const $detailProject = document.getElementById('detail-project');
  const $detailType = document.getElementById('detail-type');
  const $detailSession = document.getElementById('detail-session');
  const $approvalBanner = document.getElementById('approval-banner');
  const $approvalDescription = document.getElementById('approval-description');
  const $approvalCommand = document.getElementById('approval-command');
  const $conversation = document.getElementById('conversation');
  const $promptInput = document.getElementById('prompt-input');
  const $btnSend = document.getElementById('btn-send');
  const $btnBack = document.getElementById('btn-back');
  const $btnAbort = document.getElementById('btn-abort');
  const $btnApprove = document.getElementById('btn-approve');
  const $btnApproveAll = document.getElementById('btn-approve-all');
  const $btnReject = document.getElementById('btn-reject');
  const $autoApprovePill = document.getElementById('auto-approve-pill');
  const $btnStopAutoApprove = document.getElementById('btn-stop-auto-approve');
  const $sessionsSection = document.getElementById('sessions-section');
  const $sessionsList = document.getElementById('sessions-list');
  const $btnRefreshSessions = document.getElementById('btn-refresh-sessions');
  const $takeoverBanner = document.getElementById('takeover-banner');
  const $takeoverHint = document.getElementById('takeover-hint');
  const $takeoverActions = document.getElementById('takeover-actions');
  const $takeoverBusyActions = document.getElementById('takeover-busy-actions');
  const $btnTakeover = document.getElementById('btn-takeover');
  const $btnTakeoverAbort = document.getElementById('btn-takeover-abort');
  const $btnTakeoverWait = document.getElementById('btn-takeover-wait');
  const $inputArea = document.getElementById('input-area');
  const $btnAttach = document.getElementById('btn-attach');
  const $fileInput = document.getElementById('file-input');
  const $attachmentPreview = document.getElementById('attachment-preview');
  const $planBanner = document.getElementById('plan-banner');
  const $planContent = document.getElementById('plan-content');
  const $planText = document.getElementById('plan-text');
  const $btnPlanToggle = document.getElementById('btn-plan-toggle');
  const $btnPlanApprove = document.getElementById('btn-plan-approve');
  const $btnPlanReject = document.getElementById('btn-plan-reject');
  const $questionBanner = document.getElementById('question-banner');
  const $questionList = document.getElementById('question-list');
  const $btnQuestionSubmit = document.getElementById('btn-question-submit');
  const $btnQuestionReject = document.getElementById('btn-question-reject');
  const $btnNewSession = document.getElementById('btn-new-session');
  const $newSessionModal = document.getElementById('new-session-modal');
  const $btnCloseModal = document.getElementById('btn-close-modal');
  const $newAgentType = document.getElementById('new-agent-type');
  const $newCwd = document.getElementById('new-cwd');
  const $cwdSuggestions = document.getElementById('cwd-suggestions');
  const $newName = document.getElementById('new-name');
  const $newModel = document.getElementById('new-model');          // custom-input fallback
  const $newModelSelect = document.getElementById('new-model-select'); // primary dropdown
  const $btnCreateSession = document.getElementById('btn-create-session');
  const $newSessionError = document.getElementById('new-session-error');
  const $btnChanges = document.getElementById('btn-changes');
  const $changesModal = document.getElementById('changes-modal');
  const $btnCloseChanges = document.getElementById('btn-close-changes');
  const $changesFileList = document.getElementById('changes-file-list');
  const $btnSkills = document.getElementById('btn-skills');
  const $skillsManagerModal = document.getElementById('skills-manager-modal');
  const $btnCloseSkillsManager = document.getElementById('btn-close-skills-manager');
  const $skillsSearchInput = document.getElementById('skills-search-input');
  const $skillsSearchResults = document.getElementById('skills-search-results');
  const $installedSkillsList = document.getElementById('installed-skills-list');
  const $skillDetailModal = document.getElementById('skill-detail-modal');
  const $skillDetailName = document.getElementById('skill-detail-name');
  const $skillDetailContent = document.getElementById('skill-detail-content');
  const $btnCloseSkillDetail = document.getElementById('btn-close-skill-detail');
  const $btnSkillAction = document.getElementById('btn-skill-action');
  const $btnWakeLock = document.getElementById('btn-wakelock');
  const $btnNotifications = document.getElementById('btn-notifications');
  const $notificationBadge = document.getElementById('notification-badge');
  // (Cost-dashboard refs removed in v1.2.2 — see src/server/api.js
  // comment near the deleted /api/costs route for rationale.)
  const $searchInput = document.getElementById('search-input');
  const $searchResults = document.getElementById('search-results');

  // ---- Desktop layout ----
  var desktopBreakpoint = 1024;

  function isDesktop() {
    return window.innerWidth >= desktopBreakpoint;
  }

  function setupDesktopLayout() {
    if (!isDesktop()) {
      // Tear down desktop layout if it exists
      var wrapper = document.querySelector('.desktop-split');
      if (wrapper) {
        wrapper.parentNode.insertBefore($viewList, wrapper);
        wrapper.parentNode.insertBefore($viewDetail, wrapper.nextSibling);
        wrapper.remove();
      }
      return;
    }

    // Already set up
    if (document.querySelector('.desktop-split')) return;

    // Wrap both views in a flex container
    var wrapper = document.createElement('div');
    wrapper.className = 'desktop-split';
    $viewList.parentNode.insertBefore(wrapper, $viewList);
    wrapper.appendChild($viewList);
    wrapper.appendChild($viewDetail);

    // Show both panels
    $viewList.classList.remove('hidden');
    $viewDetail.classList.remove('hidden');

    // Add empty state placeholder if no instance selected
    if (!activeInstanceId) {
      showDesktopDetailEmpty();
    }
  }

  function showDesktopDetailEmpty() {
    if (!isDesktop()) return;
    $conversation.innerHTML =
      '<div class="desktop-detail-empty">' +
      '<img class="empty-icon" src="logo-96.png" alt="" width="48" height="48">' +
      '<div>Select a session to view</div>' +
      '</div>';
  }

  // Initialize on load and handle resize
  setupDesktopLayout();
  var resizeTimer;
  window.addEventListener('resize', function () {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(setupDesktopLayout, 150);
  });

  // ---- System Stats (desktop) ----
  var $statsBar = document.getElementById('stats-bar');
  var $statCpuBar = document.getElementById('stat-cpu-bar');
  var $statCpuVal = document.getElementById('stat-cpu-val');
  var $statMemBar = document.getElementById('stat-mem-bar');
  var $statMemVal = document.getElementById('stat-mem-val');
  var $statUptime = document.getElementById('stat-uptime');
  var $statProcessMem = document.getElementById('stat-process-mem');
  var statsInterval = null;
  var lastStatsData = null;

  // Stats modal refs
  var $statsModal = document.getElementById('stats-modal');
  var $btnCloseStats = document.getElementById('btn-close-stats');
  var $gaugeCpuFill = document.getElementById('gauge-cpu-fill');
  var $gaugeCpuVal = document.getElementById('gauge-cpu-val');
  var $gaugeCpuDetail = document.getElementById('gauge-cpu-detail');
  var $gaugeMemFill = document.getElementById('gauge-mem-fill');
  var $gaugeMemVal = document.getElementById('gauge-mem-val');
  var $gaugeMemDetail = document.getElementById('gauge-mem-detail');
  var $statsHostname = document.getElementById('stats-hostname');
  var $statsPlatform = document.getElementById('stats-platform');
  var $statsSysUptime = document.getElementById('stats-sys-uptime');
  var $statsProcUptime = document.getElementById('stats-proc-uptime');
  var $statsProcMem = document.getElementById('stats-proc-mem');
  var $statsSessionsList = document.getElementById('stats-sessions-list');

  function formatUptime(seconds) {
    if (seconds < 60) return seconds + 's';
    if (seconds < 3600) return Math.floor(seconds / 60) + 'm';
    var h = Math.floor(seconds / 3600);
    var m = Math.floor((seconds % 3600) / 60);
    return h + 'h ' + m + 'm';
  }

  function formatBytes(bytes) {
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(0) + ' MB';
    return (bytes / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
  }

  function setBarLevel(barEl, pct) {
    barEl.style.width = pct + '%';
    barEl.classList.remove('warning', 'critical');
    if (pct >= 90) barEl.classList.add('critical');
    else if (pct >= 70) barEl.classList.add('warning');
  }

  function setGaugeLevel(fillEl, pct) {
    fillEl.setAttribute('stroke-dasharray', pct + ', 100');
    fillEl.classList.remove('warning', 'critical');
    if (pct >= 90) fillEl.classList.add('critical');
    else if (pct >= 70) fillEl.classList.add('warning');
  }

  function pollStats() {
    fetch('/api/stats').then(function (r) { return r.json(); }).then(function (s) {
      lastStatsData = s;

      // Update stats bar
      setBarLevel($statCpuBar, s.cpu.usage);
      $statCpuVal.textContent = s.cpu.usage + '%';
      setBarLevel($statMemBar, s.memory.usage);
      $statMemVal.textContent = s.memory.usage + '%';
      $statUptime.textContent = formatUptime(s.system.uptime);
      $statProcessMem.textContent = formatBytes(s.process.rss);

      // Update modal if open
      if (!$statsModal.classList.contains('hidden')) {
        renderStatsModal(s);
      }
    }).catch(function () {});
  }

  function renderStatsModal(s) {
    // Gauges
    setGaugeLevel($gaugeCpuFill, s.cpu.usage);
    $gaugeCpuVal.textContent = s.cpu.usage + '%';
    $gaugeCpuDetail.textContent = s.cpu.cores + ' cores';

    setGaugeLevel($gaugeMemFill, s.memory.usage);
    $gaugeMemVal.textContent = s.memory.usage + '%';
    $gaugeMemDetail.textContent = formatBytes(s.memory.used) + ' / ' + formatBytes(s.memory.total);

    // Info
    $statsHostname.textContent = s.system.hostname;
    $statsPlatform.textContent = s.system.platform;
    $statsSysUptime.textContent = formatUptime(s.system.uptime);
    $statsProcUptime.textContent = formatUptime(s.process.uptime);
    $statsProcMem.textContent = formatBytes(s.process.rss);

    // Sessions
    if (!s.sessions || s.sessions.length === 0) {
      $statsSessionsList.innerHTML = '<div class="stats-sessions-empty">No active sessions</div>';
      return;
    }

    $statsSessionsList.innerHTML = s.sessions.map(function (sess) {
      var agentLabel = sess.agentType === 'codex' ? 'Codex' :
        sess.agentType === 'gemini' ? 'Gemini' :
        sess.agentType === 'opencode' ? 'OpenCode' :
        sess.agentType === 'pi' ? 'Pi' : 'Claude';
      var safeAgent = escapeHtml(sess.agentType || 'claude');
      return (
        '<div class="stats-session-row">' +
          '<span class="stats-session-agent ' + safeAgent + '">' + escapeHtml(agentLabel) + '</span>' +
          '<span class="stats-session-name" title="' + escapeAttr(sess.name) + '">' + escapeHtml(sess.name) + '</span>' +
          '<span class="stats-session-meta">' +
            '<span>' + formatUptime(sess.uptime) + '</span>' +
            '<span>' + sess.messages + ' msgs</span>' +
          '</span>' +
          '<span class="stats-session-status ' + escapeAttr(sess.status) + '">' + escapeHtml(sess.status) + '</span>' +
        '</div>'
      );
    }).join('');
  }

  function openStatsModal() {
    $statsModal.classList.remove('hidden');
    requestAnimationFrame(function () { $statsModal.classList.add('visible'); });
    if (lastStatsData) renderStatsModal(lastStatsData);
    pollStats(); // Refresh immediately
  }

  function closeStatsModal() {
    $statsModal.classList.remove('visible');
    setTimeout(function () { $statsModal.classList.add('hidden'); }, 300);
  }

  // Stats bar click opens modal
  $statsBar.addEventListener('click', openStatsModal);
  $btnCloseStats.addEventListener('click', closeStatsModal);
  $statsModal.addEventListener('click', function (e) {
    if (e.target === $statsModal) closeStatsModal();
  });

  function startStatsPolling() {
    if (statsInterval) return;
    $statsBar.classList.remove('hidden');
    pollStats();
    statsInterval = setInterval(pollStats, 5000);
  }

  function stopStatsPolling() {
    if (statsInterval) {
      clearInterval(statsInterval);
      statsInterval = null;
    }
    $statsBar.classList.add('hidden');
  }

  // Start/stop on layout change
  if (isDesktop()) startStatsPolling();
  window.addEventListener('resize', function () {
    if (isDesktop()) startStatsPolling();
    else stopStatsPolling();
  });

  // ---- Auth-aware fetch wrapper ----
  function authFetch(url, options) {
    return fetch(url, options).then(function (res) {
      if (res.status === 401) {
        location.href = '/auth.html';
        return Promise.reject(new Error('Unauthorized'));
      }
      return res;
    });
  }

  // ---- WebSocket ----
  var $reconnectBanner = document.getElementById('reconnect-banner');
  var wasConnected = false;

  function setConnectionState(state) {
    $connectionStatus.className = 'status-dot ' + state;
    $connectionStatus.title = state.charAt(0).toUpperCase() + state.slice(1);
    if (state === 'reconnecting') {
      $reconnectBanner.classList.add('visible');
    } else {
      $reconnectBanner.classList.remove('visible');
    }
  }

  var heartbeatCheckTimer = null;
  var HEARTBEAT_STALE_MS = 20000;
  var pingTimer = null;
  var pongReceived = true;
  var isReconnecting = false;

  function startHeartbeatCheck() {
    clearInterval(heartbeatCheckTimer);
    clearInterval(pingTimer);
    var lastMessageTime = Date.now();

    // Check for stale connection every 5s
    heartbeatCheckTimer = setInterval(function () {
      if (Date.now() - lastMessageTime > HEARTBEAT_STALE_MS && ws && ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
    }, 5000);

    // Send application-level pings every 10s to detect dead connections
    // (browser WebSocket API doesn't expose protocol-level ping/pong)
    pongReceived = true;
    pingTimer = setInterval(function () {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (!pongReceived) {
        // No pong since last ping — connection is dead
        ws.close();
        return;
      }
      pongReceived = false;
      try { ws.send(JSON.stringify({ type: 'ping' })); } catch (e) {}
    }, 10000);

    return function () {
      lastMessageTime = Date.now();
      pongReceived = true;
    };
  }

  // Pending reconnect timer — cancelled on forceReconnect/connect to
  // prevent double-connections (which duplicate every broadcast message).
  var reconnectTimer = null;

  function forceReconnect() {
    if (isReconnecting) return;
    reconnectDelay = 1000;
    // Clear any pending reconnect to avoid two concurrent connect() calls
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (ws) {
      try { ws.close(); } catch (e) {}
    }
    connect();
  }

  function connect() {
    if (isReconnecting) return;
    // Clear any pending scheduled reconnect — we're connecting now
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    // Positively detach the previous socket BEFORE opening a new one.
    // ws.close() doesn't transition to CLOSED synchronously — it goes
    // through CLOSING first and during that window the old socket can
    // still receive and dispatch broadcasts. If we leave its handlers
    // attached, every server-side broadcast that lands during the
    // closing window gets handleMessage()'d twice — once via the new
    // socket, once via the old one — and the user sees duplicate
    // bubbles for a single send. Nulling out the handlers first means
    // the old socket can't dispatch anything regardless of how long
    // CLOSING takes.
    if (ws) {
      try {
        ws.onmessage = null;
        ws.onclose = null;
        ws.onopen = null;
        ws.onerror = null;
        if (ws.readyState !== WebSocket.CLOSED && ws.readyState !== WebSocket.CLOSING) {
          ws.close();
        }
      } catch (e) {}
    }
    isReconnecting = true;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}?role=dashboard`;
    if (wasConnected) setConnectionState('reconnecting');
    ws = new WebSocket(url);

    var markAlive = null;

    ws.onopen = function () {
      setConnectionState('connected');
      var isReconnect = wasConnected;
      wasConnected = true;
      // Server broadcasts like tunnel:changed only reach tabs that are
      // connected at that moment. A rotation that happened while this
      // tab was away (laptop asleep, network blip) used to leave the old
      // tunnel QR on screen until a full reload, so re-sync it here.
      if (isReconnect) loadQrCodes();
      reconnectDelay = 1000;
      isReconnecting = false;
      markAlive = startHeartbeatCheck();
    };

    ws.onclose = function (evt) {
      clearInterval(heartbeatCheckTimer);
      clearInterval(pingTimer);
      isReconnecting = false;
      if (evt.code === 4001) {
        location.href = '/auth.html';
        return;
      }
      setConnectionState(wasConnected ? 'reconnecting' : 'disconnected');
      // Store the pending reconnect handle so forceReconnect/connect
      // can cancel it and avoid concurrent connection attempts.
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(function () {
        reconnectTimer = null;
        connect();
      }, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 1.5, 8000);
    };

    ws.onmessage = function (evt) {
      if (markAlive) markAlive();
      try {
        var msg = JSON.parse(evt.data);
        if (msg.type === 'pong') return;
        handleMessage(msg);
      } catch (e) {
        // ignore
      }
    };
  }

  function send(msg) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  // ---- Message Handler ----
  function handleMessage(msg) {
    switch (msg.type) {
      case 'snapshot':
        loadCampaigns();
        loadHeldMessages();
        instances.clear();
        msg.instances.forEach(function (inst) {
          inst.conversation = inst.conversation || [];
          inst._firstPrompt = inst.firstPrompt || getFirstPrompt(inst.conversation);
          instances.set(inst.id, inst);
        });
        renderList();
        // Eagerly load firstPrompt for instances missing it
        instances.forEach(function (inst) {
          if (!inst._firstPrompt && inst.sessionId) reloadHistory(inst);
        });
        // After reconnect: reload history for the active detail view
        if (activeInstanceId) {
          var active = instances.get(activeInstanceId);
          if (active) {
            reloadHistory(active);
            renderDetail();
          } else {
            // Instance gone — return to list
            closeDetail();
          }
        }
        break;

      case 'instance:registered':
        msg.instance.conversation = [];
        msg.instance._firstPrompt = msg.instance.firstPrompt || null;
        instances.set(msg.instance.id, msg.instance);
        renderList();
        // Eagerly load firstPrompt if missing
        if (!msg.instance._firstPrompt && msg.instance.sessionId) {
          reloadHistory(msg.instance);
        }
        break;

      case 'instance:disconnected':
        if (instances.has(msg.instanceId)) {
          instances.get(msg.instanceId).status = 'disconnected';
          instances.get(msg.instanceId)._disconnectedAt = Date.now();
        }
        renderList();
        if (activeInstanceId === msg.instanceId) renderDetail();
        break;

      case 'instance:status':
        if (instances.has(msg.id)) {
          var prevStatus = instances.get(msg.id).status;
          instances.get(msg.id).status = msg.status;
          if (msg.status === 'idle' && prevStatus === 'busy') {
            var doneInstName = instances.get(msg.id).name || instances.get(msg.id)._firstPrompt || 'Agent';
            sendNotification('Task Complete', doneInstName + ' finished.', 'done-' + msg.id);
          }
        }
        renderList();
        if (activeInstanceId === msg.id) renderDetail();
        break;

      case 'instance:message':
        if (instances.has(msg.id)) {
          var inst = instances.get(msg.id);
          if (!inst.conversation) inst.conversation = [];

          // ---- Layer 1: clientMsgId reconciliation. ----
          //
          // If the incoming message carries the same UUID the user's
          // own browser stamped on a send_prompt moments ago, this is
          // the server's echo confirming the optimistic local bubble.
          // Replace the pending entry with the server's stamped one
          // (which now has seq + canonical timestamp) and switch the
          // DOM bubble out of its pending state. NO duplicate render.
          //
          // This is the load-bearing change: the user sees their own
          // text immediately on send (via the optimistic insert in
          // sendPrompt()), and the round-trip echo silently confirms.
          if (msg.message && typeof msg.message.clientMsgId === 'string') {
            var reconciled = false;
            for (var pi = inst.conversation.length - 1; pi >= 0; pi--) {
              var existing = inst.conversation[pi];
              if (existing && existing._pending && existing.clientMsgId === msg.message.clientMsgId) {
                inst.conversation[pi] = Object.assign({}, msg.message, { _pending: false });
                if (typeof msg.message.seq === 'number') {
                  inst._lastMessageSeq = msg.message.seq;
                }
                clearOptimisticTimeout(msg.message.clientMsgId);
                if (activeInstanceId === msg.id) {
                  markBubbleConfirmed(msg.message.clientMsgId);
                }
                reconciled = true;
                break;
              }
            }
            if (reconciled) break;
            // Else: this clientMsgId belongs to a different tab or the
            // optimistic bubble was already dropped. Fall through to
            // the standard path so we render it like any new message.
          }

          // ---- Layer 2: seq dedup. ----
          //
          // Defence against duplicate-broadcast delivery (e.g. a
          // stale WebSocket that hasn't fully closed yet still
          // dispatching events). Every server-side addMessage stamps
          // a monotonic per-instance seq; a broadcast we've already
          // processed has seq <= the high-water mark we track here.
          if (msg.message && typeof msg.message.seq === 'number') {
            if (inst._lastMessageSeq != null && msg.message.seq <= inst._lastMessageSeq) {
              break;
            }
            inst._lastMessageSeq = msg.message.seq;
          }

          // ---- Layer 3: history-overlap dedup. ----
          //
          // After history is loaded, skip watcher messages whose
          // (role, content, contentType) tuple matches one already in
          // the recent tail — this is the legacy guard against
          // watcher-replaying an event the history endpoint already
          // returned.
          var dominated = false;
          if (inst._historyLoaded && inst._historyLen) {
            var tail = inst.conversation.slice(-20);
            for (var ti = 0; ti < tail.length; ti++) {
              if (tail[ti].role === msg.message.role &&
                  tail[ti].content === msg.message.content &&
                  tail[ti].contentType === msg.message.contentType) {
                dominated = true;
                break;
              }
            }
          }

          if (!dominated) {
            inst.conversation.push(msg.message);
            // Cache first prompt for card title; re-render list when it first appears
            if (!inst._firstPrompt && msg.message.role === 'user' && (!msg.message.contentType || msg.message.contentType === 'text') && msg.message.content) {
              inst._firstPrompt = msg.message.content;
              renderList();
            }
            if (activeInstanceId === msg.id) {
              appendMessage(msg.message);
            }
          }
        }
        break;

      case 'instance:approval':
        if (instances.has(msg.id)) {
          instances.get(msg.id).pendingApproval = msg.approval;
          if (msg.approval) {
            instances.get(msg.id).status = 'waiting';
            var instName = instances.get(msg.id).name || instances.get(msg.id)._firstPrompt || 'Agent';
            var toolName = msg.approval.tool || 'action';
            sendNotification('Approval Required', instName + ' needs approval for ' + toolName, 'approval-' + msg.id);
          } else {
            instances.get(msg.id).status = 'busy';
          }
        }
        updateNotificationBadge();
        renderList();
        if (activeInstanceId === msg.id) renderDetail();
        break;

      case 'session_message:held':
        if (msg.message && msg.message.messageId) {
          heldMessages.set(msg.message.messageId, msg.message);
          renderHeldMessages();
        }
        break;

      case 'session_message:update':
        // Accepted, turned down, delivered or expired: no longer yours to answer.
        if (msg.message && msg.message.status !== 'held' && heldMessages.delete(msg.message.messageId)) {
          renderHeldMessages();
        }
        // A delivered one: fetch its marker, so its prompt reads as the sender's.
        if (msg.message && msg.message.status === 'delivered') loadHeldMessages();
        break;

      case 'campaign:update':
        if (msg.campaign && msg.campaign.campaignId) {
          campaigns.set(msg.campaign.campaignId, msg.campaign);
          renderCampaigns();
          if (activeInstanceId) renderCampaignBanner(instances.get(activeInstanceId));
        }
        break;

      case 'instance:autoApprove':
        if (instances.has(msg.id)) {
          instances.get(msg.id).autoApprove = msg.autoApprove;
        }
        if (activeInstanceId === msg.id) renderDetail();
        break;

      case 'instance:title':
        if (instances.has(msg.id)) instances.get(msg.id).title = msg.title || null;
        renderList();
        if (activeInstanceId === msg.id) renderDetail();
        break;

      case 'instance:control':
        // Taken over, or handed back because the session was picked up
        // again in VSCode or a terminal. canReceivePrompts decides
        // between the prompt box and the takeover banner.
        if (instances.has(msg.id)) {
          var ctl = instances.get(msg.id);
          ctl.canReceivePrompts = msg.canReceivePrompts;
          ctl.heldBy = msg.heldBy || null;
          ctl.permissionMode = msg.permissionMode || null;
        }
        renderList();
        if (activeInstanceId === msg.id) renderDetail();
        break;

      case 'prompt_refused':
        // The server would not deliver a prompt (the session was picked
        // up elsewhere since polpo took it). Mark the optimistic bubble
        // failed now rather than after the confirmation timeout; the
        // explanation arrives as a notice in the conversation.
        if (msg.clientMsgId) {
          clearOptimisticTimeout(msg.clientMsgId);
          var rinst = instances.get(msg.instanceId);
          if (rinst && rinst.conversation) {
            for (var ri = rinst.conversation.length - 1; ri >= 0; ri--) {
              var rm = rinst.conversation[ri];
              if (rm && rm.clientMsgId === msg.clientMsgId) {
                rm._pending = false;
                rm._failed = true;
                break;
              }
            }
          }
          markBubbleFailed(msg.clientMsgId);
        }
        break;

      case 'instance:session_info':
        if (instances.has(msg.id)) {
          instances.get(msg.id).sessionId = msg.sessionId;
          instances.get(msg.id).transcriptPath = msg.transcriptPath;
        }
        renderList();
        if (activeInstanceId === msg.id) renderDetail();
        break;

      case 'tunnel:changed':
        // The tunnel supervisor rotated the public URL (quick tunnels
        // get a fresh subdomain on every restart). Re-fetch the QR
        // panel so a dashboard open on the host shows the new code
        // without a reload. The endpoint is localhost+trust-localhost
        // gated, so on any other client this is a cheap no-op.
        loadQrCodes();
        break;

      case 'tunnel:down':
        // The tunnel is down (restarting, or given up). Hide the stale
        // tunnel QR rather than leaving a code that resolves to a dead
        // URL, then reload: the server has already dropped the tunnel,
        // so whatever comes back (the authenticator QR) is still valid.
        var qrSection = document.getElementById('qr-codes-section');
        if (qrSection) qrSection.classList.add('hidden');
        loadQrCodes();
        break;

      case 'outbox_update':
        // The hub fired when the agent (in this instance) went idle
        // and produced files in its outbox dir during the just-finished
        // turn. Attach the new files to the most recent assistant
        // message so the dashboard renders download chips on that bubble.
        handleOutboxUpdate(msg.instanceId, msg.newFiles || [], msg.files || []);
        break;
    }
  }

  /**
   * Stamp the most-recent assistant message in this instance's
   * conversation with the new files, then re-render the conversation
   * if it's the active session so the chips appear.
   */
  function handleOutboxUpdate(instanceId, newFileNames, allFiles) {
    if (!instances.has(instanceId)) return;
    var inst = instances.get(instanceId);
    if (!inst.conversation) inst.conversation = [];

    // Resolve full file metadata for each new name from the server's snapshot
    var byName = {};
    for (var i = 0; i < allFiles.length; i++) byName[allFiles[i].name] = allFiles[i];
    var newFileMetas = newFileNames
      .map(function (n) { return byName[n]; })
      .filter(Boolean);
    if (newFileMetas.length === 0) return;

    // Find the last assistant message; if none, fall back to creating a
    // synthetic system message that owns the chips.
    var conv = inst.conversation;
    var targetIdx = -1;
    for (var k = conv.length - 1; k >= 0; k--) {
      if (conv[k].role === 'assistant') { targetIdx = k; break; }
    }
    if (targetIdx === -1) {
      var systemMsg = {
        role: 'assistant',
        content: 'Agent produced files in this turn:',
        contentType: 'text',
        outboxFiles: newFileMetas,
        _outboxInstanceId: instanceId,
        timestamp: Date.now(),
      };
      conv.push(systemMsg);
    } else {
      var target = conv[targetIdx];
      target.outboxFiles = (target.outboxFiles || []).concat(newFileMetas);
      target._outboxInstanceId = instanceId;
    }

    if (activeInstanceId === instanceId) renderDetail();
  }

  // ---- Helpers: Instance ----
  function getFirstPrompt(conversation) {
    if (!conversation) return null;
    for (var i = 0; i < conversation.length; i++) {
      var m = conversation[i];
      if (m.role === 'user' && (!m.contentType || m.contentType === 'text') && m.content) {
        return m.content;
      }
    }
    return null;
  }

  function truncate(str, max) {
    if (!str) return '';
    return str.length > max ? str.slice(0, max) + '...' : str;
  }

  function showLoading(el, text) {
    el.innerHTML = '<div class="loading-message">' + escapeHtml(text) + '</div>';
  }

  // ---- Render: Instance card HTML ----
  /**
   * The external client behind a gateway task, from its 'gateway:<client>'
   * origin tag, or null for anything else.
   */
  function gatewayClientOf(inst) {
    var src = inst && typeof inst.source === 'string' ? inst.source : '';
    if (src.indexOf('gateway:') !== 0) return null;
    return src.slice('gateway:'.length) || 'unknown';
  }

  /**
   * The start of the session id, so sessions whose prompts open the same
   * way (gateway tasks sharing a preamble) can be told apart.
   */
  function sessionChip(inst) {
    if (typeof inst.sessionId !== 'string' || !inst.sessionId) return '';
    return '<span class="session-chip" title="Session ' + escapeAttr(inst.sessionId) + '">' +
      escapeHtml(inst.sessionId.slice(0, 8)) + '</span>';
  }

  function renderInstanceCard(inst) {
    var badgeClass = 'badge badge-' + inst.status;
    var cardClass = 'instance-card ' + inst.status;
    var isPinned = pinnedIds.indexOf(inst.id) !== -1;
    var approvalHtml = '';
    if (inst.pendingApproval) {
      approvalHtml =
        '<div class="card-approval">⚠ ' +
        escapeHtml(inst.pendingApproval.description || 'Action requires approval') +
        '</div>';
    }
    // The title its creator gave it (a gateway task's), else the first
    // prompt, else the instance name; a spinner only if none.
    var titleText = inst.title || inst._firstPrompt || inst.name || '';
    var title = titleText ? truncate(titleText, 60) : null;
    // Only ever used inside attributes, so it needs the attribute
    // escaper; escapeHtml leaves quotes intact.
    var safeId = escapeAttr(inst.id);
    var safeAgentType = VALID_AGENT_TYPES.indexOf(inst.agentType) !== -1 ? inst.agentType : 'claude';
    var gatewayClient = gatewayClientOf(inst);
    // A session an external agent took over through the gateway.
    if (!gatewayClient && typeof inst.heldBy === 'string' && inst.heldBy.indexOf('gateway:') === 0) {
      gatewayClient = inst.heldBy.slice('gateway:'.length) || 'unknown';
    }
    return (
      '<div class="' + cardClass + '" data-id="' + safeId + '">' +
        '<div class="card-top">' +
          (title
            ? '<span class="card-name">' + escapeHtml(title) + '</span>'
            : '<span class="card-name card-name-loading"><span class="inline-spinner"></span></span>') +
          '<button class="btn-pin' + (isPinned ? ' pinned' : '') + '" data-pin-id="' + safeId + '" title="' + (isPinned ? 'Unpin' : 'Pin') + '">' + (isPinned ? '&#9733;' : '&#9734;') + '</button>' +
          '<span class="' + badgeClass + '">' + (inst.status === 'busy' ? '<span class="pulse-dot"></span>' : '') + escapeHtml(inst.status) + '</span>' +
        '</div>' +
        '<div class="card-meta">' +
          '<span>' + escapeHtml(inst.project || '') + '</span>' +
          '<span class="agent-badge agent-' + safeAgentType + '">' + agentLabel(safeAgentType) + '</span>' +
          (gatewayClient
            ? '<span class="client-badge" title="Submitted by ' + escapeAttr(gatewayClient) + ' via the gateway">' +
                escapeHtml(gatewayClient) + '</span>'
            : '') +
          sessionChip(inst) +
        '</div>' +
        approvalHtml +
      '</div>'
    );
  }

  // ---- Render: Instance List ----
  function renderList() {
    var arr = Array.from(instances.values()).filter(function (i) {
      if (i.status === 'disconnected') return false;
      // Hide the Alien Mind's reasoning process (auto-discovered by scanner).
      // Its first prompt always starts with the reasoner system prompt.
      var fp = i._firstPrompt || i.firstPrompt || '';
      if (fp.indexOf('You are the coordination brain of Polpo') === 0) return false;
      return true;
    });

    // Also show recently disconnected (last 30s), then purge stale ones
    var now = Date.now();
    Array.from(instances.entries()).forEach(function (entry) {
      var id = entry[0], i = entry[1];
      if (i.status !== 'disconnected') return;
      if (now - (i._disconnectedAt || 0) < 30000) {
        arr.push(i);
      } else {
        instances.delete(id);
      }
    });

    // Deduplicate: when multiple instances share the same sessionId,
    // keep only the one with the best status (busy > idle > disconnected)
    var seenSessions = {};
    var statusRank = { waiting: 0, busy: 1, idle: 2, paused: 3, disconnected: 4 };
    arr = arr.filter(function (inst) {
      if (!inst.sessionId) return true;
      var prev = seenSessions[inst.sessionId];
      var rank = statusRank[inst.status] !== undefined ? statusRank[inst.status] : 5;
      if (!prev || rank < prev.rank) {
        seenSessions[inst.sessionId] = { inst: inst, rank: rank };
        return true;
      }
      return false;
    });
    // Second pass: remove losers
    var kept = {};
    Object.keys(seenSessions).forEach(function (sid) { kept[seenSessions[sid].inst.id] = true; });
    arr = arr.filter(function (inst) {
      return !inst.sessionId || kept[inst.id];
    });

    $instanceCount.textContent = arr.length + ' instance' + (arr.length !== 1 ? 's' : '');

    // Re-render past sessions (to remove any that are now active)
    renderSessions();

    if (arr.length === 0) {
      if (pastSessions.length === 0) {
        $emptyState.classList.remove('hidden');
      } else {
        $emptyState.classList.add('hidden');
      }
      $instanceList.innerHTML = '';
      return;
    }

    $emptyState.classList.add('hidden');

    // Sort: pinned first, then by status priority, then by recency
    var statusPriority = { waiting: 0, busy: 1, idle: 2, paused: 3, disconnected: 4 };
    arr.sort(function (a, b) {
      var aPinned = pinnedIds.indexOf(a.id) !== -1 ? 0 : 1;
      var bPinned = pinnedIds.indexOf(b.id) !== -1 ? 0 : 1;
      if (aPinned !== bPinned) return aPinned - bPinned;
      var aPri = statusPriority[a.status] !== undefined ? statusPriority[a.status] : 5;
      var bPri = statusPriority[b.status] !== undefined ? statusPriority[b.status] : 5;
      if (aPri !== bPri) return aPri - bPri;
      return 0;
    });

    // Split into mind group (Alien Mind + its arms) and regular instances.
    //
    // The arm is identified by its source tag — every arm the coordinator
    // spawns through OneShotAgentRunner gets registered with
    // `source: 'mind:<goalId-tail>'`. That's the canonical signal and
    // it survives display-name renames. The legacy name-prefix check
    // ('Arm: ', 'Mind arm: ') is kept as a fallback for any non-runner
    // path that might still set the display name without the source tag.
    var mindGroup = [];
    // Tasks external systems submitted through /v1/tasks. Arms spawned for
    // a gateway GOAL are tagged 'mind:' and stay with the mind above.
    var gatewayGroup = [];
    var regular = [];
    for (var m = 0; m < arr.length; m++) {
      var inst = arr[m];
      var isMindArm =
        inst.agentType === 'mind'
        || (typeof inst.source === 'string' && inst.source.indexOf('mind:') === 0)
        || (inst.name && (inst.name.indexOf('Mind arm: ') === 0 || inst.name.indexOf('Arm: ') === 0));
      if (isMindArm) {
        mindGroup.push(inst);
      } else if (gatewayClientOf(inst)) {
        gatewayGroup.push(inst);
      } else {
        regular.push(inst);
      }
    }

    // Within the mind group: mind itself first, then arms
    mindGroup.sort(function (a, b) {
      if (a.agentType === 'mind' && b.agentType !== 'mind') return -1;
      if (a.agentType !== 'mind' && b.agentType === 'mind') return 1;
      return 0;
    });

    var $mindSection = document.getElementById('mind-section');
    var $mindList = document.getElementById('mind-list');
    if (mindGroup.length > 0) {
      $mindSection.classList.remove('hidden');
      $mindList.innerHTML = mindGroup.map(renderInstanceCard).join('');
    } else {
      $mindSection.classList.add('hidden');
      $mindList.innerHTML = '';
    }

    var $gatewaySection = document.getElementById('gateway-section');
    var $gatewayList = document.getElementById('gateway-list');
    if ($gatewaySection && $gatewayList) {
      if (gatewayGroup.length > 0) $gatewaySection.classList.remove('hidden');
      else $gatewaySection.classList.add('hidden');
      $gatewayList.innerHTML = gatewayGroup.map(renderInstanceCard).join('');
    }

    // Live instances the mind does not own. This block used to render
    // with no header at all, wedged between Distributed Mind and Recent
    // Sessions, so there was nothing to tell the reader that these are
    // running right now while the ones below are history on disk.
    var $activeSection = document.getElementById('active-section');
    if ($activeSection) {
      if (regular.length > 0) $activeSection.classList.remove('hidden');
      else $activeSection.classList.add('hidden');
    }
    $instanceList.innerHTML = regular.map(renderInstanceCard).join('');

    // Attach click handlers to ALL cards (mind, gateway and regular)
    var allCards = document.querySelectorAll('#mind-list .instance-card, #gateway-list .instance-card, #instance-list .instance-card');
    for (var i = 0; i < allCards.length; i++) {
      allCards[i].addEventListener('click', onCardClick);
    }
    // Attach pin handlers
    var pins = document.querySelectorAll('#mind-list .btn-pin, #gateway-list .btn-pin, #instance-list .btn-pin');
    for (var i = 0; i < pins.length; i++) {
      pins[i].addEventListener('click', function (e) {
        e.stopPropagation();
        togglePin(e.currentTarget.getAttribute('data-pin-id'));
      });
    }

    // Desktop: maintain selected card highlight after re-render
    if (isDesktop() && activeInstanceId) {
      highlightSelectedCard(activeInstanceId);
    }
  }

  function onCardClick(e) {
    var card = e.currentTarget;
    var id = card.getAttribute('data-id');
    openDetail(id);
  }

  /**
   * Load (or reload) conversation history for an instance.
   * Uses the JSONL history endpoint when a sessionId is available,
   * otherwise falls back to the in-memory conversation endpoint.
   */
  var HISTORY_PAGE_SIZE = 30;

  function reloadHistory(inst, forceScroll) {
    if (inst.sessionId) {
      // Load only the last page initially for faster rendering
      authFetch('/api/sessions/' + inst.sessionId + '/history?tail=' + HISTORY_PAGE_SIZE)
        .then(function (r) { return r.json(); })
        .then(function (data) {
          // Handle paginated response (has .messages) or legacy flat array
          var messages = data.messages || data;
          var total = data.total || messages.length;
          if (messages.length > 0) {
            inst.conversation = preservePending(inst.conversation, messages);
            inst._historyLen = total;
            inst._totalMessages = total;
            inst._loadedFrom = total - messages.length; // index of first loaded message
          } else {
            inst.conversation = preservePending(inst.conversation, []);
            inst._totalMessages = inst.conversation.length;
            inst._loadedFrom = 0;
          }
          inst._historyLoaded = true;
          inst._loadingOlder = false;
          if (!inst._firstPrompt) {
            inst._firstPrompt = getFirstPrompt(inst.conversation);
            renderList();
          }
          if (activeInstanceId === inst.id) {
            renderConversation();
            if (forceScroll) scrollToBottom(true);
          }
        })
        .catch(function () {});
    } else {
      authFetch('/api/instances/' + inst.id + '/conversation?limit=100')
        .then(function (r) { return r.json(); })
        .then(function (msgs) {
          inst.conversation = preservePending(inst.conversation, msgs);
          inst._totalMessages = inst.conversation.length;
          inst._loadedFrom = 0;
          inst._loadingOlder = false;
          // Reset the dedup high-water mark to the highest seq in the
          // reloaded conversation. Any subsequent live broadcast with a
          // smaller-or-equal seq is a duplicate and gets dropped.
          inst._lastMessageSeq = highestSeq(msgs);
          if (!inst._firstPrompt) {
            inst._firstPrompt = getFirstPrompt(inst.conversation);
            renderList();
          }
          if (activeInstanceId === inst.id) {
            renderConversation();
            if (forceScroll) scrollToBottom(true);
          }
        })
        .catch(function () {});
    }
  }

  function highestSeq(messages) {
    if (!Array.isArray(messages)) return null;
    var max = null;
    for (var i = 0; i < messages.length; i++) {
      var s = messages[i] && messages[i].seq;
      if (typeof s === 'number' && (max == null || s > max)) max = s;
    }
    return max;
  }

  /**
   * Carry over any still-pending optimistic messages when a history
   * reload replaces the conversation array. Without this, a reload
   * triggered while the user has an in-flight send (e.g. a WS reconnect
   * mid-prompt) would silently swallow the bubble they were watching.
   *
   * Pending messages keep their clientMsgId so the eventual server
   * echo can still reconcile them — no special case downstream.
   */
  function preservePending(oldConversation, freshList) {
    var fresh = Array.isArray(freshList) ? freshList : [];
    if (!Array.isArray(oldConversation) || oldConversation.length === 0) return fresh;
    var pending = oldConversation.filter(function (m) { return m && m._pending; });
    if (pending.length === 0) return fresh;
    return fresh.concat(pending);
  }

  function loadOlderMessages(inst) {
    if (!inst || !inst.sessionId || inst._loadingOlder) return;
    if (inst._loadedFrom <= 0) return; // already have everything

    inst._loadingOlder = true;
    var end = inst._loadedFrom;
    var start = Math.max(0, end - HISTORY_PAGE_SIZE);

    authFetch('/api/sessions/' + inst.sessionId + '/history?offset=' + start + '&limit=' + (end - start))
      .then(function (r) { return r.json(); })
      .then(function (data) {
        var older = data.messages || data;
        if (older.length > 0) {
          inst.conversation = older.concat(inst.conversation);
          inst._loadedFrom = start;

          // Preserve scroll position: measure before, render, restore
          if (activeInstanceId === inst.id) {
            var prevHeight = $conversation.scrollHeight;
            var prevScroll = $conversation.scrollTop;
            renderConversation(true); // skipScroll = true
            var newHeight = $conversation.scrollHeight;
            $conversation.scrollTop = prevScroll + (newHeight - prevHeight);
          }
        }
        inst._loadingOlder = false;
      })
      .catch(function () {
        inst._loadingOlder = false;
      });
  }

  // ---- Render: Detail View ----
  function openDetail(id) {
    // Switching to a new conversation: drop any in-conversation search
    // highlights so we don't leak stale <mark> elements across sessions.
    if (typeof closeConvSearch === 'function') closeConvSearch();

    activeInstanceId = id;

    var inst = instances.get(id);
    if (inst) {
      var hasConversation = inst.conversation && inst.conversation.length > 0;
      if ((inst.sessionId && !inst._historyLoaded) || !hasConversation) {
        showLoading($conversation, 'Loading conversation...');
        reloadHistory(inst, true);
      }
      // Sync the outbox-enabled flag from the server. The pill paints
      // immediately from `instanceOutboxEnabled` (off by default); the
      // refresh corrects it once the server responds.
      refreshOutboxState(id);
    }

    if (isDesktop()) {
      // Desktop: highlight selected card, both panels stay visible
      highlightSelectedCard(id);
    } else {
      $viewList.classList.add('hidden');
      $viewDetail.classList.remove('hidden');
    }
    renderDetail();
    if (!inst || (inst.conversation && inst.conversation.length > 0)) {
      renderConversation();
      scrollToBottom(true);
    }
    $promptInput.focus();
  }

  function closeDetail() {
    if (typeof closeConvSearch === 'function') closeConvSearch();
    activeInstanceId = null;
    if (isDesktop()) {
      highlightSelectedCard(null);
      showDesktopDetailEmpty();
      renderDetail();
    } else {
      $viewDetail.classList.add('hidden');
      $viewList.classList.remove('hidden');
    }
    renderList();
  }

  function highlightSelectedCard(id) {
    var cards = $instanceList.querySelectorAll('.instance-card');
    cards.forEach(function (card) {
      if (card.dataset.id === id) {
        card.classList.add('selected');
      } else {
        card.classList.remove('selected');
      }
    });
  }

  function renderDetail() {
    var inst = instances.get(activeInstanceId);
    if (!inst) return;

    var detailTitle = inst.title || inst._firstPrompt || inst.name || '';
    if (detailTitle) {
      $detailName.textContent = truncate(detailTitle, 80);
      $detailName.classList.remove('detail-name-loading');
    } else {
      $detailName.textContent = '';
      $detailName.classList.add('detail-name-loading');
    }
    $detailStatus.className = 'badge badge-' + inst.status;
    if (inst.status === 'busy') {
      $detailStatus.innerHTML = '<span class="pulse-dot"></span>' + escapeHtml(inst.status);
    } else {
      $detailStatus.textContent = inst.status;
    }
    $detailProject.textContent = '📁 ' + (inst.project || '');
    $detailSession.innerHTML = sessionChip(inst);
    var detailAgentType = VALID_AGENT_TYPES.indexOf(inst.agentType) !== -1 ? inst.agentType : 'claude';
    $detailType.innerHTML = '<span class="agent-badge agent-' + detailAgentType + '">' + agentLabel(detailAgentType) + '</span>';
    renderModelPill(inst, detailAgentType);
    renderOutboxPill(inst);

    // Skills button — only for Claude instances
    var isClaude = !inst.agentType || inst.agentType === 'claude';
    if (isClaude) {
      $btnSkills.classList.remove('hidden');
    } else {
      $btnSkills.classList.add('hidden');
    }

    // Template bar
    renderTemplateBar();
    renderCampaignBanner(inst);

    // Takeover vs prompt input
    var canPrompt = inst.canReceivePrompts !== false;
    if (!canPrompt && inst.sessionId) {
      $takeoverBanner.classList.remove('hidden');
      $inputArea.classList.add('hidden');
      // Show different UI based on whether agent is busy
      if (inst.status === 'busy' || inst.status === 'waiting') {
        // One writer at a time: whoever is driving it must finish first.
        $takeoverHint.textContent = 'The agent is working on this session right now. Wait until it is idle, then take it over.';
        $takeoverActions.classList.add('hidden');
        $takeoverBusyActions.classList.remove('hidden');
      } else {
        $takeoverHint.textContent = 'This session is open outside polpo (VSCode or a terminal) and polpo is only watching it. To send prompts from here, take it over.';
        $takeoverActions.classList.remove('hidden');
        $takeoverBusyActions.classList.add('hidden');
      }
    } else {
      $takeoverBanner.classList.add('hidden');
      $inputArea.classList.remove('hidden');
    }

    // Auto-approve indicator (pill in title + stop button in actions)
    if (inst.autoApprove) {
      $autoApprovePill.classList.remove('hidden');
      $btnStopAutoApprove.classList.remove('hidden');
    } else {
      $autoApprovePill.classList.add('hidden');
      $btnStopAutoApprove.classList.add('hidden');
    }

    // Approval banners - show the right one based on approval type
    var approval = inst.pendingApproval;
    var aType = approval && approval.approvalType || 'tool';

    // Hide all banners first
    $approvalBanner.classList.add('hidden');
    $planBanner.classList.add('hidden');
    $questionBanner.classList.add('hidden');

    if (approval && (aType !== 'tool' || !inst.autoApprove)) {
      if (aType === 'plan') {
        $planBanner.classList.remove('hidden');
        $planText.innerHTML = renderPlanMarkdown(approval.command || 'No plan content available.');
      } else if (aType === 'question') {
        $questionBanner.classList.remove('hidden');
        renderQuestions(approval.questions || []);
      } else {
        $approvalBanner.classList.remove('hidden');
        $approvalDescription.textContent = approval.description || '';
        $approvalCommand.textContent = approval.command || '';
        if (!approval.command) {
          $approvalCommand.style.display = 'none';
        } else {
          $approvalCommand.style.display = 'block';
        }
      }
    }

    // Reflect instance status in send button enable state
    updateSendButton();
  }

  function renderConversation(skipScroll) {
    var inst = instances.get(activeInstanceId);
    if (!inst || !inst.conversation) {
      $conversation.innerHTML = '';
      return;
    }

    // Pre-process: pair tool_use with their tool_result by toolUseId
    var merged = mergeToolMessages(inst.conversation);
    var html = '';

    // Show "load more" sentinel if there are older messages
    if (inst._loadedFrom > 0) {
      html += '<div class="load-more-sentinel" id="load-more-sentinel">' +
        '<span class="loading-message">Loading earlier messages...</span></div>';
    }

    html += merged.map(function (m) { return formatMessage(m); }).join('');
    $conversation.innerHTML = html;
    if (!skipScroll) {
      scrollToBottom();
      // Re-scroll when images finish loading (their height is 0 at insert time)
      var imgs = $conversation.querySelectorAll('img');
      for (var i = 0; i < imgs.length; i++) {
        imgs[i].addEventListener('load', function () { scrollToBottom(true); });
      }
    }
    // If a global search result triggered this render, jump straight to
    // the match the user clicked. No-op when there's no pending query.
    if (typeof applyPendingConvSearch === 'function') applyPendingConvSearch();
  }

  /**
   * Merge tool_use and tool_result messages into unified blocks.
   * Returns a new array where paired tool messages become { contentType: 'tool_block' }.
   */
  function mergeToolMessages(messages) {
    // Build a map of toolUseId -> tool_result
    var resultMap = {};
    messages.forEach(function (m) {
      if (m.contentType === 'tool_result' && m.toolUseId) {
        resultMap[m.toolUseId] = m;
      }
    });

    var merged = [];
    var consumedResultIds = {};

    messages.forEach(function (m) {
      if (m.contentType === 'tool_use') {
        try {
          var tool = JSON.parse(m.content);
          var result = tool.id ? resultMap[tool.id] : null;
          if (result) consumedResultIds[result.toolUseId] = true;
          merged.push({
            contentType: 'tool_block',
            tool: tool,
            result: result,
            timestamp: m.timestamp,
            source: m.source,
          });
        } catch (e) {
          merged.push(m);
        }
        return;
      }
      // Skip tool_results that were already merged
      if (m.contentType === 'tool_result' && m.toolUseId && consumedResultIds[m.toolUseId]) {
        return;
      }
      merged.push(m);
    });

    return merged;
  }

  function appendMessage(msg) {
    // Capture scroll intent BEFORE inserting content — once inserted,
    // the new content height inflates scrollHeight and isNearBottom()
    // may return false even though the user was following the stream.
    var shouldScroll = isNearBottom();

    // For tool_result: try to merge into the preceding tool_use block
    if (msg.contentType === 'tool_result' && msg.toolUseId) {
      var safeId = CSS.escape(msg.toolUseId);
      var toolBlock = $conversation.querySelector('[data-tool-id="' + safeId + '"]');
      if (toolBlock) {
        var output = msg.content || '';
        output = output.replace(/<\/?tool_use_error>/g, '');
        var isError = msg.isError;
        if (output.length > 800) {
          output = output.slice(0, 800) + '\n... (' + msg.content.length + ' chars)';
        }
        var resultDiv = document.createElement('div');
        resultDiv.className = 'tool-block-output' + (isError ? ' tool-error' : '');
        resultDiv.innerHTML =
          '<div class="tool-block-label">OUT</div>' +
          '<pre>' + escapeHtml(output) + '</pre>';
        toolBlock.appendChild(resultDiv);
        if (shouldScroll) scrollToBottom(true);
        return;
      }
    }
    $conversation.insertAdjacentHTML('beforeend', formatMessage(msg));
    if (shouldScroll) {
      scrollToBottom(true);
      // Images load asynchronously — their height is 0 at insert time, then
      // expands when data arrives, pushing content below the viewport.
      // Re-scroll after each image loads to keep the view pinned to bottom.
      var imgs = $conversation.lastElementChild
        ? $conversation.lastElementChild.querySelectorAll('img')
        : [];
      for (var i = 0; i < imgs.length; i++) {
        imgs[i].addEventListener('load', function () { scrollToBottom(true); });
      }
    }
  }

  function formatMessage(m) {
    var contentType = m.contentType || 'text';
    var time = m.timestamp ? formatTime(m.timestamp) : '';
    var timeHtml = time
      ? '<div class="msg-time" title="' + escapeAttr(new Date(m.timestamp).toLocaleString()) + '">' + escapeHtml(time) + '</div>'
      : '';

    // Unified tool block (tool_use + tool_result merged)
    if (contentType === 'tool_block') {
      return renderToolBlock(m.tool, m.result, timeHtml);
    }

    // Tool use: render as unified block (fallback for streaming/unmerged)
    if (contentType === 'tool_use') {
      try {
        var tool = JSON.parse(m.content);
        return renderToolBlock(tool, null, timeHtml);
      } catch (e) {}
    }

    // Tool result: render standalone (fallback for orphan results)
    if (contentType === 'tool_result') {
      var cls = 'msg msg-tool-result' + (m.isError ? ' tool-error' : '');
      var content = m.content || '';
      content = content.replace(/<\/?tool_use_error>/g, '');
      if (content.length > 500) {
        content = content.slice(0, 500) + '\n...';
      }
      return (
        '<div class="' + cls + '">' +
          '<div class="tool-block-label">OUT</div>' +
          '<pre>' + escapeHtml(content) + '</pre>' +
          timeHtml +
        '</div>'
      );
    }

    // Turn complete: show cost/turns as system message
    if (contentType === 'turn_complete') {
      try {
        var info = JSON.parse(m.content);
        // v1.2.2 removed the $X · prefix on this row — Claude's
        // cost_usd was an API-list-price estimate that misrepresented
        // both subscription users (who don't pay that rate) and
        // anyone running a non-Claude agent. Turn count alone is
        // what's universally true.
        return (
          '<div class="msg msg-system msg-turn-complete">' +
            (info.num_turns || '') + ' turns' +
            timeHtml +
          '</div>'
        );
      } catch (e) {}
    }

    // Inline image (base64 from JSONL or uploaded)
    if (contentType === 'image') {
      var imgCls = 'msg msg-' + (m.role || 'user');
      return (
        '<div class="' + imgCls + '">' +
          '<img class="msg-inline-image" src="' + escapeAttr(m.content) + '" alt="image">' +
          timeHtml +
        '</div>'
      );
    }

    // JSON system init: skip rendering
    if (contentType === 'json' && m.role === 'system') {
      return '';
    }

    // Default: text message
    var cls = 'msg msg-' + (m.role || 'system');
    if (m.source === 'mobile') cls += ' from-mobile';
    // A message another agent sent, delivered after you let it through:
    // it says whose it is, so it never reads as yours. Live, polpo logs it
    // with its sender; read back from the transcript, it is the prompt
    // polpo framed, recognised by relayedSenders().
    var senderHtml = '';
    var senders = null;
    if (m.role === 'user' && m.source === 'message') {
      senders = [{ from: m.from, for: m.for, endorsed: m.endorsed === true, decidedOn: m.decidedOn, decidedAt: m.decidedAt }];
    } else if (m.role === 'user' && !m.source) {
      senders = relayedSenders(m.content, deliveredFrames);
    }
    if (senders && senders.length) {
      cls += ' from-agent';
      // Every block approved as your instruction: the bubble says so. One
      // that was only let through, or that polpo has no record of, does not.
      if (senders.every(function (s) { return s.endorsed; })) cls += ' endorsed';
      senderHtml = '<div class="msg-sender">' + senders.map(senderLabel).join('<br>') + '</div>';
    }
    // Optimistic-render flags. The DOM exposes data-client-msg-id so
    // the confirmation handler can find the bubble for in-place state
    // updates without re-rendering the whole conversation.
    if (m._pending) cls += ' msg-pending';
    if (m._failed) cls += ' msg-failed';
    var cmsgAttr = m.clientMsgId
      ? ' data-client-msg-id="' + escapeAttr(m.clientMsgId) + '"'
      : '';
    var rendered = m.role === 'assistant'
      ? renderMarkdown(m.content || '')
      : escapeHtml(m.content || '');

    // Attachment indicators for user messages
    var attachHtml = '';
    if (m.attachments && m.attachments.length > 0) {
      attachHtml = '<div class="msg-attachments">' +
        m.attachments.map(function (att) {
          if (att.mediaType && att.mediaType.startsWith('image/')) {
            var thumbUrl = '/api/uploads/' + encodeURIComponent(att.path.split('/').pop());
            return '<img class="msg-attachment-thumb" src="' + escapeAttr(thumbUrl) + '" alt="' + escapeAttr(att.filename) + '">';
          }
          return '<span class="msg-attachment-file">&#128196; ' + escapeHtml(att.filename) + '</span>';
        }).join('') +
      '</div>';
    }

    // Outbox chips: files the agent produced during this assistant turn
    // (assistant messages only; the websocket layer attaches these when
    // the agent goes idle and the outbox dir diff is non-empty).
    var outboxHtml = '';
    if (m.role === 'assistant' && Array.isArray(m.outboxFiles) && m.outboxFiles.length > 0) {
      var instIdForLink = m._outboxInstanceId || activeInstanceId || '';
      outboxHtml = '<div class="msg-outbox">' +
        m.outboxFiles.map(function (f) {
          var sizeStr = f.size != null ? humanFileSize(f.size) : '';
          return '<a class="msg-outbox-chip" ' +
            'data-instance-id="' + escapeAttr(instIdForLink) + '" ' +
            'data-outbox-name="' + escapeAttr(f.name) + '" ' +
            'title="Download ' + escapeAttr(f.name) + '">' +
            '<span class="msg-outbox-chip-icon">&#11015;</span>' +
            '<span>' + escapeHtml(f.name) + '</span>' +
            (sizeStr ? '<span class="msg-outbox-chip-size">' + escapeHtml(sizeStr) + '</span>' : '') +
            '</a>';
        }).join('') +
      '</div>';
    }

    // Action buttons — mind/coordinator stamps `actions: [...]` on
    // plan-preview and arm-escalation messages so the dashboard can
    // render single-tap buttons instead of asking the user to type a
    // slash command. Older hosts that don't ship the field render
    // exactly as before (the body of the message still spells out the
    // slash commands as a fallback).
    var actionsHtml = '';
    if (m.role === 'assistant' && Array.isArray(m.actions) && m.actions.length > 0) {
      actionsHtml = '<div class="msg-actions" data-msg-actions="' +
        escapeAttr(JSON.stringify(m.actions)) + '">' +
        m.actions.map(function (a, i) {
          var style = a.style && /^[a-z]+$/i.test(a.style) ? a.style : 'secondary';
          return '<button type="button" ' +
            'class="msg-action-btn msg-action-' + escapeAttr(style) + '" ' +
            'data-action-idx="' + i + '">' +
            escapeHtml(a.label || a.command || '???') +
            '</button>';
        }).join('') +
      '</div>';
    }

    return (
      '<div class="' + cls + '"' + cmsgAttr + '>' +
        senderHtml +
        attachHtml +
        rendered +
        outboxHtml +
        actionsHtml +
        timeHtml +
      '</div>'
    );
  }

  /**
   * The senders of a prompt polpo framed from other agents' messages
   * (src/server/session-messages.js), or null when it is not one. Text
   * can look like a frame (a prompt you or a gateway caller typed), so
   * each block's marker must be one polpo delivered (`delivered`: marker
   * -> { from, for, endorsed, decidedOn, decidedAt } from the server), and
   * the sender shown is polpo's record of it, not the header's. Only the
   * header that opens each block is read, and each block is skipped up to
   * its own end marker.
   *
   * A desk session (VSCode or a terminal) gets the frame through its inbox
   * hook, so its transcript holds it inside Claude Code's hook note. That
   * note is never your prompt: when polpo no longer knows its markers (it
   * restarted since), the blocks come back as { unknown: true }.
   */
  function senderLabel(s) {
    if (s.unknown) return 'Relayed by polpo from another agent (polpo no longer has its record: it restarted since)';
    var who = 'From ' + escapeHtml(String(s.from || 'another agent')) + (s.for ? ' for ' + escapeHtml(String(s.for)) : '');
    if (!s.endorsed) return who;
    var when = s.decidedAt ? new Date(s.decidedAt).toLocaleString() : '';
    return who + ' &middot; approved by you as your instruction' + (when ? ' (' + escapeHtml(when) + ')' : '');
  }

  function relayedSenders(content, delivered) {
    if (typeof content !== 'string') return null;
    var wrapper = /^<task-notification>\n<summary>[A-Za-z]+ hook feedback<\/summary>\n<\/task-notification>\n<system-reminder>\n[A-Za-z]+ hook blocking error from command "[^"\n]{1,200}": (?=polpo relays )/.exec(content);
    var inHookNote = !!wrapper;
    if (inHookNote) content = content.slice(wrapper[0].length);
    if (content.indexOf('polpo relays ') !== 0) return null;
    var known = delivered && typeof delivered.get === 'function' ? delivered : null;
    if (!known && !inHookNote) return null;
    var head = /<<polpo-message ([0-9a-f]{16}) from="([a-z]+:[a-z0-9._-]+@[a-z0-9.-]+)"(?: for="([a-z]+:[a-z0-9._-]+@[a-z0-9.-]+)")? via="[^"\n]*"[^\n]*>>\n/g;
    var out = [];
    var pos = 0;
    var m;
    head.lastIndex = 0;
    while ((m = head.exec(content)) !== null) {
      if (m.index < pos) continue;
      var end = content.indexOf('\n<<end polpo-message ' + m[1] + '>>', head.lastIndex);
      if (end < 0) break;
      var rec = known ? known.get(m[1]) : null;
      if (rec) {
        var who = { from: rec.from, for: rec.for || null };
        if (rec.endorsed === true) { who.endorsed = true; who.decidedOn = rec.decidedOn || null; who.decidedAt = rec.decidedAt || null; }
        out.push(who);
      } else if (inHookNote) {
        out.push({ unknown: true });
      } else {
        return null;
      }
      pos = end;
      head.lastIndex = end;
    }
    return out.length ? out : null;
  }

  function humanFileSize(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
    return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  /**
   * Render a unified tool block (tool_use + optional tool_result).
   * Shows: tool name header, description, IN command, OUT result.
   */
  function renderToolBlock(tool, result, timeHtml) {
    var name = tool.name || 'Tool';
    var description = '';
    var inputSummary = '';
    var isDiff = false;
    var isFileCreate = false;

    if (name === 'Bash' || name === 'bash') {
      description = tool.input && tool.input.description || '';
      inputSummary = tool.input && tool.input.command || '';
    } else if (name === 'Read') {
      inputSummary = tool.input && tool.input.file_path || '';
    } else if (name === 'Edit' && tool.input && tool.input.old_string && tool.input.new_string) {
      inputSummary = '';
      description = tool.input.file_path || 'file';
      isDiff = true;
    } else if (name === 'Write' && tool.input && tool.input.content) {
      inputSummary = '';
      description = tool.input.file_path || 'file';
      isFileCreate = true;
    } else if (name === 'Edit' || name === 'Write') {
      inputSummary = tool.input && tool.input.file_path || '';
      if (tool.input && tool.input.old_string) {
        description = 'Replace in file';
      }
    } else if (name === 'Grep') {
      inputSummary = tool.input && tool.input.pattern || '';
      if (tool.input && tool.input.path) {
        inputSummary += ' in ' + tool.input.path;
      }
    } else if (name === 'Glob') {
      inputSummary = tool.input && tool.input.pattern || '';
    } else if (name === 'WebSearch') {
      inputSummary = tool.input && tool.input.query || '';
    } else if (name === 'WebFetch') {
      inputSummary = tool.input && tool.input.url || '';
    } else if (name === 'Task' || name === 'TodoWrite') {
      description = tool.input && tool.input.description || '';
      inputSummary = '';
    } else if (name === 'ExitPlanMode') {
      description = 'Plan ready for review';
      inputSummary = '';
    } else if (name === 'EnterPlanMode') {
      description = 'Entering plan mode';
      inputSummary = '';
    } else if (name === 'AskUserQuestion') {
      var qs = tool.input && tool.input.questions || [];
      description = qs.length === 1 ? qs[0].question : qs.length + ' questions';
      inputSummary = '';
    } else {
      var rawInput = JSON.stringify(tool.input || {});
      if (rawInput.length > 150) rawInput = rawInput.slice(0, 150) + '...';
      inputSummary = rawInput;
    }

    // Build result HTML
    var resultHtml = '';
    if (result) {
      var output = result.content || '';
      output = output.replace(/<\/?tool_use_error>/g, '');
      var isError = result.isError;
      var isTruncated = output.length > 800;
      if (isTruncated) {
        output = output.slice(0, 800) + '\n... (' + result.content.length + ' chars)';
      }
      resultHtml =
        '<div class="tool-block-output' + (isError ? ' tool-error' : '') + '">' +
          '<div class="tool-block-label">OUT</div>' +
          '<pre>' + escapeHtml(output) + '</pre>' +
        '</div>';
    }

    // Diff view for Edit tool
    var diffHtml = '';
    if (isDiff) {
      diffHtml = renderDiffView(tool.input.old_string, tool.input.new_string, tool.input.file_path);
    } else if (isFileCreate) {
      var content = tool.input.content || '';
      var lines = content.split('\n');
      var maxLines = 20;
      var truncated = lines.length > maxLines;
      var shown = truncated ? lines.slice(0, maxLines) : lines;
      diffHtml =
        '<div class="diff-block">' +
          '<div class="diff-header">' + escapeHtml(tool.input.file_path || 'new file') + '</div>' +
          '<pre class="diff-body">' +
            shown.map(function (line, i) {
              return '<span class="diff-line-add"><span class="diff-gutter">' + (i + 1) + '</span>' + escapeHtml(line) + '</span>';
            }).join('') +
            (truncated ? '<span class="diff-line-ctx"><span class="diff-gutter">...</span> ' + (lines.length - maxLines) + ' more lines</span>' : '') +
          '</pre>' +
        '</div>';
    }

    var toolId = tool.id || '';

    return (
      '<div class="msg msg-tool-block"' + (toolId ? ' data-tool-id="' + escapeAttr(toolId) + '"' : '') + '>' +
        '<div class="tool-block-header">' +
          '<span class="tool-block-name">' + escapeHtml(name) + '</span>' +
          (description ? '<span class="tool-block-desc">' + escapeHtml(description) + '</span>' : '') +
        '</div>' +
        (inputSummary
          ? '<div class="tool-block-input">' +
              '<div class="tool-block-label">IN</div>' +
              '<pre>' + escapeHtml(inputSummary) + '</pre>' +
            '</div>'
          : '') +
        diffHtml +
        resultHtml +
        timeHtml +
      '</div>'
    );
  }

  /**
   * Render a unified diff view from old_string and new_string.
   */
  var diffIdCounter = 0;

  // Syntax highlight rules (applied to already-escaped HTML)
  var SYNTAX_RULES = {
    js: [
      { pattern: /\b(const|let|var|function|return|if|else|for|while|class|import|export|from|async|await|new|this|try|catch|throw|typeof|instanceof|switch|case|break|continue|default|yield)\b/g, cls: 'syn-keyword' },
      { pattern: /\b(true|false|null|undefined|NaN|Infinity)\b/g, cls: 'syn-literal' },
      { pattern: /\b(\d+\.?\d*)\b/g, cls: 'syn-number' },
    ],
    py: [
      { pattern: /\b(def|class|if|elif|else|for|while|return|import|from|as|try|except|raise|with|yield|async|await|pass|break|continue|lambda|in|not|and|or|is)\b/g, cls: 'syn-keyword' },
      { pattern: /\b(True|False|None)\b/g, cls: 'syn-literal' },
      { pattern: /\b(\d+\.?\d*)\b/g, cls: 'syn-number' },
    ],
    go: [
      { pattern: /\b(func|package|import|return|if|else|for|range|switch|case|break|continue|default|var|const|type|struct|interface|map|chan|go|defer|select|fallthrough)\b/g, cls: 'syn-keyword' },
      { pattern: /\b(true|false|nil|iota)\b/g, cls: 'syn-literal' },
      { pattern: /\b(\d+\.?\d*)\b/g, cls: 'syn-number' },
    ],
    sh: [
      { pattern: /\b(if|then|else|elif|fi|for|while|do|done|case|esac|function|return|exit|local|export|source|set)\b/g, cls: 'syn-keyword' },
      { pattern: /\b(\d+)\b/g, cls: 'syn-number' },
    ],
  };
  var EXT_TO_LANG = {
    '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.jsx': 'js',
    '.ts': 'js', '.tsx': 'js', '.py': 'py', '.go': 'go',
    '.sh': 'sh', '.bash': 'sh', '.rs': 'go',
  };

  function highlightSyntax(escapedText, filePath) {
    if (!filePath) return escapedText;
    var dotIdx = filePath.lastIndexOf('.');
    if (dotIdx === -1) return escapedText;
    var ext = filePath.slice(dotIdx).toLowerCase();
    var rules = SYNTAX_RULES[EXT_TO_LANG[ext]];
    if (!rules) return escapedText;
    var tokens = [];
    var result = escapedText;
    rules.forEach(function (rule) {
      result = result.replace(rule.pattern, function (match) {
        var idx = tokens.length;
        tokens.push('<span class="' + rule.cls + '">' + match + '</span>');
        return '\x00SYN' + idx + '\x00';
      });
    });
    return result.replace(/\x00SYN(\d+)\x00/g, function (m, idx) { return tokens[parseInt(idx)]; });
  }

  function computeWordDiff(oldText, newText) {
    var oldWords = oldText.split(/(\s+)/);
    var newWords = newText.split(/(\s+)/);
    if (oldWords.length > 100 || newWords.length > 100) {
      return { oldHtml: escapeHtml(oldText), newHtml: escapeHtml(newText) };
    }
    var m = oldWords.length, n = newWords.length;
    var dp = [];
    for (var i = 0; i <= m; i++) {
      dp[i] = [];
      for (var j = 0; j <= n; j++) {
        if (i === 0 || j === 0) dp[i][j] = 0;
        else if (oldWords[i - 1] === newWords[j - 1]) dp[i][j] = dp[i - 1][j - 1] + 1;
        else dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
      }
    }
    var oldParts = [], newParts = [];
    var oi = m, ni = n;
    while (oi > 0 || ni > 0) {
      if (oi > 0 && ni > 0 && oldWords[oi - 1] === newWords[ni - 1]) {
        oldParts.unshift(escapeHtml(oldWords[oi - 1]));
        newParts.unshift(escapeHtml(newWords[ni - 1]));
        oi--; ni--;
      } else if (ni > 0 && (oi === 0 || dp[oi][ni - 1] >= dp[oi - 1][ni])) {
        newParts.unshift('<mark class="diff-word-add">' + escapeHtml(newWords[ni - 1]) + '</mark>');
        ni--;
      } else {
        oldParts.unshift('<mark class="diff-word-del">' + escapeHtml(oldWords[oi - 1]) + '</mark>');
        oi--;
      }
    }
    return { oldHtml: oldParts.join(''), newHtml: newParts.join('') };
  }

  function renderDiffView(oldStr, newStr, filePath) {
    var oldLines = (oldStr || '').split('\n');
    var newLines = (newStr || '').split('\n');
    var diff = computeLineDiff(oldLines, newLines);
    var addCount = 0, delCount = 0;
    diff.forEach(function (d) {
      if (d.type === 'add') addCount++;
      else if (d.type === 'del') delCount++;
    });

    // Word-level diff: pair adjacent del+add lines
    var enhanced = [];
    for (var i = 0; i < diff.length; i++) {
      if (diff[i].type === 'del' && i + 1 < diff.length && diff[i + 1].type === 'add') {
        var wd = computeWordDiff(diff[i].text, diff[i + 1].text);
        enhanced.push({ type: 'del', text: diff[i].text, html: wd.oldHtml });
        enhanced.push({ type: 'add', text: diff[i + 1].text, html: wd.newHtml });
        i++;
      } else {
        enhanced.push({ type: diff[i].type, text: diff[i].text, html: null });
      }
    }

    var oldLineNo = 1, newLineNo = 1;
    var linesHtml = enhanced.map(function (d) {
      var leftNum = '', rightNum = '';
      if (d.type === 'ctx') { leftNum = oldLineNo++; rightNum = newLineNo++; }
      else if (d.type === 'del') { leftNum = oldLineNo++; }
      else if (d.type === 'add') { rightNum = newLineNo++; }
      var prefix = d.type === 'add' ? '+' : d.type === 'del' ? '-' : ' ';
      var cls = d.type === 'add' ? 'diff-line-add' : d.type === 'del' ? 'diff-line-del' : 'diff-line-ctx';
      var content = d.html || highlightSyntax(escapeHtml(d.text), filePath);
      return '<span class="' + cls + '">' +
        '<span class="diff-gutter-num">' + leftNum + '</span>' +
        '<span class="diff-gutter-num">' + rightNum + '</span>' +
        '<span class="diff-gutter-sign">' + prefix + '</span>' +
        content + '</span>';
    }).join('');

    var isLong = enhanced.length > 30;
    var bodyId = 'diff-' + (++diffIdCounter);

    return (
      '<div class="diff-block">' +
        '<div class="diff-header">' +
          (filePath ? '<span class="diff-filepath">' + escapeHtml(filePath) + '</span>' : '') +
          '<span class="diff-stats">+' + addCount + ' -' + delCount + '</span>' +
          (isLong ? '<button class="btn-diff-toggle" data-target="' + bodyId + '" title="Expand">&#9660;</button>' : '') +
        '</div>' +
        '<pre class="diff-body' + (isLong ? ' diff-collapsed' : '') + '" id="' + bodyId + '">' + linesHtml + '</pre>' +
      '</div>'
    );
  }

  function computeLineDiff(oldLines, newLines) {
    if (oldLines.length + newLines.length > 200) {
      var result = [];
      oldLines.forEach(function (l) { result.push({ type: 'del', text: l }); });
      newLines.forEach(function (l) { result.push({ type: 'add', text: l }); });
      return result;
    }
    var m = oldLines.length, n = newLines.length;
    var dp = [];
    for (var i = 0; i <= m; i++) {
      dp[i] = [];
      for (var j = 0; j <= n; j++) {
        if (i === 0 || j === 0) { dp[i][j] = 0; }
        else if (oldLines[i - 1] === newLines[j - 1]) { dp[i][j] = dp[i - 1][j - 1] + 1; }
        else { dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]); }
      }
    }
    var diff = [];
    var oi = m, ni = n;
    while (oi > 0 || ni > 0) {
      if (oi > 0 && ni > 0 && oldLines[oi - 1] === newLines[ni - 1]) {
        diff.unshift({ type: 'ctx', text: oldLines[oi - 1] });
        oi--; ni--;
      } else if (ni > 0 && (oi === 0 || dp[oi][ni - 1] >= dp[oi - 1][ni])) {
        diff.unshift({ type: 'add', text: newLines[ni - 1] });
        ni--;
      } else {
        diff.unshift({ type: 'del', text: oldLines[oi - 1] });
        oi--;
      }
    }
    return diff;
  }

  /**
   * Only auto-scroll if user is already near the bottom (within 150px).
   * Use scrollToBottom(true) to force-scroll regardless (e.g. user sent a prompt).
   */
  function scrollToBottom(force) {
    if (force || isNearBottom()) {
      $conversation.scrollTop = $conversation.scrollHeight;
    }
  }

  function isNearBottom() {
    var threshold = 150;
    return ($conversation.scrollHeight - $conversation.scrollTop - $conversation.clientHeight) < threshold;
  }

  // Reverse infinite scroll: load older messages when sentinel is visible
  var _loadMoreObserver = new IntersectionObserver(function (entries) {
    entries.forEach(function (entry) {
      if (!entry.isIntersecting) return;
      var inst = instances.get(activeInstanceId);
      if (inst && inst._loadedFrom > 0 && !inst._loadingOlder) {
        loadOlderMessages(inst);
      }
    });
  }, { root: $conversation, threshold: 0.1 });

  // Re-observe sentinel after each render
  var _prevSentinel = null;
  var _origRenderConversation = renderConversation;
  renderConversation = function (skipScroll) {
    _origRenderConversation(skipScroll);
    // Observe new sentinel if present
    if (_prevSentinel) _loadMoreObserver.unobserve(_prevSentinel);
    var sentinel = document.getElementById('load-more-sentinel');
    if (sentinel) {
      _loadMoreObserver.observe(sentinel);
      _prevSentinel = sentinel;
    }
  };

  // Diff collapse/expand toggle (delegated)
  $conversation.addEventListener('click', function (e) {
    var toggle = e.target.closest('.btn-diff-toggle');
    if (toggle) {
      var targetId = toggle.getAttribute('data-target');
      var body = document.getElementById(targetId);
      if (body) {
        body.classList.toggle('diff-collapsed');
        toggle.innerHTML = body.classList.contains('diff-collapsed') ? '&#9660;' : '&#9650;';
      }
    }
  });

  // ---- Actions ----
  /**
   * Send a user prompt.
   *
   * Renders the bubble locally BEFORE the server round-trip so the user
   * sees their own text the instant they press Enter. The server's
   * echo back over WebSocket is then matched to the optimistic bubble
   * via a client-generated UUID (`clientMsgId`) and reconciles
   * (replaces the pending entry with the server-stamped one) instead
   * of producing a second bubble.
   *
   * Why a client UUID and not just "match by content + timestamp":
   *   - Content can repeat verbatim (slash commands, retries) — content
   *     match would coalesce distinct messages.
   *   - Timestamps drift between client and server.
   *   - The UUID is uniquely paired and survives reconnection.
   *
   * If the server doesn't echo within OPTIMISTIC_TIMEOUT_MS the bubble
   * flips to a failed visual state so the user knows their send didn't
   * land. The seq dedup defended further down the pipeline still
   * catches duplicate-broadcast delivery from any future bug.
   */
  function sendPrompt() {
    var text = $promptInput.value.trim();
    if ((!text && pendingAttachments.length === 0) || !activeInstanceId) return;
    if (pendingAttachments.length === 0 && handleCampaignCommand(text)) {
      $promptInput.value = '';
      $promptInput.style.height = 'auto';
      return;
    }

    var attachments = pendingAttachments.map(function (a) {
      return { id: a.id, path: a.path, filename: a.filename, mediaType: a.mediaType };
    });
    var clientMsgId = newClientMsgId();
    var finalText = text || (attachments.length > 0 ? 'See attached file(s).' : '');

    // 1. Optimistic local insert. Bubble appears immediately.
    var optimisticMsg = {
      role: 'user',
      content: finalText,
      source: 'mobile',
      attachments: attachments,
      clientMsgId: clientMsgId,
      _pending: true,
      timestamp: Date.now(),
    };
    var inst = instances.get(activeInstanceId);
    if (inst) {
      if (!inst.conversation) inst.conversation = [];
      inst.conversation.push(optimisticMsg);
      if (!inst._firstPrompt) {
        inst._firstPrompt = finalText;
        renderList();
      }
      appendMessage(optimisticMsg);
    }

    // 2. Ship to server. The clientMsgId rides along so the server's
    //    echo can be matched to the optimistic bubble.
    send({
      type: 'send_prompt',
      instanceId: activeInstanceId,
      text: finalText,
      attachments: attachments,
      clientMsgId: clientMsgId,
    });

    // 3. Failure timeout: if the server hasn't echoed within the
    //    deadline, mark the bubble as failed so the user knows.
    scheduleOptimisticTimeout(activeInstanceId, clientMsgId);

    clearAttachments();
    $promptInput.value = '';
    $promptInput.style.height = 'auto';
    // Immediately disable send button to prevent double-send while we wait
    // for the server to mark the instance busy. Gets re-enabled via
    // updateSendButton() on the next renderDetail() trigger.
    $btnSend.disabled = true;
    scrollToBottom(true);
  }

  // -----  Optimistic-render plumbing  ----------------------------------

  var OPTIMISTIC_TIMEOUT_MS = 10000;
  var optimisticTimers = {};   // clientMsgId -> setTimeout handle

  /**
   * Generate a per-message UUID for client→server→client matching.
   * The format is human-recognizable in the network tab when debugging
   * (`cmsg-<base36 epoch>-<random>`); the recipient treats it as an
   * opaque string.
   */
  function newClientMsgId() {
    return 'cmsg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function scheduleOptimisticTimeout(instanceId, clientMsgId) {
    if (optimisticTimers[clientMsgId]) clearTimeout(optimisticTimers[clientMsgId]);
    optimisticTimers[clientMsgId] = setTimeout(function () {
      delete optimisticTimers[clientMsgId];
      var inst = instances.get(instanceId);
      if (!inst || !inst.conversation) return;
      // Walk backwards so we hit the most-recent pending first
      for (var i = inst.conversation.length - 1; i >= 0; i--) {
        var m = inst.conversation[i];
        if (m && m._pending && m.clientMsgId === clientMsgId) {
          m._pending = false;
          m._failed = true;
          markBubbleFailed(clientMsgId);
          break;
        }
      }
    }, OPTIMISTIC_TIMEOUT_MS);
  }

  function clearOptimisticTimeout(clientMsgId) {
    if (optimisticTimers[clientMsgId]) {
      clearTimeout(optimisticTimers[clientMsgId]);
      delete optimisticTimers[clientMsgId];
    }
  }

  /**
   * Targeted DOM update on confirmation: find the pending bubble by
   * its data-client-msg-id and drop the .msg-pending class. We don't
   * re-render the whole conversation because that would scroll-jitter
   * the user out of the bottom-pinned view.
   */
  function markBubbleConfirmed(clientMsgId) {
    var el = $conversation.querySelector('.msg[data-client-msg-id="' + cssEscape(clientMsgId) + '"]');
    if (el) {
      el.classList.remove('msg-pending');
      el.classList.add('msg-confirmed');
    }
  }

  function markBubbleFailed(clientMsgId) {
    var el = $conversation.querySelector('.msg[data-client-msg-id="' + cssEscape(clientMsgId) + '"]');
    if (el) {
      el.classList.remove('msg-pending');
      el.classList.add('msg-failed');
    }
  }

  /**
   * CSS.escape shim for older browsers (and our usage of it inside
   * attribute selectors). The clientMsgId charset is constrained but
   * we escape defensively to avoid selector-injection bugs.
   */
  function cssEscape(s) {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(s);
    return String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  // ---- Mid-session model picker ----
  //
  // The detail-header pill shows the operator's last picked model for
  // this instance (defaulting to the model the session was created
  // with, when known). Clicking it opens a modal where they can pick a
  // preset or enter a custom id. Behaviour by agent:
  //
  //   - Claude: sends "/model <name>" as a regular prompt. Claude Code
  //     interprets that slash-command at the CLI level and switches the
  //     model for subsequent turns — no server changes required.
  //   - Everyone else: shows a warning that switching the model takes
  //     effect only after respawning the agent, and disables the apply
  //     button. The picker still lets the operator inspect the preset
  //     list, just without making a live change.
  var $detailModelPill = document.getElementById('detail-model');
  var $detailModelLabel = $detailModelPill && $detailModelPill.querySelector('.model-pill-label');
  var $detailModelValue = $detailModelPill && $detailModelPill.querySelector('.model-pill-value');
  var $detailOutboxPill = document.getElementById('detail-outbox');
  var $detailOutboxState = document.getElementById('outbox-pill-state');
  // Per-instance outbox state — server is authoritative; this is just a
  // local UI mirror keyed by instanceId so we don't refetch on every render.
  var instanceOutboxEnabled = {};

  function renderOutboxPill(inst) {
    if (!$detailOutboxPill) return;
    if (!inst || !inst.id) {
      $detailOutboxPill.classList.add('hidden');
      return;
    }
    $detailOutboxPill.classList.remove('hidden');
    var on = !!instanceOutboxEnabled[inst.id];
    if (on) {
      $detailOutboxPill.classList.add('outbox-on');
      $detailOutboxState.textContent = 'on';
    } else {
      $detailOutboxPill.classList.remove('outbox-on');
      $detailOutboxState.textContent = 'off';
    }
  }

  async function toggleOutbox() {
    var inst = instances.get(activeInstanceId);
    if (!inst) return;
    var nextOn = !instanceOutboxEnabled[inst.id];
    var endpoint = '/api/instances/' + encodeURIComponent(inst.id) + '/outbox/' + (nextOn ? 'enable' : 'disable');
    try {
      var resp = await fetch(endpoint, { method: 'POST', credentials: 'same-origin' });
      if (!resp.ok) throw new Error('http_' + resp.status);
      var data = await resp.json();
      instanceOutboxEnabled[inst.id] = !!data.enabled;
      renderOutboxPill(inst);
    } catch (err) {
      console.error('outbox toggle failed:', err);
    }
  }

  /**
   * Sync the outbox-enabled state for an instance from the server.
   * Called when the user opens an instance so the pill reflects truth
   * across reloads / multi-tab usage.
   */
  async function refreshOutboxState(instanceId) {
    if (!instanceId) return;
    try {
      var resp = await fetch('/api/instances/' + encodeURIComponent(instanceId) + '/outbox', {
        credentials: 'same-origin',
      });
      if (!resp.ok) return;
      var data = await resp.json();
      instanceOutboxEnabled[instanceId] = !!data.enabled;
      if (instances.has(instanceId)) renderOutboxPill(instances.get(instanceId));
    } catch (err) {
      // non-critical: leave pill in its current state
    }
  }

  if ($detailOutboxPill) {
    $detailOutboxPill.addEventListener('click', toggleOutbox);
  }

  // Delegated handler for outbox download chips. The chip carries the
  // instanceId + filename in data-* attributes so a single listener
  // covers chips on every rendered message.
  document.addEventListener('click', function (e) {
    var chip = e.target && e.target.closest && e.target.closest('.msg-outbox-chip');
    if (!chip) return;
    e.preventDefault();
    var iid = chip.getAttribute('data-instance-id');
    var name = chip.getAttribute('data-outbox-name');
    if (!iid || !name) return;
    // Open in a new tab so the browser's download UI handles auth +
    // save. credentials: 'include' isn't needed for a same-origin
    // navigation; the dashboard cookie/session ride along.
    var url = '/api/instances/' + encodeURIComponent(iid) + '/outbox/' + encodeURIComponent(name);
    window.location.href = url;
  });

  /**
   * Delegated handler for action buttons inside assistant messages
   * (mind plan-preview + arm-escalation bubbles). Each .msg-actions
   * container carries the JSON-encoded action list as a data-* attr,
   * and each .msg-action-btn carries its index into that list. We
   * dispatch the action based on `kind`:
   *   - 'send': fire a send_prompt with the command string verbatim.
   *   - 'input': swap the button row for an inline text field; on
   *     submit, dispatch `<command> <user text>`.
   *
   * After dispatching, the button row disables itself so the user
   * can't fire the same action twice while the mind is processing.
   */
  document.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest && e.target.closest('.msg-action-btn');
    if (!btn) return;
    var container = btn.closest('.msg-actions');
    if (!container) return;
    if (container.classList.contains('msg-actions-fired')) return;
    var idx = parseInt(btn.getAttribute('data-action-idx'), 10);
    var actions;
    try { actions = JSON.parse(container.getAttribute('data-msg-actions')); } catch (err) {}
    if (!Array.isArray(actions) || !actions[idx]) return;
    var action = actions[idx];
    if (action.kind === 'input') {
      openActionInput(container, action);
    } else {
      // 'send' (default): dispatch immediately
      dispatchActionCommand(container, action.command);
    }
  });

  function openActionInput(container, action) {
    // Replace the button row contents with a labeled text input + Send / Cancel
    container.classList.add('msg-actions-input-mode');
    var promptHint = action.inputPrompt || 'Type your reply…';
    container.innerHTML =
      '<input type="text" class="msg-action-input" placeholder="' + escapeAttr(promptHint) + '" autocomplete="off">' +
      '<button type="button" class="msg-action-input-send msg-action-btn msg-action-primary">Send</button>' +
      '<button type="button" class="msg-action-input-cancel msg-action-btn msg-action-secondary">Cancel</button>';
    var input = container.querySelector('.msg-action-input');
    var sendBtn = container.querySelector('.msg-action-input-send');
    var cancelBtn = container.querySelector('.msg-action-input-cancel');
    if (input) {
      input.focus();
      input.addEventListener('keydown', function (kev) {
        if (kev.key === 'Enter') {
          kev.preventDefault();
          sendBtn.click();
        } else if (kev.key === 'Escape') {
          kev.preventDefault();
          cancelBtn.click();
        }
      });
    }
    sendBtn.addEventListener('click', function () {
      var text = (input.value || '').trim();
      if (!text) { input.focus(); return; }
      // Final command = "/tweak this and that"
      dispatchActionCommand(container, action.command + ' ' + text);
    });
    cancelBtn.addEventListener('click', function () {
      // Restore the original buttons by re-rendering the active
      // detail. Simpler than tracking original HTML — and renderDetail
      // is already idempotent.
      container.classList.remove('msg-actions-input-mode');
      if (typeof renderDetail === 'function') renderDetail();
    });
  }

  function dispatchActionCommand(container, commandText) {
    if (!activeInstanceId) return;
    container.classList.add('msg-actions-fired');
    var buttons = container.querySelectorAll('button, input');
    for (var i = 0; i < buttons.length; i++) buttons[i].disabled = true;

    // Reuse the same optimistic-send path the prompt input uses so the
    // user's command shows up as a bubble immediately and the mind
    // sees it as a normal user message.
    var clientMsgId = newClientMsgId();
    var inst = instances.get(activeInstanceId);
    if (inst) {
      if (!inst.conversation) inst.conversation = [];
      var optimisticMsg = {
        role: 'user',
        content: commandText,
        source: 'mobile',
        attachments: [],
        clientMsgId: clientMsgId,
        _pending: true,
        timestamp: Date.now(),
      };
      inst.conversation.push(optimisticMsg);
      appendMessage(optimisticMsg);
    }
    send({
      type: 'send_prompt',
      instanceId: activeInstanceId,
      text: commandText,
      attachments: [],
      clientMsgId: clientMsgId,
    });
    scheduleOptimisticTimeout(activeInstanceId, clientMsgId);
    scrollToBottom(true);
  }
  var $modelPickerModal = document.getElementById('model-picker-modal');
  var $modelPickerList = document.getElementById('model-picker-list');
  var $modelPickerCustom = document.getElementById('model-picker-custom');
  var $modelPickerHint = document.getElementById('model-picker-hint');
  var $modelPickerWarning = document.getElementById('model-picker-warning');
  var $modelPickerApply = document.getElementById('btn-model-picker-apply');
  var $btnCloseModelPicker = document.getElementById('btn-close-model-picker');
  var modelPickerSelected = '';

  function renderModelPill(inst, agentType) {
    if (!$detailModelPill) return;
    if (!inst || !inst.id) {
      $detailModelPill.classList.add('hidden');
      return;
    }
    var current = instanceModelHint[inst.id] != null ? instanceModelHint[inst.id] : (inst.model || '');
    $detailModelLabel.textContent = 'model';
    $detailModelValue.textContent = modelLabelFor(agentType, current);
    $detailModelPill.classList.remove('hidden');
    // Stash the agent type on the element so the click handler doesn't
    // have to re-derive it (and the modal picks the right preset list).
    $detailModelPill.dataset.agentType = agentType;
    $detailModelPill.dataset.current = current;
  }

  function openModelPicker() {
    var inst = instances.get(activeInstanceId);
    if (!inst || !$modelPickerModal) return;
    var agentType = ($detailModelPill && $detailModelPill.dataset.agentType) || inst.agentType || 'claude';
    var current = ($detailModelPill && $detailModelPill.dataset.current) || '';
    var spec = AGENT_MODELS[agentType] || AGENT_MODELS.claude;
    modelPickerSelected = current;

    // Populate the preset list as radio-like buttons
    $modelPickerList.replaceChildren();
    spec.presets.forEach(function (preset) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'model-picker-row' + (preset.id === current ? ' selected' : '');
      btn.dataset.modelId = preset.id;
      var label = document.createElement('span');
      label.className = 'model-picker-row-label';
      label.textContent = preset.label;
      btn.appendChild(label);
      if (preset.id === current) {
        var check = document.createElement('span');
        check.className = 'model-picker-row-check';
        check.textContent = '✓';
        btn.appendChild(check);
      }
      btn.addEventListener('click', function () {
        modelPickerSelected = preset.id;
        // Visually mark and clear other rows
        var rows = $modelPickerList.querySelectorAll('.model-picker-row');
        for (var i = 0; i < rows.length; i++) rows[i].classList.remove('selected');
        btn.classList.add('selected');
        $modelPickerCustom.value = '';
      });
      $modelPickerList.appendChild(btn);
    });
    // Pre-fill the custom field when the current model isn't a preset
    var isPreset = spec.presets.some(function (p) { return p.id === current; });
    $modelPickerCustom.value = isPreset ? '' : (current || '');

    // Hint + warning per agent capability
    if (spec.slashSwitch) {
      $modelPickerHint.textContent = 'This agent supports live model switching via a slash-command. The new model takes effect on the next prompt.';
      $modelPickerWarning.classList.add('hidden');
      $modelPickerApply.disabled = false;
      $modelPickerApply.textContent = 'Apply';
    } else {
      $modelPickerHint.textContent = 'This agent only accepts a model at startup, so switching mid-session is recorded locally only — you will need to start a new session for the change to take effect.';
      $modelPickerWarning.textContent = 'Heads up: the running agent will continue using its current model. Use the new-session button (＋) to actually switch.';
      $modelPickerWarning.classList.remove('hidden');
      $modelPickerApply.disabled = false;
      $modelPickerApply.textContent = 'Remember this choice';
    }

    $modelPickerModal.classList.remove('hidden');
    requestAnimationFrame(function () { $modelPickerModal.classList.add('visible'); });
    setTimeout(function () { $modelPickerCustom.focus(); }, 350);
  }

  function applyModelPicker() {
    var inst = instances.get(activeInstanceId);
    if (!inst || !$modelPickerModal) return;
    var agentType = ($detailModelPill && $detailModelPill.dataset.agentType) || inst.agentType || 'claude';
    var spec = AGENT_MODELS[agentType] || AGENT_MODELS.claude;

    // Custom input wins when present (lets the operator override any
    // selected preset by typing).
    var modelId = $modelPickerCustom.value.trim() || modelPickerSelected;
    // Empty string is valid — means "back to default" — but the slash
    // path can't express that, so for claude we treat empty as "no-op".
    if (spec.slashSwitch && modelId) {
      // Send "/model <id>" via the existing prompt API. The agent's
      // stdin handler routes any text to claude; the slash command is
      // interpreted by Claude Code itself.
      send({
        type: 'send_prompt',
        instanceId: inst.id,
        text: (spec.slashCommand || '/model') + ' ' + modelId,
        attachments: [],
      });
    }
    // Update the local hint regardless of agent type — the operator
    // explicitly picked this, so the pill should reflect that even when
    // the underlying agent won't honour it until respawn.
    instanceModelHint[inst.id] = modelId;
    renderModelPill(inst, agentType);
    closeModelPicker();
  }

  function closeModelPicker() {
    if (!$modelPickerModal) return;
    $modelPickerModal.classList.remove('visible');
    setTimeout(function () { $modelPickerModal.classList.add('hidden'); }, 300);
  }

  if ($detailModelPill) {
    $detailModelPill.addEventListener('click', openModelPicker);
  }
  if ($modelPickerApply) {
    $modelPickerApply.addEventListener('click', applyModelPicker);
  }
  if ($btnCloseModelPicker) {
    $btnCloseModelPicker.addEventListener('click', closeModelPicker);
  }
  if ($modelPickerModal) {
    $modelPickerModal.addEventListener('click', function (e) {
      if (e.target === $modelPickerModal) closeModelPicker();
    });
  }
  if ($modelPickerCustom) {
    // Custom text wins; clear the highlighted preset row when typing.
    $modelPickerCustom.addEventListener('input', function () {
      if ($modelPickerCustom.value.trim()) {
        var rows = $modelPickerList.querySelectorAll('.model-picker-row');
        for (var i = 0; i < rows.length; i++) rows[i].classList.remove('selected');
        modelPickerSelected = '';
      }
    });
  }

  // ---- Template Bar ----
  var $templateBar = document.getElementById('template-bar');

  function renderTemplateBar() {
    var inst = instances.get(activeInstanceId);
    if (!inst) { $templateBar.classList.add('hidden'); return; }
    var agentType = inst.agentType || 'claude';
    var all = DEFAULT_TEMPLATES.concat(customTemplates);
    var filtered = all.filter(function (t) {
      if (!t.agents || t.agents.length === 0) return true;
      return t.agents.indexOf(agentType) !== -1;
    });
    if (filtered.length === 0) { $templateBar.classList.add('hidden'); return; }
    $templateBar.classList.remove('hidden');
    $templateBar.innerHTML = filtered.map(function (t) {
      var isCustom = !DEFAULT_TEMPLATES.some(function (d) { return d.id === t.id; });
      return '<button class="template-btn' + (isCustom ? ' template-custom' : '') + '" ' +
        'data-template-text="' + escapeAttr(t.text) + '">' +
        escapeHtml(t.label) + '</button>';
    }).join('') +
    '<button class="template-btn template-add" title="Add custom template">+</button>';
  }

  $templateBar.addEventListener('click', function (e) {
    var btn = e.target.closest('.template-btn');
    if (!btn) return;
    if (btn.classList.contains('template-add')) {
      var label = prompt('Template name (max 40 chars):');
      if (!label) return;
      label = label.trim().slice(0, 40);
      if (!label) return;
      var text = prompt('Template text (max 500 chars):');
      if (!text) return;
      text = text.trim().slice(0, MAX_TEMPLATE_LENGTH);
      if (!text) return;
      customTemplates.push({ id: 'custom-' + Date.now(), label: label, text: text, agents: [] });
      saveCustomTemplates(customTemplates);
      renderTemplateBar();
      return;
    }
    var text = btn.getAttribute('data-template-text');
    if (!text) return;
    $promptInput.value = text;
    $promptInput.style.height = 'auto';
    $promptInput.style.height = Math.min($promptInput.scrollHeight, 120) + 'px';
    updateSendButton();
    $promptInput.focus();
  });

  $templateBar.addEventListener('contextmenu', function (e) {
    var btn = e.target.closest('.template-custom');
    if (!btn) return;
    e.preventDefault();
    var text = btn.getAttribute('data-template-text');
    if (confirm('Remove this custom template?')) {
      customTemplates = customTemplates.filter(function (t) { return t.text !== text; });
      saveCustomTemplates(customTemplates);
      renderTemplateBar();
    }
  });

  function updateSendButton() {
    var hasContent = $promptInput.value.trim() || pendingAttachments.length > 0;
    $btnSend.disabled = !hasContent;
  }

  function takeover(instanceId) {
    $btnTakeover.disabled = true;
    $btnTakeover.textContent = 'Taking over...';
    authFetch('/api/instances/' + instanceId + '/takeover', { method: 'POST' })
      .then(function (r) {
        if (!r.ok) {
          return r.json().then(function (err) {
            throw new Error(err.error || 'Takeover failed (' + r.status + ')');
          });
        }
        return r.json();
      })
      .then(function (result) {
        if (result.instanceId) {
          var tryOpen = function (attempts) {
            if (instances.has(result.instanceId)) {
              openDetail(result.instanceId);
            } else if (attempts > 0) {
              setTimeout(function () { tryOpen(attempts - 1); }, 500);
            } else {
              // Polling exhausted — force refresh instances and retry once
              authFetch('/api/instances').then(function (r) { return r.json(); }).then(function (list) {
                list.forEach(function (inst) {
                  inst.conversation = inst.conversation || [];
                  inst._firstPrompt = inst.firstPrompt || null;
                  instances.set(inst.id, inst);
                });
                if (instances.has(result.instanceId)) {
                  openDetail(result.instanceId);
                } else {
                  $btnTakeover.disabled = false;
                  $btnTakeover.textContent = 'Take Over Session';
                  alert('Takeover succeeded but the new instance did not appear. Try again.');
                }
              }).catch(function () {
                $btnTakeover.disabled = false;
                $btnTakeover.textContent = 'Take Over Session';
              });
            }
          };
          tryOpen(6);
        } else {
          throw new Error(result.error || 'No instance returned');
        }
      })
      .catch(function (err) {
        $btnTakeover.disabled = false;
        $btnTakeover.textContent = 'Take Over Session';
        if (err.message !== 'Unauthorized') {
          alert('Takeover failed: ' + err.message);
        }
      });
  }

  // ---- Event Listeners ----
  $btnBack.addEventListener('click', closeDetail);

  $btnSend.addEventListener('click', function () {
    if (recognition && isRecording) stopRecording();
    sendPrompt();
  });

  // ---- Voice Input ----
  var $btnMic = document.getElementById('btn-mic');
  var SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  var recognition = null;
  var isRecording = false;

  if (SpeechRecognition) {
    $btnMic.classList.remove('hidden');
    recognition = new SpeechRecognition();
    recognition.continuous = true;
    recognition.interimResults = false;

    recognition.onresult = function (event) {
      var transcript = '';
      for (var i = event.resultIndex; i < event.results.length; i++) {
        if (event.results[i].isFinal) {
          transcript += event.results[i][0].transcript;
        }
      }
      if (transcript) {
        $promptInput.value += ($promptInput.value ? ' ' : '') + transcript;
        $promptInput.style.height = 'auto';
        $promptInput.style.height = Math.min($promptInput.scrollHeight, 120) + 'px';
        updateSendButton();
      }
    };
    recognition.onerror = function (event) {
      stopRecording();
      var errMsg = event.error || 'unknown error';
      if (errMsg === 'not-allowed') {
        alert('Microphone access denied. Speech recognition requires HTTPS (or localhost).');
      } else if (errMsg === 'no-speech') {
        // Silence — no alert needed
      } else {
        alert('Speech recognition error: ' + errMsg);
      }
    };
    recognition.onend = function () { if (isRecording) stopRecording(); };
  }

  function startRecording() {
    if (!recognition) return;
    isRecording = true;
    $btnMic.classList.add('recording');
    $promptInput.classList.add('recording');
    recognition.start();
  }

  function stopRecording() {
    if (!recognition) return;
    isRecording = false;
    $btnMic.classList.remove('recording');
    $promptInput.classList.remove('recording');
    try { recognition.stop(); } catch (e) {}
  }

  $btnMic.addEventListener('click', function () {
    if (isRecording) stopRecording();
    else startRecording();
  });

  $btnTakeover.addEventListener('click', function () {
    if (activeInstanceId) takeover(activeInstanceId);
  });

  $btnTakeoverAbort.addEventListener('click', function () {
    if (!activeInstanceId) return;
    $btnTakeoverAbort.disabled = true;
    $btnTakeoverAbort.textContent = 'Aborting...';
    // Try to abort the running task, then take over regardless.
    // For auto-discovered instances the abort may fail (no agent socket),
    // but takeover with --resume will start a new process anyway.
    authFetch('/api/instances/' + activeInstanceId + '/abort', { method: 'POST' })
      .finally(function () {
        setTimeout(function () {
          takeover(activeInstanceId);
        }, 1000);
      });
  });

  $btnTakeoverWait.addEventListener('click', function () {
    if (!activeInstanceId) return;
    var instId = activeInstanceId;
    $btnTakeoverWait.disabled = true;
    $btnTakeoverWait.textContent = 'Waiting...';
    // Poll until idle, then auto-takeover
    var waitTimer = setInterval(function () {
      var inst = instances.get(instId);
      if (!inst || inst.status !== 'busy') {
        clearInterval(waitTimer);
        $btnTakeoverWait.disabled = false;
        $btnTakeoverWait.textContent = 'Wait for Idle';
        if (inst && instId === activeInstanceId) {
          takeover(instId);
        }
      }
    }, 1000);
  });

  $btnAbort.addEventListener('click', function () {
    if (activeInstanceId && confirm('Abort current task?')) {
      send({ type: 'abort', instanceId: activeInstanceId });
    }
  });

  $btnApprove.addEventListener('click', function () {
    if (activeInstanceId) {
      // Optimistic UI: hide banner immediately
      var inst = instances.get(activeInstanceId);
      if (inst) {
        inst.pendingApproval = null;
        inst.status = 'busy';
      }
      renderDetail();
      authFetch('/api/instances/' + activeInstanceId + '/approve', { method: 'POST' })
        .catch(function () {});
    }
  });

  $btnApproveAll.addEventListener('click', function () {
    if (activeInstanceId) {
      // Optimistic UI: set auto-approve and hide banner
      var inst = instances.get(activeInstanceId);
      if (inst) {
        inst.autoApprove = true;
        inst.pendingApproval = null;
        inst.status = 'busy';
      }
      renderDetail();
      authFetch('/api/instances/' + activeInstanceId + '/auto-approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: true }),
      }).catch(function () {});
    }
  });

  $btnReject.addEventListener('click', function () {
    if (activeInstanceId) {
      var inst = instances.get(activeInstanceId);
      if (inst) {
        inst.pendingApproval = null;
        inst.status = 'busy';
      }
      renderDetail();
      authFetch('/api/instances/' + activeInstanceId + '/reject', { method: 'POST' })
        .catch(function () {});
    }
  });

  // ---- Swipe Gestures on Approval Banner ----
  (function () {
    var startX = 0, startY = 0, swiping = false, swipeDebounce = false;
    $approvalBanner.addEventListener('touchstart', function (e) {
      if (swipeDebounce) return;
      var t = e.touches[0];
      startX = t.clientX;
      startY = t.clientY;
      swiping = true;
      $approvalBanner.style.transition = 'none';
    });
    $approvalBanner.addEventListener('touchmove', function (e) {
      if (!swiping) return;
      var t = e.touches[0];
      var deltaX = t.clientX - startX;
      var deltaY = t.clientY - startY;
      if (Math.abs(deltaY) > Math.abs(deltaX)) { swiping = false; $approvalBanner.style.transform = ''; return; }
      e.preventDefault();
      $approvalBanner.style.transform = 'translateX(' + deltaX + 'px)';
      $approvalBanner.style.opacity = Math.max(0.3, 1 - Math.abs(deltaX) / $approvalBanner.offsetWidth);
    }, { passive: false });
    $approvalBanner.addEventListener('touchend', function (e) {
      if (!swiping) return;
      swiping = false;
      var t = e.changedTouches[0];
      var deltaX = t.clientX - startX;
      var threshold = $approvalBanner.offsetWidth * 0.3;
      $approvalBanner.style.transition = 'transform 0.2s, opacity 0.2s';
      if (deltaX > threshold && activeInstanceId) {
        // Swipe right = approve
        swipeDebounce = true;
        $approvalBanner.style.transform = 'translateX(100%)';
        $approvalBanner.style.opacity = '0';
        if (navigator.vibrate) navigator.vibrate(50);
        setTimeout(function () {
          $btnApprove.click();
          $approvalBanner.style.transform = '';
          $approvalBanner.style.opacity = '';
          swipeDebounce = false;
        }, 200);
      } else if (deltaX < -threshold && activeInstanceId) {
        // Swipe left = reject
        swipeDebounce = true;
        $approvalBanner.style.transform = 'translateX(-100%)';
        $approvalBanner.style.opacity = '0';
        if (navigator.vibrate) navigator.vibrate(50);
        setTimeout(function () {
          $btnReject.click();
          $approvalBanner.style.transform = '';
          $approvalBanner.style.opacity = '';
          swipeDebounce = false;
        }, 200);
      } else {
        $approvalBanner.style.transform = '';
        $approvalBanner.style.opacity = '';
      }
    });
  })();

  // Plan banner handlers
  $btnPlanToggle.addEventListener('click', function () {
    $planContent.classList.toggle('collapsed');
    $btnPlanToggle.innerHTML = $planContent.classList.contains('collapsed') ? '&#9660;' : '&#9650;';
  });

  $btnPlanApprove.addEventListener('click', function () {
    if (activeInstanceId) {
      var inst = instances.get(activeInstanceId);
      if (inst) {
        inst.pendingApproval = null;
        inst.status = 'busy';
      }
      renderDetail();
      authFetch('/api/instances/' + activeInstanceId + '/approve', { method: 'POST' })
        .catch(function () {});
    }
  });

  $btnPlanReject.addEventListener('click', function () {
    if (activeInstanceId) {
      var inst = instances.get(activeInstanceId);
      if (inst) {
        inst.pendingApproval = null;
        inst.status = 'busy';
      }
      renderDetail();
      authFetch('/api/instances/' + activeInstanceId + '/reject', { method: 'POST' })
        .catch(function () {});
    }
  });

  // Question banner handlers
  $btnQuestionSubmit.addEventListener('click', function () {
    if (!activeInstanceId) return;
    var answers = collectAnswers();
    var inst = instances.get(activeInstanceId);
    if (inst) {
      inst.pendingApproval = null;
      inst.status = 'busy';
    }
    renderDetail();
    authFetch('/api/instances/' + activeInstanceId + '/answer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ answers: answers }),
    }).catch(function () {});
  });

  $btnQuestionReject.addEventListener('click', function () {
    if (activeInstanceId) {
      var inst = instances.get(activeInstanceId);
      if (inst) {
        inst.pendingApproval = null;
        inst.status = 'busy';
      }
      renderDetail();
      authFetch('/api/instances/' + activeInstanceId + '/reject', { method: 'POST' })
        .catch(function () {});
    }
  });

  $btnStopAutoApprove.addEventListener('click', function () {
    if (activeInstanceId) {
      var inst = instances.get(activeInstanceId);
      if (inst) inst.autoApprove = false;
      renderDetail();
      authFetch('/api/instances/' + activeInstanceId + '/auto-approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: false }),
      }).catch(function () {});
    }
  });

  $promptInput.addEventListener('input', function () {
    updateSendButton();
    // Auto-resize
    this.style.height = 'auto';
    this.style.height = Math.min(this.scrollHeight, 120) + 'px';
  });

  $promptInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendPrompt();
    }
  });

  // ---- Attachments ----
  $btnAttach.addEventListener('click', function () {
    $fileInput.click();
  });

  $fileInput.addEventListener('change', function () {
    var files = Array.from(this.files);
    this.value = ''; // reset so same file can be picked again
    files.forEach(function (file) {
      uploadFile(file);
    });
  });

  // Paste images straight from the clipboard. Listens on the prompt
  // input so it only fires while the user is composing a message;
  // attaching on document would intercept paste in other contexts.
  // Browsers expose pasted images as File objects via
  // event.clipboardData.items[i].getAsFile() with type 'image/*'.
  // Text paste keeps its default behaviour (we only preventDefault
  // when at least one image was found).
  $promptInput.addEventListener('paste', function (e) {
    if (!e.clipboardData || !e.clipboardData.items) return;
    var images = [];
    for (var i = 0; i < e.clipboardData.items.length; i++) {
      var item = e.clipboardData.items[i];
      if (item && item.kind === 'file' && item.type && item.type.indexOf('image/') === 0) {
        var blob = item.getAsFile();
        if (blob) images.push(blob);
      }
    }
    if (images.length === 0) return; // let the browser handle text paste
    e.preventDefault();
    images.forEach(function (blob) {
      // Pasted images come without a real filename. Give them a
      // deterministic-ish one so the server-side sanitizer is happy.
      var ext = (blob.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '').toLowerCase();
      var stamped = new File(
        [blob],
        'pasted-' + new Date().toISOString().replace(/[:.]/g, '-') + '.' + ext,
        { type: blob.type, lastModified: Date.now() }
      );
      uploadFile(stamped);
    });
  });

  function uploadFile(file) {
    if (file.size > 10 * 1024 * 1024) {
      alert('File too large (max 10MB): ' + file.name);
      return;
    }

    var reader = new FileReader();
    reader.onload = function () {
      var base64 = reader.result.split(',')[1]; // strip data:...;base64, prefix
      authFetch('/api/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: file.name,
          mediaType: file.type || 'application/octet-stream',
          data: base64,
        }),
      })
      .then(function (r) { return r.json(); })
      .then(function (result) {
        var att = {
          id: result.id,
          path: result.path,
          filename: result.filename,
          mediaType: result.mediaType,
          previewUrl: file.type && file.type.startsWith('image/')
            ? URL.createObjectURL(file) : null,
          serverFilename: result.path.split('/').pop(),
        };
        pendingAttachments.push(att);
        renderAttachmentPreview();
        updateSendButton();
      })
      .catch(function () {
        alert('Upload failed: ' + file.name);
      });
    };
    reader.readAsDataURL(file);
  }

  function renderAttachmentPreview() {
    if (pendingAttachments.length === 0) {
      $attachmentPreview.classList.add('hidden');
      $attachmentPreview.innerHTML = '';
      return;
    }

    $attachmentPreview.classList.remove('hidden');
    $attachmentPreview.innerHTML = pendingAttachments.map(function (att, idx) {
      if (att.previewUrl) {
        return (
          '<div class="attachment-chip" data-idx="' + idx + '">' +
            '<img class="attachment-thumb" src="' + escapeAttr(att.previewUrl) + '" alt="' + escapeAttr(att.filename) + '">' +
            '<span class="attachment-name">' + escapeHtml(att.filename) + '</span>' +
            '<button class="attachment-remove" data-idx="' + idx + '">&times;</button>' +
          '</div>'
        );
      }
      return (
        '<div class="attachment-chip" data-idx="' + idx + '">' +
          '<span class="attachment-icon">&#128196;</span>' +
          '<span class="attachment-name">' + escapeHtml(att.filename) + '</span>' +
          '<button class="attachment-remove" data-idx="' + idx + '">&times;</button>' +
        '</div>'
      );
    }).join('');

    // Attach remove handlers
    var removeButtons = $attachmentPreview.querySelectorAll('.attachment-remove');
    for (var i = 0; i < removeButtons.length; i++) {
      removeButtons[i].addEventListener('click', function (e) {
        e.stopPropagation();
        var idx = parseInt(e.currentTarget.getAttribute('data-idx'));
        removeAttachment(idx);
      });
    }
  }

  function removeAttachment(idx) {
    var att = pendingAttachments[idx];
    if (att && att.previewUrl) {
      URL.revokeObjectURL(att.previewUrl);
    }
    pendingAttachments.splice(idx, 1);
    renderAttachmentPreview();
    updateSendButton();
  }

  function clearAttachments() {
    pendingAttachments.forEach(function (att) {
      if (att.previewUrl) URL.revokeObjectURL(att.previewUrl);
    });
    pendingAttachments = [];
    renderAttachmentPreview();
  }

  // ---- Questions ----
  function renderQuestions(questions) {
    $questionList.innerHTML = questions.map(function (q, qi) {
      var inputType = q.multiSelect ? 'checkbox' : 'radio';
      var optionsHtml = (q.options || []).map(function (opt, oi) {
        var inputName = 'q' + qi;
        var inputId = 'q' + qi + '_o' + oi;
        return (
          '<label class="question-option" for="' + inputId + '">' +
            '<input type="' + inputType + '" name="' + inputName + '" id="' + inputId + '" value="' + escapeAttr(opt.label) + '">' +
            '<div class="option-content">' +
              '<span class="option-label">' + escapeHtml(opt.label) + '</span>' +
              (opt.description ? '<span class="option-desc">' + escapeHtml(opt.description) + '</span>' : '') +
            '</div>' +
          '</label>'
        );
      }).join('');
      // "Other" free-text option
      var otherId = 'q' + qi + '_other';
      optionsHtml += (
        '<label class="question-option" for="' + otherId + '">' +
          '<input type="' + inputType + '" name="q' + qi + '" id="' + otherId + '" value="__other__">' +
          '<div class="option-content">' +
            '<span class="option-label">Other</span>' +
            '<input type="text" class="other-text" id="' + otherId + '_text" placeholder="Type your answer..." disabled>' +
          '</div>' +
        '</label>'
      );
      return (
        '<div class="question-item" data-qi="' + qi + '" data-multi="' + (q.multiSelect ? '1' : '0') + '" data-question="' + escapeAttr(q.question) + '">' +
          (q.header ? '<div class="question-tag">' + escapeHtml(q.header) + '</div>' : '') +
          '<div class="question-text">' + escapeHtml(q.question) + '</div>' +
          '<div class="question-options">' + optionsHtml + '</div>' +
        '</div>'
      );
    }).join('');

    // Enable/disable "Other" text input based on selection
    var otherInputs = $questionList.querySelectorAll('input[value="__other__"]');
    for (var i = 0; i < otherInputs.length; i++) {
      (function (radio) {
        var textInput = document.getElementById(radio.id + '_text');
        // Listen to all radios in the same group
        var name = radio.name;
        var allInGroup = $questionList.querySelectorAll('input[name="' + name + '"]');
        for (var j = 0; j < allInGroup.length; j++) {
          allInGroup[j].addEventListener('change', function () {
            textInput.disabled = !radio.checked;
            if (radio.checked) textInput.focus();
          });
        }
      })(otherInputs[i]);
    }
  }

  function collectAnswers() {
    var answers = {};
    var items = $questionList.querySelectorAll('.question-item');
    for (var i = 0; i < items.length; i++) {
      var questionText = items[i].getAttribute('data-question') || items[i].getAttribute('data-qi');
      var isMulti = items[i].getAttribute('data-multi') === '1';
      var checked = items[i].querySelectorAll('input:checked');
      var values = [];
      for (var j = 0; j < checked.length; j++) {
        var val = checked[j].value;
        if (val === '__other__') {
          var textInput = document.getElementById(checked[j].id + '_text');
          val = textInput ? textInput.value.trim() : '';
        }
        if (val) values.push(val);
      }
      answers[questionText] = isMulti ? values.join(', ') : (values[0] || '');
    }
    return answers;
  }

  // ---- Plan Markdown ----
  function renderPlanMarkdown(str) {
    var escaped = escapeHtml(str);

    // Code blocks: ```lang\n...\n``` -> <pre><code>...</code></pre>
    escaped = escaped.replace(/```(\w*)\n([\s\S]*?)```/g, function (match, lang, code) {
      return '<pre class="plan-code-block"><code>' + code.replace(/\n$/, '') + '</code></pre>';
    });

    // Tables: detect lines with | separators
    escaped = escaped.replace(/((?:^|\n)\|.+\|(?:\n\|.+\|)+)/g, function (block) {
      var rows = block.trim().split('\n');
      var html = '<table class="plan-table">';
      var isHeader = true;
      for (var r = 0; r < rows.length; r++) {
        var row = rows[r].trim();
        if (!row.startsWith('|')) continue;
        // Skip separator row (|---|---|)
        if (/^\|[\s\-:|]+\|$/.test(row)) {
          isHeader = false;
          continue;
        }
        var cells = row.split('|').filter(function (c, i, arr) {
          return i > 0 && i < arr.length - 1;
        });
        var tag = isHeader ? 'th' : 'td';
        html += '<tr>' + cells.map(function (c) {
          return '<' + tag + '>' + c.trim() + '</' + tag + '>';
        }).join('') + '</tr>';
        if (isHeader && r === 0) isHeader = true; // keep header until separator
      }
      html += '</table>';
      return html;
    });

    // Headers: ## ... -> <h3>, ### ... -> <h4>, etc
    escaped = escaped.replace(/^#{4,}\s+(.+)$/gm, '<h5 class="plan-h">$1</h5>');
    escaped = escaped.replace(/^###\s+(.+)$/gm, '<h4 class="plan-h">$1</h4>');
    escaped = escaped.replace(/^##\s+(.+)$/gm, '<h3 class="plan-h">$1</h3>');
    escaped = escaped.replace(/^#\s+(.+)$/gm, '<h3 class="plan-h plan-h1">$1</h3>');

    // Bold: **...** -> <strong>
    escaped = escaped.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

    // Inline code: `...` -> <code>
    escaped = escaped.replace(/`([^`\n]+)`/g, '<code class="plan-inline-code">$1</code>');

    // Bullet lists: lines starting with - or *
    escaped = escaped.replace(/^[\-\*]\s+(.+)$/gm, '<div class="plan-bullet">$1</div>');

    // Numbered lists
    escaped = escaped.replace(/^(\d+)\.\s+(.+)$/gm, '<div class="plan-numbered"><span class="plan-num">$1.</span> $2</div>');

    return escaped;
  }

  // ---- Helpers ----
  /**
   * Escape for use in TEXT content.
   *
   * This serializes a text node, and the HTML fragment serialization
   * algorithm escapes only &, U+00A0, < and > in text. Quotes are NOT
   * escaped, because they are not special in text content. That makes
   * this unsafe for attribute values: use escapeAttr there.
   */
  // ---- Messages from other agents (docs/gateway.md, "Messages") ----
  //
  // An agent outside polpo (a PA on Telegram) sent a message to one of
  // your sessions. Its agent sees it only if you let it through here.

  var heldMessages = new Map();
  // Marker -> { from, for } of each block polpo delivered (relayedSenders).
  var deliveredFrames = new Map();
  var $messageSection = document.getElementById('message-section');
  var $messageList = document.getElementById('message-list');

  var messagesLoaded = false;

  function loadHeldMessages() {
    authFetch('/api/messages').then(function (r) { return r.json(); }).then(function (data) {
      messagesLoaded = true;
      heldMessages.clear();
      (data.messages || []).forEach(function (m) { heldMessages.set(m.messageId, m); });
      deliveredFrames.clear();
      (data.delivered || []).forEach(function (f) {
        deliveredFrames.set(f.marker, { from: f.from, for: f.for, endorsed: f.endorsed === true, decidedOn: f.decidedOn, decidedAt: f.decidedAt });
      });
      renderHeldMessages();
      if (activeInstanceId) renderDetail();
    }).catch(function () {});
  }

  function heldMessageHtml(m) {
    var inst = instances.get(m.instanceId);
    var session = inst ? (inst.title || inst.name || inst._firstPrompt || m.instanceId) : m.instanceId;
    var button = function (answer, label, cls) {
      return '<button class="btn ' + cls + '" data-message-id="' + escapeAttr(m.messageId) +
        '" data-answer="' + answer + '">' + label + '</button>';
    };
    return '<div class="campaign-card held-message" id="held-' + escapeAttr(m.messageId) + '"><div class="campaign-head"><strong>' + escapeHtml(m.from) + '</strong>' +
      (m.for ? '<span class="campaign-status">for ' + escapeHtml(m.for) + '</span>' : '') + '</div>' +
      '<div class="campaign-line">To <strong>' + escapeHtml(String(session).slice(0, 80)) + '</strong>, via gateway:' +
      escapeHtml(m.client) + '. The sender\'s name is a claim polpo has not verified.</div>' +
      '<div class="campaign-decision"><pre>' + escapeHtml(m.text) + '</pre><div class="campaign-actions">' +
      button('accept', 'Let it through', 'btn-approve') +
      button('endorse', 'Approve as my instruction', 'btn-endorse') +
      button('reject', 'Turn it down', 'btn-reject') +
      '</div>' +
      '<form class="endorse-form hidden" data-endorse-for="' + escapeAttr(m.messageId) + '">' +
      '<div class="campaign-line">The agent will act on the text above as if you had typed it. ' +
      'Anything in it about what you said elsewhere stays the sender\'s claim.</div>' +
      '<input class="endorse-code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" ' +
      'placeholder="Code from your authenticator app" aria-label="Authenticator code" required>' +
      '<div class="campaign-actions"><button type="submit" class="btn btn-endorse">Approve this text</button>' +
      '<button type="button" class="btn btn-reject" data-endorse-cancel="1">Cancel</button></div>' +
      '<div class="endorse-error hidden" role="alert"></div>' +
      '</form></div></div>';
  }

  function renderHeldMessages() {
    // A code being typed survives a re-render (another message arriving).
    var typing = null;
    var openForm = $messageList.querySelector('.endorse-form:not(.hidden)');
    if (openForm) typing = { id: openForm.getAttribute('data-endorse-for'), code: openForm.elements.code.value };
    if (!heldMessages.size) {
      $messageSection.classList.add('hidden');
      $messageList.innerHTML = '';
      return;
    }
    $messageSection.classList.remove('hidden');
    $messageList.innerHTML = Array.from(heldMessages.values()).map(heldMessageHtml).join('');
    if (typing && heldMessages.has(typing.id)) {
      var form = $messageList.querySelector('[data-endorse-for="' + typing.id + '"]');
      if (form) { form.classList.remove('hidden'); form.elements.code.value = typing.code; }
    }
    if (pendingOpenMessage) openHeldMessage(pendingOpenMessage);
  }

  function answerMessage(id, payload) {
    return authFetch('/api/messages/' + encodeURIComponent(id), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(function (r) {
      return r.json().then(function (data) {
        if (!r.ok) {
          var err = new Error(data.message || data.error || ('HTTP ' + r.status));
          err.code = data.error;
          throw err;
        }
        heldMessages.delete(id);
        renderHeldMessages();
      });
    });
  }

  $messageList.addEventListener('click', function (e) {
    var cancel = e.target.closest('[data-endorse-cancel]');
    if (cancel) {
      cancel.closest('.endorse-form').classList.add('hidden');
      return;
    }
    var el = e.target.closest('[data-message-id]');
    if (!el) return;
    var id = el.getAttribute('data-message-id');
    var answer = el.getAttribute('data-answer');
    if (answer === 'endorse') {
      // Your own instruction: confirmed with a code from your
      // authenticator app, bound to the exact text shown above.
      var form = $messageList.querySelector('[data-endorse-for="' + id + '"]');
      if (form) {
        form.classList.remove('hidden');
        form.elements.code.focus();
      }
      return;
    }
    answerMessage(id, { answer: answer }).catch(function (err) { alert('Message: ' + err.message); loadHeldMessages(); });
  });

  $messageList.addEventListener('submit', function (e) {
    var form = e.target.closest('.endorse-form');
    if (!form) return;
    e.preventDefault();
    var id = form.getAttribute('data-endorse-for');
    var m = heldMessages.get(id);
    var errorEl = form.querySelector('.endorse-error');
    if (!m) return;
    var code = String(form.elements.code.value || '').trim();
    answerMessage(id, { answer: 'endorse', code: code, textSha256: m.textSha256 }).catch(function (err) {
      errorEl.textContent = err.message;
      errorEl.classList.remove('hidden');
      form.elements.code.value = '';
      // The text changed or the message is gone: show what is there now.
      if (err.code === 'text_changed' || err.code === 'message_not_held' || err.code === 'message_not_found') loadHeldMessages();
    });
  });

  // A notification about a message opens it here ('#message=<id>').
  var pendingOpenMessage = null;

  function openHeldMessage(id) {
    if (!/^msg_[0-9a-f]{16}$/.test(id)) return;
    var card = document.getElementById('held-' + id);
    if (!card) {
      // Not loaded yet: opened once the list arrives.
      pendingOpenMessage = heldMessages.size || !messagesLoaded ? id : null;
      return;
    }
    pendingOpenMessage = null;
    if (!isDesktop() && activeInstanceId) closeDetail();
    card.scrollIntoView({ block: 'center' });
    card.classList.add('held-message-focus');
    setTimeout(function () { card.classList.remove('held-message-focus'); }, 2500);
  }

  function openFromLocation(url) {
    var hash = String(url || '').split('#')[1] || '';
    var m = /^message=(msg_[0-9a-f]{16})$/.exec(hash);
    if (m) openHeldMessage(m[1]);
  }

  if (navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('message', function (e) {
      if (e.data && e.data.type === 'polpo:open') openFromLocation(e.data.url);
    });
  }
  window.addEventListener('hashchange', function () { openFromLocation(location.href); });
  openFromLocation(location.href);

  // ---- Campaigns (docs/campaigns.md) ----
  //
  // A campaign holds one session and waits on your decisions: approving
  // its campaign file, approvals its agent asks for. The same decisions
  // reach the gateway; the first answer anywhere closes them.

  var campaigns = new Map();
  var $campaignSection = document.getElementById('campaign-section');
  var $campaignList = document.getElementById('campaign-list');
  var $campaignBanner = document.getElementById('campaign-banner');
  var CAMPAIGN_STATUS_LABELS = {
    awaiting_definition: 'waiting for approval',
    active: 'active',
    paused: 'paused',
    paused_desk: 'handed back',
    stopped: 'stopped',
    completed: 'completed',
  };

  var CAMPAIGN_DECISION_TITLES = {
    definition: 'Approve the campaign file',
    verdict: 'Milestone verdict',
    budget: 'Budget reached',
  };

  /** A campaign that has ended: stopped, or every milestone accepted. */
  function campaignEnded(c) {
    return c.status === 'stopped' || c.status === 'completed';
  }

  function loadCampaigns() {
    authFetch('/api/campaigns').then(function (r) { return r.json(); }).then(function (data) {
      campaigns.clear();
      (data.campaigns || []).forEach(function (c) { campaigns.set(c.campaignId, c); });
      renderCampaigns();
      if (activeInstanceId) renderCampaignBanner(instances.get(activeInstanceId));
    }).catch(function () {});
  }

  /** The running campaign bound to a session card, or null. */
  function campaignForInstance(inst) {
    if (!inst) return null;
    var found = null;
    campaigns.forEach(function (c) {
      if (found || campaignEnded(c)) return;
      if (c.instanceId === inst.id || (c.sessionId && c.sessionId === inst.sessionId)) found = c;
    });
    return found;
  }

  function campaignGateLine(c) {
    if (c.gateRunning) return 'Gate of ' + escapeHtml(c.gateRunning.milestone) + ' running...';
    var active = (c.milestones || []).filter(function (m) { return m.active; })[0];
    if (!active) return '';
    var line = 'Milestone <strong>' + escapeHtml(active.id) + '</strong>: ' + escapeHtml(active.goal);
    if (active.lastRun) {
      line += '<br>Last gate: <span class="' + (active.lastRun.passed ? 'campaign-gate-pass">passed' : 'campaign-gate-fail">failed (exit ' + escapeHtml(String(active.lastRun.exit)) + ')') + '</span>';
    } else {
      line += '<br>Gate not run yet: <code>' + escapeHtml(active.gate) + '</code>';
    }
    return line;
  }

  function campaignDecisionHtml(c, d) {
    var buttons = d.options.map(function (opt) {
      var cls = (opt === 'approve' || opt === 'allow' || opt === 'answer' || opt === 'accept' || opt === 'continue')
        ? 'btn-approve' : 'btn-reject';
      return '<button class="btn ' + cls + '" data-campaign-id="' + escapeAttr(c.campaignId) +
        '" data-decision-id="' + escapeAttr(d.decisionId) + '" data-answer="' + escapeAttr(opt) + '">' +
        escapeHtml(opt.charAt(0).toUpperCase() + opt.slice(1)) + '</button>';
    }).join('');
    return '<div class="campaign-decision"><strong>' + escapeHtml(CAMPAIGN_DECISION_TITLES[d.kind] || 'Approval') +
      '</strong><pre>' + escapeHtml(d.text) + '</pre><div class="campaign-actions">' + buttons + '</div></div>';
  }

  function campaignControlsHtml(c) {
    var b = function (action, label, cls) {
      return '<button class="btn btn-small ' + (cls || '') + '" data-campaign-id="' + escapeAttr(c.campaignId) +
        '" data-campaign-action="' + action + '">' + label + '</button>';
    };
    var out = [];
    if (c.definitionHash && c.status !== 'awaiting_definition') out.push(b('gate', 'Run gate'));
    if (c.status === 'active') out.push(b('pause', 'Pause'));
    if (c.status === 'paused' || c.status === 'paused_desk') out.push(b('resume', 'Resume'));
    out.push(b('stop', 'Stop', 'btn-danger'));
    return '<div class="campaign-actions">' + out.join('') + '</div>';
  }

  function campaignCardHtml(c, withDecisions) {
    var html = '<div class="campaign-head"><strong>' + escapeHtml(c.campaignId) + '</strong>' +
      '<span class="campaign-status campaign-' + escapeAttr(c.status) + '">' + escapeHtml(CAMPAIGN_STATUS_LABELS[c.status] || c.status) + '</span></div>';
    if (c.statusReason) html += '<div class="campaign-line">' + escapeHtml(c.statusReason) + '</div>';
    var gate = campaignGateLine(c);
    if (gate) html += '<div class="campaign-line">' + gate + '</div>';
    if (withDecisions) {
      (c.pendingDecisions || []).forEach(function (d) { html += campaignDecisionHtml(c, d); });
    }
    if (!campaignEnded(c)) html += campaignControlsHtml(c);
    return html;
  }

  function renderCampaigns() {
    var live = Array.from(campaigns.values()).filter(function (c) { return !campaignEnded(c); });
    if (!live.length) {
      $campaignSection.classList.add('hidden');
      $campaignList.innerHTML = '';
      return;
    }
    $campaignSection.classList.remove('hidden');
    $campaignList.innerHTML = live.map(function (c) {
      return '<div class="campaign-card">' + campaignCardHtml(c, true) + '</div>';
    }).join('');
  }

  function renderCampaignBanner(inst) {
    var c = campaignForInstance(inst);
    if (!c) {
      $campaignBanner.classList.add('hidden');
      $campaignBanner.innerHTML = '';
      return;
    }
    $campaignBanner.classList.remove('hidden');
    // Approvals already have their banner below; show the others here.
    var html = campaignCardHtml(c, false);
    (c.pendingDecisions || []).forEach(function (d) {
      if (d.kind !== 'approval') html += campaignDecisionHtml(c, d);
    });
    $campaignBanner.innerHTML = html;
  }

  function campaignNotice(text) {
    var inst = instances.get(activeInstanceId);
    var msg = { role: 'system', content: text, source: 'polpo', timestamp: Date.now() };
    if (inst) {
      if (!inst.conversation) inst.conversation = [];
      inst.conversation.push(msg);
    }
    appendMessage(msg);
  }

  function campaignRequest(url, body) {
    return authFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(function (r) {
      return r.json().then(function (data) {
        if (!r.ok) throw new Error(data.message || data.error || ('HTTP ' + r.status));
        if (data.campaign && data.campaign.campaignId) campaigns.set(data.campaign.campaignId, data.campaign);
        renderCampaigns();
        if (activeInstanceId) renderCampaignBanner(instances.get(activeInstanceId));
        return data;
      });
    });
  }

  function answerCampaignDecision(campaignId, decisionId, answer) {
    var c = campaigns.get(campaignId);
    var d = c && (c.pendingDecisions || []).filter(function (x) { return x.decisionId === decisionId; })[0];
    if (!d) return;
    var body = { answer: answer };
    if (d.needsText && d.needsText[answer]) {
      var text = window.prompt(d.needsText[answer].charAt(0).toUpperCase() + d.needsText[answer].slice(1) + ':');
      if (!text || !text.trim()) return;
      body.text = text.trim();
    }
    if (d.kind === 'definition' && answer === 'approve') body.hash = d.details && d.details.hash;
    campaignRequest('/api/campaigns/' + encodeURIComponent(campaignId) + '/decisions/' + encodeURIComponent(decisionId), body)
      .catch(function (err) { alert('Campaign ' + campaignId + ': ' + err.message); loadCampaigns(); });
  }

  function runCampaignAction(campaignId, action) {
    if (action === 'stop' && !window.confirm('Stop campaign ' + campaignId + '? This ends it; the session stays open.')) return;
    return campaignRequest('/api/campaigns/' + encodeURIComponent(campaignId) + '/' + action, {})
      .then(function () {
        if (action === 'gate') campaignNotice('Campaign ' + campaignId + ': gate started. The result appears on the campaign banner.');
      })
      .catch(function (err) { alert('Campaign ' + campaignId + ': ' + err.message); });
  }

  function onCampaignClick(e) {
    var el = e.target.closest('[data-campaign-id]');
    if (!el) return;
    if (el.getAttribute('data-decision-id')) {
      answerCampaignDecision(el.getAttribute('data-campaign-id'), el.getAttribute('data-decision-id'), el.getAttribute('data-answer'));
    } else if (el.getAttribute('data-campaign-action')) {
      runCampaignAction(el.getAttribute('data-campaign-id'), el.getAttribute('data-campaign-action'));
    }
  }
  $campaignList.addEventListener('click', onCampaignClick);
  $campaignBanner.addEventListener('click', onCampaignClick);

  /**
   * Campaign commands typed in a session's chat. `/campaign start [file]`
   * proposes a campaign for this session; on a session a campaign holds,
   * /gate /pause /resume /stop /status act on it. Anything else is an
   * ordinary prompt.
   * @returns {boolean} true when the text was a campaign command
   */
  function handleCampaignCommand(text) {
    var inst = instances.get(activeInstanceId);
    var start = /^\/campaign\s+start(?:\s+(\S+))?\s*$/.exec(text);
    if (start) {
      var body = { instanceId: activeInstanceId };
      if (start[1]) body.file = start[1];
      campaignRequest('/api/campaigns', body).then(function (data) {
        campaignNotice('Campaign ' + data.campaign.campaignId + ' proposed. Approve its campaign file on the banner above to start it.');
      }).catch(function (err) { campaignNotice('Campaign not started: ' + err.message); });
      return true;
    }
    var c = campaignForInstance(inst);
    var m = /^\/(gate|pause|resume|stop|status)(?:\s+(\S+))?\s*$/.exec(text);
    if (!c || !m) return false;
    if (m[1] === 'status') {
      var lines = ['Campaign ' + c.campaignId + ': ' + (CAMPAIGN_STATUS_LABELS[c.status] || c.status) + (c.statusReason ? ' (' + c.statusReason + ')' : '')];
      (c.milestones || []).forEach(function (ms) {
        lines.push((ms.active ? '> ' : '  ') + ms.id + ': ' + (ms.lastRun ? (ms.lastRun.passed ? 'gate passed' : 'gate failed') : 'gate not run'));
      });
      if ((c.pendingDecisions || []).length) lines.push(c.pendingDecisions.length + ' decision(s) waiting for you.');
      campaignNotice(lines.join('\n'));
      return true;
    }
    if (m[1] === 'gate' && m[2]) {
      campaignRequest('/api/campaigns/' + encodeURIComponent(c.campaignId) + '/gate', { milestone: m[2] })
        .then(function () { campaignNotice('Campaign ' + c.campaignId + ': gate of ' + m[2] + ' started.'); })
        .catch(function (err) { campaignNotice('Gate not started: ' + err.message); });
      return true;
    }
    runCampaignAction(c.campaignId, m[1]);
    return true;
  }

  function escapeHtml(str) {
    var div = document.createElement('div');
    div.appendChild(document.createTextNode(str));
    return div.innerHTML;
  }

  /**
   * Escape for use inside a quoted HTML ATTRIBUTE value.
   *
   * escapeHtml alone leaves quotes intact, so a value containing one
   * terminates the attribute early and the rest of it is reparsed as
   * markup. That silently broke the mind's inline action buttons (the
   * actions JSON lives in a data-* attribute, and its very first quote
   * ended the attribute, so JSON.parse got "{" and the click handler
   * bailed out), and it is an injection vector anywhere the value is
   * not authored by the user: file paths from git, uploaded filenames,
   * package names from a remote skill search.
   */
  function escapeAttr(str) {
    return escapeHtml(str == null ? '' : String(str))
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function renderMarkdown(str) {
    var escaped = escapeHtml(str);

    // 1. Extract code blocks to protect their contents
    var codeBlocks = [];
    escaped = escaped.replace(/```(\w*)\n([\s\S]*?)```/g, function (match, lang, code) {
      var idx = codeBlocks.length;
      codeBlocks.push(
        '<pre class="code-block"' + (lang ? ' data-lang="' + lang + '"' : '') + '>' +
        (lang ? '<div class="code-lang">' + lang + '</div>' : '') +
        '<code>' + code.replace(/\n$/, '') + '</code></pre>'
      );
      return '\x00CB' + idx + '\x00';
    });

    // 2. Extract inline code
    var inlineCodes = [];
    escaped = escaped.replace(/`([^`\n]+)`/g, function (match, code) {
      var idx = inlineCodes.length;
      inlineCodes.push('<code class="code-inline">' + code + '</code>');
      return '\x00IC' + idx + '\x00';
    });

    // 3. Tables
    escaped = escaped.replace(/((?:^|\n)\|.+\|(?:\n\|.+\|)+)/g, function (block) {
      var rows = block.trim().split('\n');
      var html = '<table class="md-table">';
      var isHeader = true;
      for (var r = 0; r < rows.length; r++) {
        var row = rows[r].trim();
        if (!row.startsWith('|')) continue;
        if (/^\|[\s\-:|]+\|$/.test(row)) { isHeader = false; continue; }
        var cells = row.split('|').filter(function (c, i, arr) { return i > 0 && i < arr.length - 1; });
        var tag = isHeader ? 'th' : 'td';
        html += '<tr>' + cells.map(function (c) { return '<' + tag + '>' + c.trim() + '</' + tag + '>'; }).join('') + '</tr>';
        if (isHeader && r === 0) isHeader = true;
      }
      html += '</table>';
      return html;
    });

    // 4. Headers
    escaped = escaped.replace(/^####\s+(.+)$/gm, '<div class="md-h md-h4">$1</div>');
    escaped = escaped.replace(/^###\s+(.+)$/gm, '<div class="md-h md-h3">$1</div>');
    escaped = escaped.replace(/^##\s+(.+)$/gm, '<div class="md-h md-h2">$1</div>');
    escaped = escaped.replace(/^#\s+(.+)$/gm, '<div class="md-h md-h1">$1</div>');

    // 5. Horizontal rules
    escaped = escaped.replace(/^[-*_]{3,}$/gm, '<hr class="md-hr">');

    // 6. Blockquotes (> is escaped to &gt;)
    escaped = escaped.replace(/^&gt;\s+(.+)$/gm, '<div class="md-blockquote">$1</div>');

    // 7. Bold + italic
    escaped = escaped.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');

    // 8. Bold
    escaped = escaped.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

    // 9. Italic
    escaped = escaped.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');

    // 10. Strikethrough
    escaped = escaped.replace(/~~([^~]+)~~/g, '<del>$1</del>');

    // 11. Links [text](url) — unescape &amp; back to & in href; block unsafe protocols
    escaped = escaped.replace(/\[([^\]]+)\]\(([^)]+)\)/g, function (match, text, url) {
      var href = url.replace(/&amp;/g, '&');
      if (!/^https?:\/\/|^mailto:/i.test(href)) return text;
      return '<a href="' + href + '" target="_blank" rel="noopener" class="md-link">' + text + '</a>';
    });

    // 12. Bullet lists
    escaped = escaped.replace(/^[\-\*]\s+(.+)$/gm, '<div class="md-bullet"><span class="md-bullet-dot"></span>$1</div>');

    // 13. Numbered lists
    escaped = escaped.replace(/^(\d+)\.\s+(.+)$/gm, '<div class="md-numbered"><span class="md-num">$1.</span> $2</div>');

    // 14. Arrow
    escaped = escaped.replace(/→/g, '<span class="arrow">→</span>');

    // 15. Restore inline code
    escaped = escaped.replace(/\x00IC(\d+)\x00/g, function (match, idx) {
      return inlineCodes[parseInt(idx)];
    });

    // 16. Restore code blocks
    escaped = escaped.replace(/\x00CB(\d+)\x00/g, function (match, idx) {
      return codeBlocks[parseInt(idx)];
    });

    return escaped;
  }

  /**
   * A message's time: the time alone for today, with the day for any
   * other date, so a session read days later still says when it was.
   * `now` is for tests.
   */
  function formatTime(ts, now) {
    var d = new Date(ts);
    if (isNaN(d.getTime())) return '';
    var h = d.getHours().toString().padStart(2, '0');
    var m = d.getMinutes().toString().padStart(2, '0');
    var today = now ? new Date(now) : new Date();
    if (d.toDateString() === today.toDateString()) return h + ':' + m;
    var opts = { day: 'numeric', month: 'short' };
    if (d.getFullYear() !== today.getFullYear()) opts.year = 'numeric';
    return d.toLocaleDateString(undefined, opts) + ' ' + h + ':' + m;
  }

  // ---- Past Sessions ----
  // -------- Recent-sessions: bounded sidebar + "View all" modal --------
  //
  // Sidebar shows up to SESSIONS_SIDEBAR_LIMIT cards. Anything beyond
  // that is hidden behind a "View all (N)" link that opens a dedicated
  // modal with its own search, filter, and internal infinite scroll.
  //
  // Why this and not page-level infinite scroll: the sidebar has
  // other stacked sections below the sessions list (Mobile setup,
  // Builder Profile, Costs). Letting the sessions list grow without
  // bound pushes those out of reach. The modal pattern keeps the
  // sidebar a compact recency dashboard while giving the user a
  // proper "browse all my work" view when they need it.
  //
  // The server-side cache + pagination on /api/sessions still apply;
  // the modal consumes them.
  var SESSIONS_SIDEBAR_LIMIT = 12;
  var SESSIONS_PAGE_SIZE = 30;
  var pastSessionsTotal = 0;        // total catalogue size (from X-Total-Count)
  var pastSessionsFirstPageHasMore = false;

  // -------- All-sessions modal (full browse view) --------
  //
  // Lazily-loaded paginated list of every session on the host. Owns
  // its own state independent of the sidebar's first-page snapshot.
  // Internal infinite scroll: IntersectionObserver root is the modal's
  // list container so we don't push the page around.
  var $allSessionsModal = document.getElementById('all-sessions-modal');
  var $allSessionsList = document.getElementById('all-sessions-list');
  var $allSessionsSearch = document.getElementById('all-sessions-search');
  var $allSessionsFilters = document.getElementById('all-sessions-filters');
  var $allSessionsTitle = document.getElementById('all-sessions-title');
  var $btnCloseAllSessions = document.getElementById('btn-close-all-sessions');
  var allSessionsAll = [];          // accumulated catalogue (all pages loaded so far)
  var allSessionsHasMore = false;
  var allSessionsLoading = false;
  var allSessionsTotal = 0;
  var allSessionsAgentFilter = 'all';
  var allSessionsSearchTerm = '';
  var _allSessionsObserver = null;
  var _allSessionsSentinel = null;

  function openAllSessionsModal() {
    if (!$allSessionsModal) return;
    // Fresh state each open: most users land here looking for
    // something specific, not picking up from a prior browse.
    allSessionsAll = [];
    allSessionsHasMore = true;
    allSessionsTotal = 0;
    allSessionsAgentFilter = 'all';
    allSessionsSearchTerm = '';
    if ($allSessionsSearch) $allSessionsSearch.value = '';
    if ($allSessionsFilters) {
      var chips = $allSessionsFilters.querySelectorAll('.all-sessions-filter-chip');
      for (var i = 0; i < chips.length; i++) {
        chips[i].classList.toggle('is-active', chips[i].getAttribute('data-agent') === 'all');
      }
    }
    $allSessionsList.replaceChildren();
    $allSessionsModal.classList.remove('hidden');
    requestAnimationFrame(function () { $allSessionsModal.classList.add('visible'); });
    fetchAllSessionsPage(0).then(function () {
      if ($allSessionsSearch) $allSessionsSearch.focus();
    });
  }

  function closeAllSessionsModal() {
    if (!$allSessionsModal) return;
    $allSessionsModal.classList.remove('visible');
    setTimeout(function () { $allSessionsModal.classList.add('hidden'); }, 300);
    if (_allSessionsObserver) _allSessionsObserver.disconnect();
  }

  function fetchAllSessionsPage(offset) {
    if (allSessionsLoading) return Promise.resolve();
    if (offset > 0 && !allSessionsHasMore) return Promise.resolve();
    allSessionsLoading = true;
    var url = '/api/sessions?days=30&offset=' + offset + '&limit=' + SESSIONS_PAGE_SIZE;
    if (allSessionsAgentFilter !== 'all') url += '&source=' + encodeURIComponent(allSessionsAgentFilter);
    return authFetch(url)
      .then(function (r) {
        allSessionsTotal = parseInt(r.headers.get('X-Total-Count'), 10) || 0;
        allSessionsHasMore = r.headers.get('X-Has-More') === '1';
        return r.json();
      })
      .then(function (page) {
        if (offset === 0) allSessionsAll = [];
        if (Array.isArray(page) && page.length > 0) allSessionsAll = allSessionsAll.concat(page);
        renderAllSessionsModal();
      })
      .catch(function () {})
      .finally(function () {
        allSessionsLoading = false;
      });
  }

  function renderAllSessionsModal() {
    if (!$allSessionsList) return;
    var term = (allSessionsSearchTerm || '').trim().toLowerCase();
    var filtered = allSessionsAll.filter(function (s) {
      if (!term) return true;
      var hay = (
        (s.firstPrompt || '') + ' ' +
        (s.project || '') + ' ' +
        (s.cwd || '') + ' ' +
        (s.sessionId || '')
      ).toLowerCase();
      return hay.indexOf(term) !== -1;
    });

    if ($allSessionsTitle) {
      var totalLabel = allSessionsTotal > 0 ? ' (' + allSessionsTotal + ')' : '';
      var filterLabel = term ? ' — ' + filtered.length + ' match' + (filtered.length !== 1 ? 'es' : '') : '';
      $allSessionsTitle.textContent = 'All sessions' + totalLabel + filterLabel;
    }

    $allSessionsList.replaceChildren();

    if (filtered.length === 0 && !allSessionsLoading) {
      var empty = document.createElement('div');
      empty.className = 'all-sessions-empty';
      empty.textContent = term
        ? 'No sessions match "' + term + '". Try a different term or clear the filter.'
        : 'No sessions found.';
      $allSessionsList.appendChild(empty);
      return;
    }

    var frag = document.createDocumentFragment();
    filtered.forEach(function (s) {
      var ago = timeAgo(s.lastActivity);
      var title = s.firstPrompt
        ? (s.firstPrompt.length > 100 ? s.firstPrompt.slice(0, 100) + '…' : s.firstPrompt)
        : s.slug || s.project || s.sessionId;
      var sessionAgentType = VALID_AGENT_TYPES.indexOf(s.agentType) !== -1 ? s.agentType : 'claude';

      var card = document.createElement('div');
      card.className = 'instance-card session-card all-sessions-card';
      card.setAttribute('data-session-id', s.sessionId);
      card.setAttribute('data-cwd', s.cwd || '');
      card.setAttribute('data-project', s.project || '');
      card.setAttribute('data-agent-type', sessionAgentType);
      card.innerHTML =
        '<div class="card-top">' +
          '<span class="card-name">' + escapeHtml(title) + '</span>' +
          '<span class="badge badge-session">' + escapeHtml(ago) + '</span>' +
        '</div>' +
        '<div class="card-meta">' +
          '<span>' + escapeHtml(s.project || '') + '</span>' +
          '<span class="agent-badge agent-' + sessionAgentType + '">' + escapeHtml(agentLabel(sessionAgentType)) + '</span>' +
        '</div>' +
        (s.cwd ? '<div class="all-sessions-cwd">' + escapeHtml(s.cwd) + '</div>' : '');
      card.addEventListener('click', function () {
        closeAllSessionsModal();
        resumeSession(s.sessionId, s.cwd, s.project, sessionAgentType);
      });
      frag.appendChild(card);
    });
    $allSessionsList.appendChild(frag);

    // Sentinel for internal infinite scroll. Re-create on every render
    // because the DOM was replaced.
    if (allSessionsHasMore) {
      _allSessionsSentinel = document.createElement('div');
      _allSessionsSentinel.className = 'sessions-load-more-sentinel';
      _allSessionsSentinel.innerHTML =
        '<div class="sessions-load-more-spinner"></div>' +
        '<span class="sessions-load-more-label">Loading more…</span>';
      $allSessionsList.appendChild(_allSessionsSentinel);
      if (!_allSessionsObserver) {
        _allSessionsObserver = new IntersectionObserver(function (entries) {
          for (var k = 0; k < entries.length; k++) {
            if (entries[k].isIntersecting && allSessionsHasMore && !allSessionsLoading) {
              fetchAllSessionsPage(allSessionsAll.length);
            }
          }
        }, {
          root: $allSessionsList,   // scroll container is the modal list itself
          rootMargin: '120px',
          threshold: 0.01,
        });
      }
      _allSessionsObserver.disconnect();
      _allSessionsObserver.observe(_allSessionsSentinel);
    }
  }

  if ($btnCloseAllSessions) {
    $btnCloseAllSessions.addEventListener('click', closeAllSessionsModal);
  }
  if ($allSessionsModal) {
    $allSessionsModal.addEventListener('click', function (e) {
      if (e.target === $allSessionsModal) closeAllSessionsModal();
    });
  }
  if ($allSessionsSearch) {
    // Debounce so each keystroke doesn't re-render the world.
    var _allSessionsSearchTimer = null;
    $allSessionsSearch.addEventListener('input', function (e) {
      if (_allSessionsSearchTimer) clearTimeout(_allSessionsSearchTimer);
      _allSessionsSearchTimer = setTimeout(function () {
        allSessionsSearchTerm = e.target.value || '';
        renderAllSessionsModal();
      }, 120);
    });
  }
  if ($allSessionsFilters) {
    $allSessionsFilters.addEventListener('click', function (e) {
      var chip = e.target && e.target.closest && e.target.closest('.all-sessions-filter-chip');
      if (!chip) return;
      var agent = chip.getAttribute('data-agent') || 'all';
      if (agent === allSessionsAgentFilter) return;
      allSessionsAgentFilter = agent;
      var chips = $allSessionsFilters.querySelectorAll('.all-sessions-filter-chip');
      for (var i = 0; i < chips.length; i++) {
        chips[i].classList.toggle('is-active', chips[i] === chip);
      }
      // Filter is a server-side fetch param (agent-type filter), so
      // reset the accumulated catalogue and start over.
      allSessionsAll = [];
      allSessionsHasMore = true;
      fetchAllSessionsPage(0);
    });
  }

  function loadSessions() {
    showLoading($sessionsList, 'Loading sessions...');
    // Fetch only the first page for the sidebar. The modal does its
    // own paginated fetch when opened.
    authFetch('/api/sessions?days=7&offset=0&limit=' + SESSIONS_PAGE_SIZE)
      .then(function (r) {
        pastSessionsTotal = parseInt(r.headers.get('X-Total-Count'), 10) || 0;
        pastSessionsFirstPageHasMore = r.headers.get('X-Has-More') === '1';
        return r.json();
      })
      .then(function (page) {
        pastSessions = Array.isArray(page) ? page : [];
        renderSessions();
        if (pastSessions.length > 0 && instances.size === 0) {
          $emptyState.classList.add('hidden');
        }
      })
      .catch(function (err) {
        // Don't leave the sidebar silently empty on failure. A swallowed
        // error here reads identically to "you have no recent sessions",
        // which is exactly the ambiguity that makes a mobile "sessions
        // disappeared" report impossible to diagnose. Log a breadcrumb so
        // the device console shows whether /api/sessions 401'd, network
        // failed, or returned something unexpected. (Same rationale as the
        // /health breadcrumb added in v1.2.3.)
        console.warn('[polpo] /api/sessions failed:', err && err.message);
      });
  }

  function renderSessions() {
    // Filter out sessions that are already active as instances
    var activeSessionIds = new Set();
    var activeCwdPrompts = new Set();
    instances.forEach(function (inst) {
      if (inst.sessionId) activeSessionIds.add(inst.sessionId);
      // Secondary dedup: match by cwd + firstPrompt (catches pre-sessionId window)
      if (inst.cwd && inst._firstPrompt) {
        activeCwdPrompts.add(inst.cwd + '\0' + inst._firstPrompt);
      }
    });

    var filtered = pastSessions.filter(function (s) {
      if (activeSessionIds.has(s.sessionId)) return false;
      if (s.cwd && s.firstPrompt && activeCwdPrompts.has(s.cwd + '\0' + s.firstPrompt)) return false;
      return true;
    });

    if (filtered.length === 0) {
      $sessionsSection.classList.add('hidden');
      return;
    }

    $sessionsSection.classList.remove('hidden');

    // Bound the sidebar to the most-recent SESSIONS_SIDEBAR_LIMIT
    // cards. Everything beyond that lives in the "All sessions"
    // modal so the sections below (Profile, costs, etc.) stay
    // reachable without scrolling through hundreds of cards.
    var visible = filtered.slice(0, SESSIONS_SIDEBAR_LIMIT);
    // Remaining count = total catalogue minus the slice currently
    // shown (NOT filtered.length-visible.length, because filtered is
    // only the first page minus dedup against live instances).
    var remaining = Math.max(0, pastSessionsTotal - visible.length);

    var listHtml = visible.map(function (s) {
      var ago = timeAgo(s.lastActivity);
      var title = s.firstPrompt
        ? (s.firstPrompt.length > 60 ? s.firstPrompt.slice(0, 60) + '...' : s.firstPrompt)
        : s.slug || s.project;
      var sessionAgentType = VALID_AGENT_TYPES.indexOf(s.agentType) !== -1 ? s.agentType : 'claude';
      return (
        '<div class="instance-card session-card" data-session-id="' + escapeAttr(s.sessionId) + '" data-cwd="' + escapeAttr(s.cwd || '') + '" data-project="' + escapeAttr(s.project) + '" data-agent-type="' + sessionAgentType + '">' +
          '<div class="card-top">' +
            '<span class="card-name">' + escapeHtml(title) + '</span>' +
            '<span class="badge badge-session">' + ago + '</span>' +
          '</div>' +
          '<div class="card-meta">' +
            '<span>' + escapeHtml(s.project) + '</span>' +
            '<span class="agent-badge agent-' + sessionAgentType + '">' + agentLabel(sessionAgentType) + '</span>' +
          '</div>' +
        '</div>'
      );
    }).join('');

    // "View all (N)" link if there's more than the bounded slice
    var viewAllHtml = '';
    if (remaining > 0 || pastSessionsFirstPageHasMore || filtered.length > visible.length) {
      var totalLabel = pastSessionsTotal > 0
        ? ' (' + pastSessionsTotal + ')'
        : '';
      viewAllHtml = '<button type="button" class="sessions-view-all-btn">' +
        'View all sessions' + escapeHtml(totalLabel) + ' &rarr;</button>';
    }

    $sessionsList.innerHTML = listHtml + viewAllHtml;

    var cards = $sessionsList.querySelectorAll('.session-card');
    for (var i = 0; i < cards.length; i++) {
      cards[i].addEventListener('click', onSessionCardClick);
    }
    var viewAllBtn = $sessionsList.querySelector('.sessions-view-all-btn');
    if (viewAllBtn) viewAllBtn.addEventListener('click', openAllSessionsModal);
  }

  function onSessionCardClick(e) {
    var card = e.currentTarget;
    var sessionId = card.getAttribute('data-session-id');
    var cwd = card.getAttribute('data-cwd');
    var project = card.getAttribute('data-project');
    var agentType = card.getAttribute('data-agent-type') || 'claude';
    resumeSession(sessionId, cwd, project, agentType);
  }

  // The past session being opened, so a slow resume that finishes after
  // you moved on does not pull you back to it.
  var pendingResume = 0;

  function resumeSession(sessionId, cwd, project, agentType) {
    var token = ++pendingResume;
    // Show loading state on the card
    var card = $sessionsList.querySelector('[data-session-id="' + sessionId + '"]');
    if (card) {
      card.classList.add('resuming');
      card.innerHTML = '<div class="card-top"><span class="card-name">' + escapeHtml(project) + '</span>' +
        '<span class="badge badge-busy"><span class="inline-spinner"></span> loading</span></div>';
    }
    // Switch to it at once: resuming starts an agent and reads the
    // transcript, which takes a few seconds on a long session.
    showResumeLoading(project);

    // Only the last page: older messages load as you scroll up, as for
    // any other session. The whole history of a long session is slow to
    // fetch and slower to render.
    var historyPromise = authFetch('/api/sessions/' + sessionId + '/history?tail=' + HISTORY_PAGE_SIZE)
      .then(function (r) { return r.json(); })
      .catch(function () { return null; });

    var resumePromise = authFetch('/api/sessions/' + sessionId + '/resume', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: project, cwd: cwd, agentType: agentType || 'claude' }),
    })
    .then(function (r) { return r.json(); })
    .catch(function () { return {}; });

    Promise.all([historyPromise, resumePromise])
    .then(function (results) {
      var page = results[0];
      var resumeResult = results[1];
      var stillWanted = function () { return token === pendingResume && activeInstanceId === null; };

      if (resumeResult.instanceId) {
        // Wait for the instance to appear, then inject history and open
        var tryOpen = function (attempts) {
          if (instances.has(resumeResult.instanceId)) {
            var inst = instances.get(resumeResult.instanceId);
            var messages = page && Array.isArray(page.messages) ? page.messages : [];
            if (messages.length > 0) {
              var total = page.total || messages.length;
              // Prepend history before any new messages
              inst.conversation = messages.concat(inst.conversation || []);
              inst._historyLen = total;
              inst._totalMessages = total;
              inst._loadedFrom = total - messages.length;
              inst._historyLoaded = true;
            }
            if (stillWanted()) openDetail(resumeResult.instanceId);
          } else if (attempts > 0) {
            setTimeout(function () { tryOpen(attempts - 1); }, 500);
          } else if (stillWanted()) {
            showResumeFailed('The session did not start in time. Try again from the list.');
          }
        };
        tryOpen(6);
      } else if (resumeResult.error) {
        if (card) {
          card.classList.remove('resuming');
          card.innerHTML = '<div class="card-top"><span class="card-name">' + escapeHtml(project) + '</span><span class="badge badge-disconnected">error</span></div>';
        }
        if (stillWanted()) showResumeFailed('Could not open this session: ' + resumeResult.error);
      }
    });
  }

  /** The detail panel while a past session opens: its name and a spinner. */
  function showResumeLoading(project) {
    if (typeof closeConvSearch === 'function') closeConvSearch();
    activeInstanceId = null;
    if (isDesktop()) {
      highlightSelectedCard(null);
    } else {
      $viewList.classList.add('hidden');
      $viewDetail.classList.remove('hidden');
    }
    $detailName.textContent = truncate(project || 'Session', 80);
    $detailName.classList.remove('detail-name-loading');
    showLoading($conversation, 'Loading session...');
  }

  function showResumeFailed(text) {
    $conversation.innerHTML = '<div class="loading-message loading-failed">' + escapeHtml(text) + '</div>';
  }

  function timeAgo(ts) {
    if (!ts) return '';
    var diff = Date.now() - new Date(ts).getTime();
    var mins = Math.floor(diff / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return mins + 'm ago';
    var hours = Math.floor(mins / 60);
    if (hours < 24) return hours + 'h ago';
    var days = Math.floor(hours / 24);
    return days + 'd ago';
  }

  $btnRefreshSessions.addEventListener('click', loadSessions);

  // ---- Virtual Keyboard / Viewport ----
  // On mobile, the virtual keyboard resizes the visual viewport.
  // Adjust the body height so flex layout stays correct.
  if (window.visualViewport) {
    var onViewportResize = function () {
      document.body.style.height = window.visualViewport.height + 'px';
      if (activeInstanceId) scrollToBottom(true);
    };
    window.visualViewport.addEventListener('resize', onViewportResize);
    window.visualViewport.addEventListener('scroll', onViewportResize);
  }

  // ---- New Session Modal ----
  function openNewSessionModal() {
    $newSessionModal.classList.remove('hidden');
    // Trigger reflow so the transition starts from the initial state
    void $newSessionModal.offsetHeight;
    $newSessionModal.classList.add('visible');
    $newSessionError.classList.add('hidden');
    $newCwd.value = '';
    $newCwd.classList.remove('error');
    $newName.value = '';
    $newModel.value = '';
    selectedAgentType = 'claude';
    updateAgentTypeSelection();
    $btnCreateSession.disabled = false;
    $btnCreateSession.innerHTML = 'Create Session';
    populateCwdSuggestions();
    // Prevent background scroll
    document.body.style.overflow = 'hidden';
    // Focus CWD input after animation
    setTimeout(function () { $newCwd.focus(); }, 350);
  }

  function closeNewSessionModal() {
    $newSessionModal.classList.remove('visible');
    $cwdSuggestions.classList.add('hidden');
    document.body.style.overflow = '';
    // Wait for slide-out animation then hide
    setTimeout(function () {
      $newSessionModal.classList.add('hidden');
    }, 300);
  }

  function updateAgentTypeSelection() {
    var btns = $newAgentType.querySelectorAll('.agent-type-btn');
    for (var i = 0; i < btns.length; i++) {
      if (btns[i].getAttribute('data-type') === selectedAgentType) {
        btns[i].classList.add('selected');
      } else {
        btns[i].classList.remove('selected');
      }
    }
    populateNewModelSelect();
  }

  // Rebuild the new-session model <select> whenever the selected agent
  // changes. Adds a "Custom..." entry at the end when the agent allows
  // arbitrary model names (which is currently every agent).
  function populateNewModelSelect() {
    if (!$newModelSelect) return;
    var spec = AGENT_MODELS[selectedAgentType] || AGENT_MODELS.claude;
    $newModelSelect.replaceChildren();
    spec.presets.forEach(function (preset) {
      var opt = document.createElement('option');
      opt.value = preset.id;
      opt.textContent = preset.label;
      $newModelSelect.appendChild(opt);
    });
    if (spec.customAllowed) {
      var custom = document.createElement('option');
      custom.value = '__custom__';
      custom.textContent = 'Custom…';
      $newModelSelect.appendChild(custom);
    }
    // Reset selection + hide the custom text field when re-populating.
    $newModelSelect.value = '';
    if ($newModel) {
      $newModel.value = '';
      $newModel.classList.add('hidden');
    }
  }

  if ($newModelSelect) {
    $newModelSelect.addEventListener('change', function () {
      if (!$newModel) return;
      if ($newModelSelect.value === '__custom__') {
        $newModel.classList.remove('hidden');
        $newModel.focus();
      } else {
        $newModel.classList.add('hidden');
        $newModel.value = '';
      }
    });
  }

  // Resolve the operator's model choice when creating a new session:
  // "__custom__" means the value lives in the custom text input.
  function resolveNewSessionModel() {
    if (!$newModelSelect) return '';
    var v = $newModelSelect.value;
    if (v === '__custom__') return ($newModel && $newModel.value.trim()) || '';
    return v || '';
  }

  $newAgentType.addEventListener('click', function (e) {
    var btn = e.target.closest('.agent-type-btn');
    if (!btn) return;
    selectedAgentType = btn.getAttribute('data-type');
    updateAgentTypeSelection();
  });

  $btnNewSession.addEventListener('click', openNewSessionModal);

  $btnCloseModal.addEventListener('click', closeNewSessionModal);

  $newSessionModal.addEventListener('click', function (e) {
    if (e.target === $newSessionModal) closeNewSessionModal();
  });

  // Keyboard: Escape to close, Enter to submit
  document.addEventListener('keydown', function (e) {
    if (!$newSessionModal.classList.contains('visible')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeNewSessionModal();
    }
    if (e.key === 'Enter' && !$btnCreateSession.disabled) {
      // Don't submit if focused on suggestions
      if (document.activeElement && document.activeElement.closest('.cwd-suggestions')) return;
      e.preventDefault();
      $btnCreateSession.click();
    }
  });

  // CWD autocomplete from past sessions
  var cwdMap = {};
  function populateCwdSuggestions() {
    cwdMap = {};
    pastSessions.forEach(function (s) {
      if (s.cwd && !cwdMap[s.cwd]) {
        cwdMap[s.cwd] = s.project || s.cwd.split('/').pop() || s.cwd;
      }
    });
  }

  function filterCwdSuggestions() {
    var cwds = Object.keys(cwdMap);
    if (cwds.length === 0) { $cwdSuggestions.classList.add('hidden'); return; }
    var val = $newCwd.value.toLowerCase();
    var matches = cwds.filter(function (c) {
      return c.toLowerCase().includes(val);
    }).slice(0, 8);

    if (matches.length === 0) { $cwdSuggestions.classList.add('hidden'); return; }

    $cwdSuggestions.classList.remove('hidden');
    $cwdSuggestions.innerHTML = matches.map(function (c) {
      return '<div class="cwd-suggestion" data-cwd="' + escapeAttr(c) + '">' +
        '<span class="cwd-project-name">' + escapeHtml(cwdMap[c]) + '</span>' +
        '<span class="cwd-path">' + escapeHtml(c) + '</span></div>';
    }).join('');
  }

  $newCwd.addEventListener('input', filterCwdSuggestions);
  $newCwd.addEventListener('focus', filterCwdSuggestions);

  $cwdSuggestions.addEventListener('click', function (e) {
    var item = e.target.closest('.cwd-suggestion');
    if (!item) return;
    var cwd = item.getAttribute('data-cwd');
    $newCwd.value = cwd;
    $cwdSuggestions.classList.add('hidden');
    if (!$newName.value && cwdMap[cwd]) {
      $newName.value = cwdMap[cwd];
    }
  });

  document.addEventListener('click', function (e) {
    if (!e.target.closest('#new-cwd') && !e.target.closest('#cwd-suggestions')) {
      $cwdSuggestions.classList.add('hidden');
    }
  });

  $btnCreateSession.addEventListener('click', function () {
    var cwd = $newCwd.value.trim();
    $newCwd.classList.remove('error');
    if (!cwd) {
      showNewSessionError('Working directory is required.');
      $newCwd.classList.add('error');
      $newCwd.focus();
      return;
    }
    if (!cwd.startsWith('/')) {
      showNewSessionError('Path must be absolute (start with /).');
      $newCwd.classList.add('error');
      $newCwd.focus();
      return;
    }

    $btnCreateSession.disabled = true;
    $btnCreateSession.innerHTML = '<span class="spinner"></span> Creating\u2026';
    $newSessionError.classList.add('hidden');
    $cwdSuggestions.classList.add('hidden');

    authFetch('/api/sessions/new', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentType: selectedAgentType,
        cwd: cwd,
        name: $newName.value.trim() || undefined,
        model: resolveNewSessionModel() || undefined,
      }),
    })
    .then(function (r) {
      if (!r.ok) {
        return r.text().then(function (body) {
          var msg = 'Failed to create session (status ' + r.status + ')';
          try { msg = JSON.parse(body).error || msg; } catch (e) {}
          throw new Error(msg);
        });
      }
      return r.json();
    })
    .then(function (result) {
      closeNewSessionModal();
      // Wait for instance to appear via WebSocket, then open it
      var tryOpen = function (attempts) {
        if (instances.has(result.instanceId)) {
          openDetail(result.instanceId);
        } else if (attempts > 0) {
          setTimeout(function () { tryOpen(attempts - 1); }, 500);
        }
      };
      tryOpen(10);
    })
    .catch(function (err) {
      showNewSessionError(err.message || 'Failed to create session.');
      $btnCreateSession.disabled = false;
      $btnCreateSession.innerHTML = 'Create Session';
    });
  });

  function showNewSessionError(msg) {
    $newSessionError.textContent = msg;
    $newSessionError.classList.remove('hidden');
    // Re-trigger shake animation
    $newSessionError.style.animation = 'none';
    void $newSessionError.offsetHeight;
    $newSessionError.style.animation = '';
  }

  // ---- Skills ----

  function loadSkills() {
    showLoading($installedSkillsList, 'Loading skills...');
    authFetch('/api/skills')
      .then(function (r) { return r.json(); })
      .then(function (skills) {
        installedSkills = skills;
        renderInstalledSkills();
      })
      .catch(function () {});
  }

  function truncateText(str, max) {
    if (!str || str.length <= max) return str || '';
    return str.slice(0, max) + '...';
  }

  function renderInstalledSkills() {
    if (installedSkills.length === 0) {
      $installedSkillsList.innerHTML = '<div class="skills-empty">No skills installed. Search above to find skills.</div>';
      return;
    }
    $installedSkillsList.innerHTML = installedSkills.map(function (skill) {
      var tagsHtml = (skill.tags || []).slice(0, 5).map(function (tag) {
        return '<span class="skill-tag">' + escapeHtml(tag) + '</span>';
      }).join('');
      var extraInfo = skill.ruleFiles
        ? '<span>' + skill.ruleFiles + ' extra file' + (skill.ruleFiles !== 1 ? 's' : '') + '</span>'
        : '';
      return (
        '<div class="instance-card skill-card" data-skill-name="' + escapeAttr(skill.name) + '">' +
          '<div class="card-top">' +
            '<span class="card-name">' + escapeHtml(skill.name) + '</span>' +
            '<button class="btn-skill-remove btn-icon btn-danger" data-skill-name="' + escapeAttr(skill.name) + '" title="Remove">&#10005;</button>' +
          '</div>' +
          (skill.description ? '<div class="card-meta"><span>' + escapeHtml(truncateText(skill.description, 80)) + '</span></div>' : '') +
          (tagsHtml || extraInfo ? '<div class="skill-tags">' + tagsHtml + extraInfo + '</div>' : '') +
        '</div>'
      );
    }).join('');

    var cards = $installedSkillsList.querySelectorAll('.skill-card');
    for (var i = 0; i < cards.length; i++) {
      cards[i].addEventListener('click', onInstalledSkillClick);
    }
    var removeBtns = $installedSkillsList.querySelectorAll('.btn-skill-remove');
    for (var j = 0; j < removeBtns.length; j++) {
      removeBtns[j].addEventListener('click', onSkillRemoveClick);
    }
  }

  function onInstalledSkillClick(e) {
    if (e.target.closest('.btn-skill-remove')) return;
    var name = e.currentTarget.getAttribute('data-skill-name');
    openSkillDetail(name, true);
  }

  function onSkillRemoveClick(e) {
    e.stopPropagation();
    var name = e.currentTarget.getAttribute('data-skill-name');
    if (!confirm('Remove skill "' + name + '"?')) return;
    var card = e.currentTarget.closest('.skill-card');
    if (card) card.style.opacity = '0.4';

    authFetch('/api/skills/' + encodeURIComponent(name), { method: 'DELETE' })
      .then(function (r) {
        if (!r.ok) throw new Error();
        return r.json();
      })
      .then(function () { loadSkills(); })
      .catch(function () {
        if (card) card.style.opacity = '';
        alert('Failed to remove skill.');
      });
  }

  function searchSkills(query) {
    if (!query) {
      skillSearchResults = [];
      $skillsSearchResults.classList.add('hidden');
      return;
    }
    $skillsSearchResults.classList.remove('hidden');
    $skillsSearchResults.innerHTML = '<div class="loading-message">Searching...</div>';

    authFetch('/api/skills/search?q=' + encodeURIComponent(query))
      .then(function (r) { return r.json(); })
      .then(function (results) {
        skillSearchResults = results;
        renderSearchResults();
      })
      .catch(function () {
        $skillsSearchResults.innerHTML = '<div class="skills-empty">Search failed.</div>';
      });
  }

  function renderSearchResults() {
    if (skillSearchResults.length === 0) {
      $skillsSearchResults.innerHTML = '<div class="skills-empty">No results found.</div>';
      return;
    }
    var installedNames = new Set(installedSkills.map(function (s) { return s.name; }));

    $skillsSearchResults.innerHTML = skillSearchResults.map(function (result) {
      var isInstalled = installedNames.has(result.name);
      return (
        '<div class="instance-card skill-search-card" data-package="' + escapeAttr(result.package) + '">' +
          '<div class="card-top">' +
            '<span class="card-name">' + escapeHtml(result.name) + '</span>' +
            '<span class="badge badge-session">' + escapeHtml(result.installs) + '</span>' +
          '</div>' +
          '<div class="card-meta"><span>' + escapeHtml(result.package) + '</span></div>' +
          '<div class="skill-actions">' +
            (isInstalled
              ? '<span class="skill-installed-label">Installed</span>'
              : '<button class="btn btn-skill-install" data-package="' + escapeAttr(result.package) + '">Install</button>'
            ) +
          '</div>' +
        '</div>'
      );
    }).join('');

    var installBtns = $skillsSearchResults.querySelectorAll('.btn-skill-install');
    for (var i = 0; i < installBtns.length; i++) {
      installBtns[i].addEventListener('click', onSkillInstallClick);
    }
  }

  function onSkillInstallClick(e) {
    e.stopPropagation();
    var pkg = e.currentTarget.getAttribute('data-package');
    var btn = e.currentTarget;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span>';

    authFetch('/api/skills/install', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ package: pkg }),
    })
    .then(function (r) {
      if (!r.ok) throw new Error('Install failed');
      return r.json();
    })
    .then(function () {
      btn.textContent = 'Installed';
      btn.classList.add('btn-skill-installed');
      loadSkills();
    })
    .catch(function () {
      btn.textContent = 'Failed';
      btn.disabled = false;
      setTimeout(function () { btn.textContent = 'Install'; }, 2000);
    });
  }

  function openSkillDetail(name, isInstalled) {
    currentSkillDetail = { name: name, installed: isInstalled };
    $skillDetailName.textContent = name;
    $skillDetailContent.innerHTML = '<div class="skills-loading">Loading...</div>';

    if (isInstalled) {
      $btnSkillAction.textContent = 'Remove Skill';
      $btnSkillAction.className = 'btn btn-reject btn-create-session';
    } else {
      $btnSkillAction.textContent = 'Install Skill';
      $btnSkillAction.className = 'btn btn-approve btn-create-session';
    }
    $btnSkillAction.disabled = false;

    $skillDetailModal.classList.remove('hidden');
    void $skillDetailModal.offsetHeight;
    $skillDetailModal.classList.add('visible');
    document.body.style.overflow = 'hidden';

    if (isInstalled) {
      authFetch('/api/skills/' + encodeURIComponent(name) + '/content')
        .then(function (r) { return r.json(); })
        .then(function (data) {
          var content = data.content || '';
          content = content.replace(/^---[\s\S]*?---\s*\n/, '');
          $skillDetailContent.innerHTML = renderPlanMarkdown(content);
        })
        .catch(function () {
          $skillDetailContent.innerHTML = '<div class="skills-empty">Failed to load content.</div>';
        });
    } else {
      $skillDetailContent.innerHTML = '<div class="skills-empty">Install this skill to see its full content.</div>';
    }
  }

  function closeSkillDetail() {
    $skillDetailModal.classList.remove('visible');
    // Only restore scroll if skills manager isn't open behind it
    if ($skillsManagerModal.classList.contains('hidden')) {
      document.body.style.overflow = '';
    }
    setTimeout(function () {
      $skillDetailModal.classList.add('hidden');
    }, 300);
    currentSkillDetail = null;
  }

  // Skills Manager modal open/close
  // ---- Git Changes Panel ----

  function openChanges() {
    if (!activeInstanceId) return;
    $changesFileList.innerHTML = '<div class="loading-message">Loading changes...</div>';
    $changesModal.classList.remove('hidden');
    void $changesModal.offsetHeight;
    $changesModal.classList.add('visible');
    document.body.style.overflow = 'hidden';

    authFetch('/api/instances/' + encodeURIComponent(activeInstanceId) + '/changes')
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (data.error && !data.repos) {
          $changesFileList.innerHTML = '<div class="changes-empty">' + escapeHtml(data.error) + '</div>';
          return;
        }
        var repos = data.repos || [];
        // Filter to repos that have changes
        var withChanges = repos.filter(function (r) { return r.files.length > 0; });
        if (withChanges.length === 0) {
          $changesFileList.innerHTML = '<div class="changes-empty">Working tree clean</div>';
          return;
        }
        renderChangesRepos(withChanges);
      })
      .catch(function () {
        $changesFileList.innerHTML = '<div class="changes-empty">Failed to load changes</div>';
      });
  }

  function closeChanges() {
    $changesModal.classList.remove('visible');
    document.body.style.overflow = '';
    setTimeout(function () {
      $changesModal.classList.add('hidden');
      $changesFileList.innerHTML = '';
    }, 300);
  }

  function renderChangesRepos(repos) {
    var html = '';
    var globalIdx = 0;
    var statusLabels = { M: 'Modified', A: 'Added', D: 'Deleted', R: 'Renamed', '??': 'Untracked', AM: 'Added' };

    for (var r = 0; r < repos.length; r++) {
      var repo = repos[r];
      // Show repo name as last path segment
      var repoName = repo.root.split('/').filter(Boolean).pop() || repo.root;

      // Parse diff into per-file sections
      var fileDiffs = {};
      if (repo.diff) {
        var sections = repo.diff.split(/^diff --git /m);
        for (var s = 1; s < sections.length; s++) {
          var section = sections[s];
          var bMatch = section.match(/b\/(.+?)[\n\r]/);
          if (bMatch) {
            fileDiffs[bMatch[1]] = 'diff --git ' + section;
          }
        }
      }

      // Repo header (show if multiple repos)
      if (repos.length > 1) {
        html += '<div class="changes-repo-header">' + escapeHtml(repoName) +
          '<span class="changes-repo-count">' + repo.files.length + ' file' + (repo.files.length !== 1 ? 's' : '') + '</span></div>';
      }

      for (var i = 0; i < repo.files.length; i++) {
        var f = repo.files[i];
        var st = f.status.replace(/\s/g, '') || '?';
        var statusClass = 'status-' + (st === '??' ? 'U' : st.charAt(0));
        var label = st === '??' ? '?' : st;
        var dir = '';
        var name = f.path;
        var slashIdx = f.path.lastIndexOf('/');
        if (slashIdx !== -1) {
          dir = f.path.substring(0, slashIdx + 1);
          name = f.path.substring(slashIdx + 1);
        }

        html += '<div class="changes-file-item" data-idx="' + globalIdx + '" data-path="' + escapeAttr(f.path) + '" title="' + escapeAttr(statusLabels[st] || st) + ': ' + escapeAttr(f.path) + '">';
        html += '<span class="changes-file-status ' + statusClass + '">' + escapeHtml(label) + '</span>';
        html += '<span class="changes-file-path"><span class="changes-file-dir">' + escapeHtml(dir) + '</span>' + escapeHtml(name) + '</span>';
        html += '</div>';

        var diffContent = fileDiffs[f.path] || '';
        html += '<div class="changes-diff-block hidden" id="changes-diff-' + globalIdx + '">';
        if (diffContent) {
          html += '<pre>' + renderDiffLines(diffContent) + '</pre>';
        } else if (st === '??') {
          html += '<pre class="diff-line-add">(untracked file)</pre>';
        } else {
          html += '<pre>(no diff available)</pre>';
        }
        html += '</div>';
        globalIdx++;
      }
    }

    $changesFileList.innerHTML = html;

    // Click to expand/collapse diffs
    $changesFileList.addEventListener('click', function (e) {
      var item = e.target.closest('.changes-file-item');
      if (!item) return;
      var idx = item.dataset.idx;
      var diffBlock = document.getElementById('changes-diff-' + idx);
      if (!diffBlock) return;
      var isExpanded = !diffBlock.classList.contains('hidden');
      if (isExpanded) {
        diffBlock.classList.add('hidden');
        item.classList.remove('expanded');
      } else {
        diffBlock.classList.remove('hidden');
        item.classList.add('expanded');
      }
    });
  }

  function renderDiffLines(diffText) {
    var lines = diffText.split('\n');
    var html = '';
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var escaped = escapeHtml(line);
      if (line.charAt(0) === '+' && line.charAt(1) !== '+') {
        html += '<span class="diff-line-add">' + escaped + '</span>\n';
      } else if (line.charAt(0) === '-' && line.charAt(1) !== '-') {
        html += '<span class="diff-line-del">' + escaped + '</span>\n';
      } else if (line.substring(0, 2) === '@@') {
        html += '<span class="diff-line-hunk">' + escaped + '</span>\n';
      } else {
        html += escaped + '\n';
      }
    }
    return html;
  }

  $btnChanges.addEventListener('click', openChanges);
  $btnCloseChanges.addEventListener('click', closeChanges);
  $changesModal.addEventListener('click', function (e) {
    if (e.target === $changesModal) closeChanges();
  });

  // ---- Skills Manager ----

  function openSkillsManager() {
    loadSkills();
    $skillsManagerModal.classList.remove('hidden');
    void $skillsManagerModal.offsetHeight;
    $skillsManagerModal.classList.add('visible');
    document.body.style.overflow = 'hidden';
  }

  function closeSkillsManager() {
    $skillsManagerModal.classList.remove('visible');
    document.body.style.overflow = '';
    setTimeout(function () {
      $skillsManagerModal.classList.add('hidden');
      // Clear search state on close
      $skillsSearchInput.value = '';
      skillSearchResults = [];
      $skillsSearchResults.classList.add('hidden');
    }, 300);
  }

  $btnSkills.addEventListener('click', openSkillsManager);
  $btnCloseSkillsManager.addEventListener('click', closeSkillsManager);
  $skillsManagerModal.addEventListener('click', function (e) {
    if (e.target === $skillsManagerModal) closeSkillsManager();
  });

  // Skills event listeners
  $skillsSearchInput.addEventListener('input', function () {
    clearTimeout(skillSearchTimeout);
    var query = this.value.trim();
    skillSearchTimeout = setTimeout(function () {
      searchSkills(query);
    }, 500);
  });

  $btnCloseSkillDetail.addEventListener('click', closeSkillDetail);

  $skillDetailModal.addEventListener('click', function (e) {
    if (e.target === $skillDetailModal) closeSkillDetail();
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      // Close skill detail first (it sits on top), then skills manager
      if (!$skillDetailModal.classList.contains('hidden')) {
        closeSkillDetail();
      } else if (!$skillsManagerModal.classList.contains('hidden')) {
        closeSkillsManager();
      }
    }
  });

  $btnSkillAction.addEventListener('click', function () {
    if (!currentSkillDetail) return;
    if (currentSkillDetail.installed) {
      if (!confirm('Remove "' + currentSkillDetail.name + '"?')) return;
      $btnSkillAction.disabled = true;
      $btnSkillAction.innerHTML = '<span class="spinner"></span> Removing...';
      authFetch('/api/skills/' + encodeURIComponent(currentSkillDetail.name), { method: 'DELETE' })
        .then(function (r) {
          if (!r.ok) throw new Error();
          return r.json();
        })
        .then(function () {
          closeSkillDetail();
          loadSkills();
        })
        .catch(function () {
          $btnSkillAction.disabled = false;
          $btnSkillAction.textContent = 'Remove Failed';
        });
    } else {
      $btnSkillAction.disabled = true;
      $btnSkillAction.innerHTML = '<span class="spinner"></span> Installing...';
      authFetch('/api/skills/install', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ package: currentSkillDetail.name }),
      })
      .then(function (r) {
        if (!r.ok) throw new Error();
        return r.json();
      })
      .then(function () {
        closeSkillDetail();
        loadSkills();
      })
      .catch(function () {
        $btnSkillAction.disabled = false;
        $btnSkillAction.textContent = 'Install Failed';
      });
    }
  });

  // ---- Conversation Search ----
  var $btnSearch = document.getElementById('btn-search');

  function triggerSearch() {
    var q = $searchInput.value.trim();
    if (q) searchConversations(q);
  }

  $searchInput.addEventListener('input', function () {
    var q = $searchInput.value.trim();
    if (q) {
      $btnSearch.classList.remove('hidden');
    } else {
      $btnSearch.classList.add('hidden');
      $viewList.classList.remove('searching');
      $searchResults.classList.add('hidden');
      $searchResults.innerHTML = '';
    }
  });

  $btnSearch.addEventListener('click', triggerSearch);

  $searchInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      triggerSearch();
    } else if (e.key === 'Escape') {
      $searchInput.value = '';
      // Trigger the same teardown the input handler does for empty input
      $searchInput.dispatchEvent(new Event('input'));
      $searchInput.blur();
    }
  });

  function searchConversations(query) {
    $viewList.classList.add('searching');
    $searchResults.classList.remove('hidden');
    $searchResults.innerHTML = '<div class="loading-message">Searching...</div>';

    authFetch('/api/search?q=' + encodeURIComponent(query) + '&limit=20')
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data.results || data.results.length === 0) {
          $searchResults.innerHTML = '<div class="search-empty">No results found.</div>';
          return;
        }
        $searchResults.innerHTML = data.results.map(function (r) {
          // Escape each segment individually so highlight indices (computed
          // against the raw snippet on the server) stay aligned.
          var snippet;
          if (r.matchIndex >= 0 && r.matchLength > 0) {
            var raw = r.snippet;
            var before = escapeHtml(raw.slice(0, r.matchIndex));
            var match = escapeHtml(raw.slice(r.matchIndex, r.matchIndex + r.matchLength));
            var after = escapeHtml(raw.slice(r.matchIndex + r.matchLength));
            snippet = before + '<mark>' + match + '</mark>' + after;
          } else {
            snippet = escapeHtml(r.snippet);
          }
          var role = r.role === 'user' ? 'User' : r.role === 'assistant' ? 'Assistant' : r.role;
          var time = r.timestamp ? new Date(r.timestamp).toLocaleDateString() : '';
          return (
            '<div class="search-result-item" data-session-id="' + escapeAttr(r.sessionId) + '">' +
              '<div class="search-result-meta">' + escapeHtml(role) + (time ? ' &middot; ' + time : '') + ' &middot; ' + escapeHtml(r.sessionId.slice(0, 8)) + '</div>' +
              '<div class="search-result-snippet">' + snippet + '</div>' +
            '</div>'
          );
        }).join('');

        // Attach click handlers to search results
        var items = $searchResults.querySelectorAll('.search-result-item');
        for (var i = 0; i < items.length; i++) {
          items[i].addEventListener('click', onSearchResultClick);
        }
      })
      .catch(function () {
        $searchResults.innerHTML = '<div class="search-empty">Search failed.</div>';
      });
  }

  function onSearchResultClick(e) {
    var sessionId = e.currentTarget.getAttribute('data-session-id');
    if (!sessionId) return;
    // Stash the active search query so once the destination conversation
    // is loaded we can auto-open the in-conversation search and jump to it.
    var q = $searchInput.value.trim();
    if (q) pendingConvSearchQuery = q;
    // Restore the normal sidebar layout when navigating to a result
    $viewList.classList.remove('searching');

    // 1. Check if there's an active instance with this sessionId
    var found = null;
    instances.forEach(function (inst, id) {
      if (inst.sessionId === sessionId) found = id;
    });
    if (found) {
      openDetail(found);
      return;
    }

    // 2. Look up in past sessions for cwd/project/agentType
    var session = null;
    for (var i = 0; i < pastSessions.length; i++) {
      if (pastSessions[i].sessionId === sessionId) {
        session = pastSessions[i];
        break;
      }
    }
    if (session) {
      resumeSession(sessionId, session.cwd, session.project, session.agentType || 'claude');
      return;
    }

    // 3. Fetch session metadata from API and resume
    authFetch('/api/sessions/' + sessionId + '/history')
      .then(function (r) { return r.json(); })
      .then(function (history) {
        // Extract cwd from history if possible
        var cwd = '';
        var project = sessionId.slice(0, 8);
        if (history.length > 0 && history[0].cwd) {
          cwd = history[0].cwd;
          project = cwd.split('/').pop() || project;
        }
        resumeSession(sessionId, cwd, project, 'claude');
      })
      .catch(function () {});
  }

  // ---- In-Conversation Search ----
  //
  // Client-side text search inside the currently-open conversation. Walks
  // text nodes under #conversation, wraps matches in <mark class="conv-match">,
  // and lets the user step through matches with up/down (or Enter/Shift+Enter).
  // No server round-trip — the conversation is already in the DOM.
  //
  // The search is intentionally non-live with respect to newly-arrived
  // messages: highlights are computed at search time. Clearing the search
  // strips every wrapper this module added, leaving the DOM unchanged.
  var $btnConvSearch = document.getElementById('btn-conv-search');
  var $convSearchBar = document.getElementById('conv-search-bar');
  var $convSearchInput = document.getElementById('conv-search-input');
  var $convSearchCount = document.getElementById('conv-search-count');
  var $btnConvSearchPrev = document.getElementById('btn-conv-search-prev');
  var $btnConvSearchNext = document.getElementById('btn-conv-search-next');
  var $btnConvSearchClose = document.getElementById('btn-conv-search-close');

  var convMatches = [];   // ordered list of <mark.conv-match> elements
  var convMatchIdx = -1;  // index of the currently-focused match
  // When a click on the GLOBAL search results triggers navigation into a
  // session, we stash the user's query here. As soon as the conversation
  // finishes rendering (renderConversation), the in-conversation search is
  // auto-opened with this query so the user lands directly on the match
  // they clicked instead of at the bottom of the conversation.
  var pendingConvSearchQuery = null;

  function escapeRegex(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function clearConvMatches() {
    // Replace every <mark.conv-match> with its text content. We collect
    // first because the live NodeList shrinks as we mutate.
    var marks = $conversation.querySelectorAll('mark.conv-match');
    for (var i = 0; i < marks.length; i++) {
      var m = marks[i];
      var parent = m.parentNode;
      if (!parent) continue;
      parent.replaceChild(document.createTextNode(m.textContent), m);
      parent.normalize(); // coalesce adjacent text nodes so the next search sees clean text
    }
    convMatches = [];
    convMatchIdx = -1;
    $convSearchCount.textContent = '';
    $convSearchCount.classList.remove('no-matches');
  }

  function highlightConvMatches(query) {
    clearConvMatches();
    if (!query || query.length < 2) return;

    var pattern = new RegExp(escapeRegex(query), 'gi');
    var found = [];

    // Walk text nodes under #conversation. Skip text inside elements we
    // shouldn't modify: existing <mark> (avoid double-wrap), scripts/styles,
    // input/textarea (user prompt isn't visible content anyway).
    var walker = document.createTreeWalker($conversation, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        var p = node.parentNode;
        while (p && p !== $conversation) {
          var tag = p.nodeName;
          if (tag === 'MARK' || tag === 'SCRIPT' || tag === 'STYLE' ||
              tag === 'INPUT' || tag === 'TEXTAREA') {
            return NodeFilter.FILTER_REJECT;
          }
          p = p.parentNode;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    // Collect target nodes first because we'll mutate as we go
    var targets = [];
    var n;
    while ((n = walker.nextNode())) targets.push(n);

    for (var i = 0; i < targets.length; i++) {
      var node = targets[i];
      var text = node.nodeValue;
      // matchAll yields all non-overlapping matches with index info; using
      // it avoids the imperative regex iterator pattern.
      var hits = Array.from(text.matchAll(pattern));
      if (hits.length === 0) continue;
      var frag = document.createDocumentFragment();
      var lastEnd = 0;
      for (var hi = 0; hi < hits.length; hi++) {
        var hit = hits[hi];
        if (hit.index > lastEnd) {
          frag.appendChild(document.createTextNode(text.slice(lastEnd, hit.index)));
        }
        var mark = document.createElement('mark');
        mark.className = 'conv-match';
        mark.textContent = hit[0];
        frag.appendChild(mark);
        found.push(mark);
        lastEnd = hit.index + hit[0].length;
      }
      if (lastEnd < text.length) {
        frag.appendChild(document.createTextNode(text.slice(lastEnd)));
      }
      node.parentNode.replaceChild(frag, node);
    }

    convMatches = found;
    if (found.length === 0) {
      $convSearchCount.textContent = 'no matches';
      $convSearchCount.classList.add('no-matches');
      convMatchIdx = -1;
    } else {
      focusConvMatch(0);
    }
  }

  function focusConvMatch(idx) {
    if (!convMatches.length) return;
    if (idx < 0) idx = convMatches.length - 1;
    if (idx >= convMatches.length) idx = 0;
    if (convMatchIdx >= 0 && convMatches[convMatchIdx]) {
      convMatches[convMatchIdx].classList.remove('current');
    }
    convMatchIdx = idx;
    var el = convMatches[idx];
    el.classList.add('current');
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    $convSearchCount.textContent = (idx + 1) + ' / ' + convMatches.length;
    $convSearchCount.classList.remove('no-matches');
    // Native text selection so the user can immediately copy the match
    // and so the cursor/caret position visibly reflects where they are.
    selectCurrentConvMatch();
  }

  function openConvSearch() {
    $convSearchBar.classList.remove('hidden');
    $convSearchInput.focus();
    $convSearchInput.select();
  }

  // Called from renderConversation() after the conversation DOM is in place.
  // If a global-search click set pendingConvSearchQuery, open the in-conversation
  // search bar pre-populated with that query, highlight, and select the first
  // match (visually + via the native Selection API so the user can copy it).
  function applyPendingConvSearch() {
    if (!pendingConvSearchQuery) return;
    var q = pendingConvSearchQuery;
    pendingConvSearchQuery = null;
    if (!$convSearchBar || !$convSearchInput) return;
    // Defer one frame so any post-render scroll has settled before we
    // scrollIntoView the match.
    requestAnimationFrame(function () {
      $convSearchBar.classList.remove('hidden');
      $convSearchInput.value = q;
      highlightConvMatches(q);
      selectCurrentConvMatch();
    });
  }

  // Use the native Selection API to actually highlight the currently-focused
  // match's text. This lets the user immediately copy it (Ctrl+C) and makes
  // the position unambiguous even if the amber background isn't enough.
  function selectCurrentConvMatch() {
    if (convMatchIdx < 0 || !convMatches[convMatchIdx]) return;
    var el = convMatches[convMatchIdx];
    var sel = window.getSelection ? window.getSelection() : null;
    if (!sel || typeof sel.removeAllRanges !== 'function') return;
    try {
      var range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (e) {
      // Selection isn't critical; the amber highlight is enough on its own
    }
  }

  function closeConvSearch() {
    clearConvMatches();
    $convSearchInput.value = '';
    $convSearchBar.classList.add('hidden');
  }

  if ($btnConvSearch) {
    $btnConvSearch.addEventListener('click', function () {
      if ($convSearchBar.classList.contains('hidden')) openConvSearch();
      else closeConvSearch();
    });
  }
  if ($btnConvSearchClose) {
    $btnConvSearchClose.addEventListener('click', closeConvSearch);
  }
  if ($btnConvSearchNext) {
    $btnConvSearchNext.addEventListener('click', function () { focusConvMatch(convMatchIdx + 1); });
  }
  if ($btnConvSearchPrev) {
    $btnConvSearchPrev.addEventListener('click', function () { focusConvMatch(convMatchIdx - 1); });
  }

  if ($convSearchInput) {
    var convSearchDebounce;
    $convSearchInput.addEventListener('input', function () {
      clearTimeout(convSearchDebounce);
      var q = $convSearchInput.value.trim();
      // Debounce so each keystroke doesn't trigger a full tree walk
      convSearchDebounce = setTimeout(function () { highlightConvMatches(q); }, 120);
    });
    $convSearchInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (e.shiftKey) focusConvMatch(convMatchIdx - 1);
        else focusConvMatch(convMatchIdx + 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeConvSearch();
      }
    });
  }

  // Ctrl+F / Cmd+F when a detail view is open opens the in-conversation
  // search instead of the browser's find-in-page. Only intercept when a
  // session is actually open; otherwise let the browser handle it.
  document.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) {
      if (activeInstanceId && $viewDetail && !$viewDetail.classList.contains('hidden')) {
        e.preventDefault();
        openConvSearch();
      }
    }
  });

  // ---- Builder Profile (Paxel-style sidebar card) ----
  //
  // Calls GET /api/profile and renders a small radar chart of the five
  // dimension scores, the archetype name + blurb, and a few headline
  // stats. The endpoint is cached server-side (60 s) so it's safe to
  // re-fetch on each dashboard load; we still avoid hammering it on
  // every render cycle by only fetching on initial load and on manual
  // refresh.
  var $profileSection = document.getElementById('profile-section');
  var $profileArchName = document.getElementById('profile-archetype-name');
  var $profileArchBlurb = document.getElementById('profile-archetype-blurb');
  var $profileRadar = document.getElementById('profile-radar');
  var $profileDimensions = document.getElementById('profile-dimensions');
  var $profileStats = document.getElementById('profile-stats');
  var $profileMetaText = document.getElementById('profile-meta-text');
  var $btnRefreshProfile = document.getElementById('btn-refresh-profile');

  var PROFILE_DIMS = ['steering', 'execution', 'engineering', 'productInstinct', 'planning'];
  var PROFILE_DIM_LABELS = {
    steering: 'Steering',
    execution: 'Execution',
    engineering: 'Engineering',
    productInstinct: 'Product',
    planning: 'Planning',
  };

  /**
   * Mobile setup QR codes — only populated when the host runs polpo
   * with `--trust-localhost` AND the dashboard is being accessed from
   * the same machine. The endpoint quietly returns
   * `{available: false, qrs: []}` in any other case, so this fetch is
   * always safe to call (no auth banner flashes, no 401, etc).
   */
  function loadQrCodes() {
    authFetch('/api/qr-codes')
      .then(function (r) {
        if (!r.ok) throw new Error('qr_codes_failed');
        return r.json();
      })
      .then(function (data) {
        if (!data || !data.available || !data.qrs || data.qrs.length === 0) return;
        renderQrCodes(data.qrs);
      })
      .catch(function () {
        // Endpoint may not exist on older hosts; stay silent.
      });
  }

  function renderQrCodes(qrs) {
    var section = document.getElementById('qr-codes-section');
    var list = document.getElementById('qr-codes-list');
    if (!section || !list) return;
    list.replaceChildren();
    qrs.forEach(function (qr) {
      var card = document.createElement('div');
      card.className = 'qr-card qr-card-' + qr.kind;
      var head = document.createElement('div');
      head.className = 'qr-card-label';
      head.textContent = qr.label;
      card.appendChild(head);
      // The server's SVG is trusted because it comes from our own
      // qrcode renderer, fed a server-controlled URI. We still insert
      // it via a sandboxed container — the SVG carries no scripts.
      var svgBox = document.createElement('div');
      svgBox.className = 'qr-card-svg';
      svgBox.innerHTML = qr.svg;
      card.appendChild(svgBox);
      if (qr.hint) {
        var hint = document.createElement('div');
        hint.className = 'qr-card-hint';
        hint.textContent = qr.hint;
        card.appendChild(hint);
      }
      list.appendChild(card);
    });
    section.classList.remove('hidden');
  }

  // One deferred re-fetch after the server tells us it served a stale
  // profile while recomputing. Guarded so a persistently stale answer
  // cannot turn into a polling loop.
  var profileStaleRetryPending = false;

  function setProfileStatus(text) {
    var el = document.getElementById('profile-status');
    if (el) el.textContent = text;
  }

  function profileCardEl() {
    return $profileSection ? $profileSection.querySelector('.profile-card') : null;
  }

  /**
   * Load the Builder Profile.
   *
   * The section is revealed BEFORE the request, showing a status line.
   * It used to stay hidden until the response arrived, and because the
   * analysis takes tens of seconds over a large session history, the
   * whole section simply materialised out of nowhere long after the
   * page had settled. Failures left it hidden forever with no hint that
   * anything had been attempted.
   */
  function loadProfile() {
    if (!$profileSection) return;
    var card = profileCardEl();
    if (card) card.classList.add('is-loading');
    setProfileStatus('Analyzing your sessions...');
    $profileSection.classList.remove('hidden');

    authFetch('/api/profile?days=90&agent=all')
      .then(function (r) {
        if (!r.ok) throw new Error('profile_failed');
        var stale = r.headers && r.headers.get && r.headers.get('X-Profile-Stale') === '1';
        return r.json().then(function (data) { return { data: data, stale: stale }; });
      })
      .then(function (res) {
        var data = res.data;
        if (!data || !data.dimensions || !data.archetype) {
          setProfileStatus('No session data to profile yet.');
          return;
        }
        renderProfile(data);
        if (card) card.classList.remove('is-loading');

        // The server answered from cache and is recomputing behind it.
        // Come back once for the fresh numbers so the user does not
        // have to press refresh to stop seeing an old timestamp.
        if (res.stale && !profileStaleRetryPending) {
          profileStaleRetryPending = true;
          setTimeout(function () {
            profileStaleRetryPending = false;
            loadProfile();
          }, 60000);
        }
      })
      .catch(function () {
        // Say so rather than hiding. The host may be older than this
        // endpoint, or the analysis may have failed outright; either
        // way an empty space is indistinguishable from "no profile".
        if (card) card.classList.add('is-loading');
        setProfileStatus('Could not load your profile. Use the refresh button to retry.');
      });
  }

  function renderProfile(p) {
    setText($profileArchName, p.archetype.name || '');
    setText($profileArchBlurb, p.archetype.blurb || '');
    renderProfileRadar(p.dimensions);
    renderProfileDimensions(p.dimensions);
    renderProfileStats(p);
    var generated = p.generatedAt ? new Date(p.generatedAt) : null;
    setText($profileMetaText,
      (p.activity && p.activity.totalSessions
        ? p.activity.totalSessions + ' sessions / ' + p.activity.spanDays + ' days'
        : 'no data') +
      (generated ? ' · ' + generated.toLocaleString() : '')
    );
  }

  // Lightweight DOM helper: assigning text via textContent avoids any
  // HTML injection on archetype text the analyzer produces.
  function setText(el, value) {
    if (!el) return;
    el.textContent = value == null ? '' : String(value);
  }

  // Render a 5-axis radar chart as inline SVG. No external libraries —
  // the math is short and keeps the bundle dependency-free.
  // Safety: every interpolated value is either a number we computed
  // (polygon coordinates) or escapeHtml()'d (axis labels). The
  // PROFILE_DIM_LABELS table is hardcoded above, not server-sourced.
  function renderProfileRadar(dimensions) {
    if (!$profileRadar) return;
    var cx = 100, cy = 100, R = 80;
    var n = PROFILE_DIMS.length;
    var parts = [];

    // Grid: 4 concentric polygons at 25/50/75/100 of R
    for (var g = 1; g <= 4; g++) {
      var gr = (R * g) / 4;
      parts.push('<polygon class="grid-poly" points="' + polygonPoints(cx, cy, gr, n) + '"/>');
    }
    // Axis lines
    for (var i = 0; i < n; i++) {
      var pt = vertex(cx, cy, R, i, n);
      parts.push('<line class="axis-line" x1="' + cx + '" y1="' + cy + '" x2="' + pt.x + '" y2="' + pt.y + '"/>');
    }
    // Score polygon
    var scorePts = PROFILE_DIMS.map(function (k, idx) {
      var v = Math.max(0, Math.min(100, Number(dimensions[k]) || 0));
      var r = (R * v) / 100;
      var p = vertex(cx, cy, r, idx, n);
      return p.x + ',' + p.y;
    }).join(' ');
    parts.push('<polygon class="score-poly" points="' + scorePts + '"/>');
    // Axis labels (just outside the outer ring). We override text-anchor
    // per-label so labels on the right of the radar are left-aligned
    // (anchor="start") and labels on the left are right-aligned ("end")
    // — otherwise the longest names overflow the viewBox.
    PROFILE_DIMS.forEach(function (k, idx) {
      var labelR = R + 10;
      var p = vertex(cx, cy, labelR, idx, n);
      // Vertical nudge so top label sits above its axis tip and bottom
      // labels sit below it.
      var dy = p.y < cy - 30 ? -4 : (p.y > cy + 30 ? 12 : 4);
      // Horizontal anchor: middle near the vertical axis, start/end on
      // the sides. 8px deadband keeps near-center labels centered.
      var anchor = 'middle';
      if (p.x < cx - 8) anchor = 'end';
      else if (p.x > cx + 8) anchor = 'start';
      parts.push('<text class="axis-label" x="' + p.x + '" y="' + (p.y + dy) +
        '" text-anchor="' + anchor + '">' + escapeHtml(PROFILE_DIM_LABELS[k] || k) + '</text>');
    });
    $profileRadar.innerHTML = parts.join('');
  }

  function vertex(cx, cy, r, idx, n) {
    // Start at top (-π/2), go clockwise
    var angle = -Math.PI / 2 + (2 * Math.PI * idx) / n;
    return { x: cx + r * Math.cos(angle), y: cy + r * Math.sin(angle) };
  }

  function polygonPoints(cx, cy, r, n) {
    var pts = [];
    for (var i = 0; i < n; i++) {
      var p = vertex(cx, cy, r, i, n);
      pts.push(p.x + ',' + p.y);
    }
    return pts.join(' ');
  }

  // Both renderers build trivial structure (two children per cell), so
  // constructing real DOM nodes via createElement + textContent is clearer
  // AND removes any string-concatenation risk on labels that originate
  // from the server (archetype names, dimension values).
  function renderProfileDimensions(dimensions) {
    if (!$profileDimensions) return;
    $profileDimensions.replaceChildren();
    PROFILE_DIMS.forEach(function (k) {
      var v = Math.max(0, Math.min(100, Number(dimensions[k]) || 0));
      var wrap = document.createElement('div');
      wrap.className = 'profile-dim';
      var label = document.createElement('span');
      label.className = 'profile-dim-label';
      label.textContent = PROFILE_DIM_LABELS[k] || k;
      var value = document.createElement('span');
      value.className = 'profile-dim-value';
      value.textContent = String(Math.round(v));
      wrap.appendChild(label);
      wrap.appendChild(value);
      $profileDimensions.appendChild(wrap);
    });
  }

  function renderProfileStats(p) {
    if (!$profileStats) return;
    var cells = [
      ['Active days',    String((p.activity && p.activity.activeDays) || 0)],
      ['Sessions / day', String((p.activity && p.activity.sessionsPerActiveDay) || 0)],
      ['Tool calls',     String((p.tools && p.tools.total) || 0)],
      ['Shell runs',     String((p.shell && p.shell.total) || 0)],
      ['Git commits',    String((p.shell && p.shell.gitCommits) || 0)],
      ['Test runs',      String((p.shell && p.shell.testRuns) || 0)],
    ];
    $profileStats.replaceChildren();
    cells.forEach(function (c) {
      var wrap = document.createElement('div');
      wrap.className = 'profile-stat';
      var label = document.createElement('div');
      label.className = 'profile-stat-label';
      label.textContent = c[0];
      var value = document.createElement('div');
      value.className = 'profile-stat-value';
      value.textContent = c[1];
      wrap.appendChild(label);
      wrap.appendChild(value);
      $profileStats.appendChild(wrap);
    });
  }

  if ($btnRefreshProfile) {
    $btnRefreshProfile.addEventListener('click', loadProfile);
  }

  // Builder Profile: "about this profile" modal. In-app rather than a
  // link to docs/profile.md (which is a repo path the dashboard server
  // doesn't serve) so the explainer works offline and stays consistent
  // with every other dashboard surface.
  var $btnProfileAbout = document.getElementById('btn-profile-about');
  var $profileAboutModal = document.getElementById('profile-about-modal');
  var $btnCloseProfileAbout = document.getElementById('btn-close-profile-about');
  // Toggling `hidden` alone is not enough to show a modal. `.hidden`
  // only undoes `display: none`; it is `.visible` that supplies the
  // backdrop, clears the sheet's `translateY(100%)` and restores
  // `pointer-events`. Without it the dialog rendered translated off the
  // bottom of the viewport with no backdrop, and because the overlay
  // kept `pointer-events: none` (which descendants inherit) neither the
  // close button nor the backdrop could be clicked.
  function openProfileAbout() {
    $profileAboutModal.classList.remove('hidden');
    requestAnimationFrame(function () { $profileAboutModal.classList.add('visible'); });
  }

  function closeProfileAbout() {
    $profileAboutModal.classList.remove('visible');
    // Matches the 0.3s transform transition so the sheet animates out
    // instead of vanishing.
    setTimeout(function () { $profileAboutModal.classList.add('hidden'); }, 300);
  }

  if ($btnProfileAbout && $profileAboutModal) {
    $btnProfileAbout.addEventListener('click', openProfileAbout);
  }
  if ($btnCloseProfileAbout && $profileAboutModal) {
    $btnCloseProfileAbout.addEventListener('click', closeProfileAbout);
  }
  if ($profileAboutModal) {
    // Close when the operator taps the backdrop, matching the pattern
    // used by the other modals in the dashboard.
    $profileAboutModal.addEventListener('click', function (e) {
      if (e.target === $profileAboutModal) closeProfileAbout();
    });
  }

  // (loadCosts / renderCostChart removed in v1.2.2 — see server-side
  // cost-tracker comment for rationale.)

  // ---- Notifications ----
  function updateNotificationBell() {
    if (notificationsEnabled) {
      $btnNotifications.classList.add('active');
    } else {
      $btnNotifications.classList.remove('active');
    }
  }

  function updateNotificationBadge() {
    pendingApprovalCount = 0;
    instances.forEach(function (inst) {
      if (inst.pendingApproval) pendingApprovalCount++;
    });
    if (pendingApprovalCount > 0) {
      $notificationBadge.textContent = pendingApprovalCount;
      $notificationBadge.classList.remove('hidden');
      $notificationBadge.classList.remove('pulse');
      void $notificationBadge.offsetWidth;
      $notificationBadge.classList.add('pulse');
    } else {
      $notificationBadge.classList.add('hidden');
    }
  }

  function sendNotification(title, body, tag) {
    if (!notificationsEnabled || !document.hidden) return;
    if (Notification.permission !== 'granted') return;
    try {
      new Notification(title, {
        body: body,
        icon: '/icon-192.png',
        tag: tag || undefined,
        renotify: !!tag,
      });
    } catch (e) {
      // Notification constructor may fail in some contexts
    }
  }

  function subscribeToPush() {
    authFetch('/api/push/vapid-key')
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data.publicKey) throw new Error('this polpo cannot send push notifications (' + (data.error || 'no key') + ')');
        return navigator.serviceWorker.ready.then(function (reg) {
          var rawKey = atob(data.publicKey.replace(/-/g, '+').replace(/_/g, '/'));
          var keyArray = new Uint8Array(rawKey.length);
          for (var i = 0; i < rawKey.length; i++) keyArray[i] = rawKey.charCodeAt(i);
          return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyArray });
        });
      })
      .then(function (subscription) {
        return authFetch('/api/push/subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(subscription.toJSON()),
        });
      })
      .then(function (r) {
        if (r && !r.ok) throw new Error('polpo refused the subscription (HTTP ' + r.status + ')');
        notificationsEnabled = true;
        localStorage.setItem('polpo_notifications', 'true');
        updateNotificationBell();
      })
      .catch(function (err) {
        // No push: notifications only while this page is open. Say so,
        // rather than look subscribed when nothing reaches the phone.
        notificationsEnabled = true;
        localStorage.setItem('polpo_notifications', 'true');
        updateNotificationBell();
        var why = !window.isSecureContext
          ? 'this page is not on https. Open polpo through its tunnel link (https) on this device'
          : (err && err.message) || 'the browser refused';
        alert('Notifications will show only while this page is open: push to this device did not work, because ' + why + '.');
      });
  }

  function unsubscribeFromPush() {
    navigator.serviceWorker.ready.then(function (reg) {
      return reg.pushManager.getSubscription();
    }).then(function (subscription) {
      if (subscription) {
        var endpoint = subscription.endpoint;
        return subscription.unsubscribe().then(function () {
          return authFetch('/api/push/unsubscribe', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ endpoint: endpoint }),
          });
        });
      }
    }).then(function () {
      notificationsEnabled = false;
      localStorage.setItem('polpo_notifications', 'false');
      updateNotificationBell();
    }).catch(function () {
      notificationsEnabled = false;
      localStorage.setItem('polpo_notifications', 'false');
      updateNotificationBell();
    });
  }

  var lastNotificationTarget = null;

  $btnNotifications.addEventListener('click', function () {
    // If there are pending approvals, cycle through them
    if (pendingApprovalCount > 0) {
      var approvalIds = [];
      instances.forEach(function (inst, id) {
        if (inst.pendingApproval) approvalIds.push(id);
      });
      if (approvalIds.length > 0) {
        var idx = lastNotificationTarget ? approvalIds.indexOf(lastNotificationTarget) : -1;
        var nextIdx = (idx + 1) % approvalIds.length;
        lastNotificationTarget = approvalIds[nextIdx];
        openDetail(lastNotificationTarget);
        return;
      }
    }

    if (!notificationsEnabled) {
      if (!('Notification' in window)) {
        alert('Notifications not supported in this browser.');
        return;
      }
      Notification.requestPermission().then(function (perm) {
        if (perm === 'granted') {
          if ('PushManager' in window && navigator.serviceWorker) {
            subscribeToPush();
          } else {
            notificationsEnabled = true;
            localStorage.setItem('polpo_notifications', 'true');
            updateNotificationBell();
          }
        }
      });
    } else {
      if ('PushManager' in window && navigator.serviceWorker) {
        unsubscribeFromPush();
      } else {
        notificationsEnabled = false;
        localStorage.setItem('polpo_notifications', 'false');
        updateNotificationBell();
      }
    }
  });

  updateNotificationBell();

  // ---- About Modal ----
  var $aboutModal = document.getElementById('about-modal');
  var $btnAbout = document.getElementById('btn-about');
  var $btnCloseAbout = document.getElementById('btn-close-about');

  function openAbout() {
    $aboutModal.classList.remove('hidden');
    void $aboutModal.offsetHeight;
    $aboutModal.classList.add('visible');
    document.body.style.overflow = 'hidden';
  }
  function closeAbout() {
    $aboutModal.classList.remove('visible');
    document.body.style.overflow = '';
    setTimeout(function () { $aboutModal.classList.add('hidden'); }, 300);
  }
  $btnAbout.addEventListener('click', openAbout);
  $btnCloseAbout.addEventListener('click', closeAbout);
  $aboutModal.addEventListener('click', function (e) {
    if (e.target === $aboutModal) closeAbout();
  });

  // ---- Wake Lock (keep screen on) ----
  var wakeLockSentinel = null;
  var wakeLockEnabled = localStorage.getItem('polpo_wakelock') === 'true';

  function acquireWakeLock() {
    if ('wakeLock' in navigator) {
      navigator.wakeLock.request('screen').then(function (sentinel) {
        wakeLockSentinel = sentinel;
        sentinel.addEventListener('release', function () {
          wakeLockSentinel = null;
        });
      }).catch(function () {});
    } else {
      // Fallback for browsers without Wake Lock API: use a tiny hidden video
      // that tricks the browser into thinking media is playing.
      if (!wakeLockFallbackVideo) {
        var v = document.createElement('video');
        v.setAttribute('playsinline', '');
        v.setAttribute('muted', '');
        v.setAttribute('loop', '');
        v.style.cssText = 'position:fixed;top:-1px;left:-1px;width:1px;height:1px;opacity:0.01';
        // Minimal silent MP4 (base64) — triggers media session without audio
        v.src = 'data:video/mp4;base64,AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAABltZGF0AAAA0wYF//+c3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE1NyByMjk4MCAtIEguMjY0L01QRUctNCBBVkMgY29kZWMAAAAIYXZjQwAAAAhhdmNDAAAACmNvbmZpZwAAAAhhdmNDAAAADGNvbGxlY3Rpb24=';
        document.body.appendChild(v);
        wakeLockFallbackVideo = v;
      }
      try { wakeLockFallbackVideo.play().catch(function () {}); } catch (e) {}
    }
  }

  function releaseWakeLock() {
    if (wakeLockSentinel) {
      wakeLockSentinel.release().catch(function () {});
      wakeLockSentinel = null;
    }
    if (wakeLockFallbackVideo) {
      wakeLockFallbackVideo.pause();
    }
  }

  var wakeLockFallbackVideo = null;

  function updateWakeLockButton() {
    if (wakeLockEnabled) {
      $btnWakeLock.classList.add('active');
      $btnWakeLock.title = 'Screen stays awake (tap to disable)';
    } else {
      $btnWakeLock.classList.remove('active');
      $btnWakeLock.title = 'Keep screen awake';
    }
  }

  $btnWakeLock.addEventListener('click', function () {
    wakeLockEnabled = !wakeLockEnabled;
    localStorage.setItem('polpo_wakelock', wakeLockEnabled ? 'true' : 'false');
    if (wakeLockEnabled) {
      acquireWakeLock();
    } else {
      releaseWakeLock();
    }
    updateWakeLockButton();
  });

  // Re-acquire wake lock when returning to foreground (OS releases it on background)
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && wakeLockEnabled) {
      acquireWakeLock();
    }
  });

  updateWakeLockButton();
  if (wakeLockEnabled) acquireWakeLock();

  // ---- Reconnect on wake / network change ----
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') {
      // Always force-reconnect when returning to foreground.
      // On mobile, the TCP connection is often dead after sleep/background
      // but readyState still shows OPEN (half-open socket).
      forceReconnect();
    }
  });

  window.addEventListener('online', function () {
    // Network restored (e.g. Wi-Fi reconnect, VPN toggle) — reconnect immediately
    forceReconnect();
  });

  // ---- Init ----
  showLoading($instanceList, 'Connecting...');
  connect();
  loadSessions();
  loadProfile();
  loadQrCodes();

  // Fetch version from /api/version (behind auth) and paint it in the header
  // bar + About modal. Refreshed on SW controller change so an in-place
  // polpo restart (mobile PWA left open across a release) updates the
  // display without requiring a hard reload from the user.
  //
  // `cache: 'no-store'` is belt-and-braces against future SW misbehaviour;
  // the SW lets /api pass through.
  function refreshVersion() {
    fetch('/api/version', { cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) throw new Error('version_http_' + r.status);
        return r.json();
      })
      .then(function (data) {
        if (data && data.version) {
          var versionText = 'v' + data.version;
          var barEl = document.getElementById('app-version');
          var aboutEl = document.getElementById('about-version');
          if (barEl) barEl.textContent = versionText;
          if (aboutEl) aboutEl.textContent = versionText;
        }
      })
      .catch(function (err) {
        // Swallow but log — a failure here doesn't break the dashboard,
        // just leaves the version bar empty. Console tells the operator
        // what happened when they're diagnosing.
        console.warn('[polpo] /api/version failed:', err && err.message);
      });
  }
  refreshVersion();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('controllerchange', refreshVersion);
  }
})();
