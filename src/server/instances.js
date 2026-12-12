const { v4: uuidv4 } = require('uuid');
const EventEmitter = require('events');

// Origin tags for instances that are Polpo's own machinery rather than
// work the user can see or act on. They are ordinary agents and stay
// addressable by id, but they are not sessions: listing them puts a
// phantom card in the dashboard sidebar, inflates the /health instance
// count, and offers the planner its own reasoning process as an arm it
// could assign work to.
const INTERNAL_SOURCES = new Set(['mind-reasoner']);

/**
 * True for instances that exist to run Polpo itself.
 * @param {object} inst
 * @returns {boolean}
 */
function isInternalInstance(inst) {
  return !!(inst && inst.source && INTERNAL_SOURCES.has(inst.source));
}

// Longest first prompt kept on an instance; the listings cap it further.
const MAX_FIRST_PROMPT_CHARS = 500;

/**
 * The text of a prompt the session's driver gave, or null. A session polpo
 * starts has no transcript to take its first prompt from, so it is the
 * first one it receives. Messages from other agents are not the driver's
 * prompt, nor is polpo's framing of them read back from the transcript.
 */
function firstPromptOf(m) {
  if (!m || m.role !== 'user' || typeof m.content !== 'string') return null;
  if (m.contentType && m.contentType !== 'text') return null;
  if (m.source === 'message') return null;
  if (m.content.indexOf('<<polpo-message ') !== -1) return null;
  const text = m.content.trim();
  if (!text) return null;
  return text.length > MAX_FIRST_PROMPT_CHARS ? text.slice(0, MAX_FIRST_PROMPT_CHARS) : text;
}

class InstanceManager extends EventEmitter {
  constructor() {
    super();
    // instanceId -> instance data
    this.instances = new Map();
  }

  register(info) {
    const id = info.id || uuidv4();
    const instance = {
      id,
      name: info.name || `Instance ${this.instances.size + 1}`,
      type: info.type || 'terminal', // 'terminal' | 'vscode'
      project: info.project || 'unknown',
      cwd: info.cwd || '',
      status: 'idle', // 'idle' | 'busy' | 'waiting' | 'paused' | 'disconnected'
      lastActivity: Date.now(),
      registeredAt: Date.now(),
      conversation: [],
      // Monotonic per-instance counter stamped on every addMessage().
      // Lets clients defeat duplicate-broadcast delivery (e.g. when a
      // stale WebSocket on the dashboard side hasn't fully closed yet
      // and so receives the same event on every still-open socket).
      // Seq is monotonic but NOT persisted across server restarts —
      // a restart wipes the instance, so the new instance id implies
      // a fresh counter.
      _msgSeq: 0,
      pendingApproval: null,
      autoApprove: false,
      agentSocket: null, // WebSocket back to the agent
      sessionId: info.sessionId || null,
      transcriptPath: info.transcriptPath || null,
      canReceivePrompts: info.canReceivePrompts !== undefined ? info.canReceivePrompts : true,
      firstPrompt: info.firstPrompt || null,
      // A label its creator gave it (a gateway task's title), shown
      // instead of the first prompt.
      title: info.title || null,
      agentType: info.agentType || 'claude',
      // Origin tag, e.g. 'gateway:openclaw', 'mind', or null for user-started.
      // Used by the dashboard to distinguish programmatic agents from manual ones.
      source: info.source || null,
    };
    this.instances.set(id, instance);
    this.emit('instance:registered', instance);
    return instance;
  }

  unregister(id) {
    const instance = this.instances.get(id);
    if (instance) {
      instance.status = 'disconnected';
      this.emit('instance:disconnected', instance);
      this.instances.delete(id);
    }
  }

  get(id) {
    return this.instances.get(id);
  }

  /**
   * Every instance a caller should see.
   *
   * Internal instances (see isInternalInstance) are excluded unless
   * `includeInternal` is set, so no listing surface has to remember to
   * filter them out individually.
   *
   * @param {{includeInternal?: boolean}} [opts]
   */
  getAll(opts) {
    const includeInternal = !!(opts && opts.includeInternal);
    return Array.from(this.instances.values())
      .filter((inst) => includeInternal || !isInternalInstance(inst))
      .map((inst) => ({
        id: inst.id,
        name: inst.name,
        type: inst.type,
        project: inst.project,
        cwd: inst.cwd,
        status: inst.status,
        lastActivity: inst.lastActivity,
        registeredAt: inst.registeredAt,
        conversationLength: inst.conversation.length,
        pendingApproval: inst.pendingApproval,
        autoApprove: inst.autoApprove,
        sessionId: inst.sessionId,
        canReceivePrompts: inst.canReceivePrompts,
        heldBy: inst.heldBy || null,
        permissionMode: inst.permissionMode || null,
        firstPrompt: inst.firstPrompt,
        title: inst.title || null,
        agentType: inst.agentType,
        source: inst.source,
      }));
  }

  /**
   * @param {string} id
   * @param {string} status
   * @param {{stopReason?: ?string}} [meta] - how the agent's turn ended,
   *   when it knows. Carried on the status event so a listener can tell
   *   an agent that finished ('end_turn') from one a guardrail stopped
   *   ('refusal'): both arrive as a plain 'idle' otherwise.
   * @param {?number} [meta.backgroundTasks] - background work the agent
   *   still has running. Above zero on an idle, the agent will continue
   *   on its own when that work finishes; a caller waiting for its final
   *   answer must not stop it yet.
   */
  updateStatus(id, status, meta) {
    const instance = this.instances.get(id);
    if (instance) {
      instance.status = status;
      instance.lastActivity = Date.now();
      const stopReason = meta && typeof meta.stopReason === 'string' ? meta.stopReason : null;
      if (status === 'idle') instance.lastStopReason = stopReason;
      const backgroundTasks = meta && Number.isInteger(meta.backgroundTasks) && meta.backgroundTasks >= 0
        ? meta.backgroundTasks
        : null;
      const event = { id, status };
      if (stopReason) event.stopReason = stopReason;
      if (backgroundTasks) event.backgroundTasks = backgroundTasks;
      this.emit('instance:status', event);
    }
  }

  addMessage(id, message) {
    const instance = this.instances.get(id);
    if (instance) {
      // Stamp every message with a monotonic per-instance sequence
      // number. This is what lets the dashboard drop duplicate
      // broadcasts: any (id, seq) pair is uniquely identifying, and
      // a client that has already processed seq N can safely ignore
      // any later arrival with seq <= N for the same id.
      instance._msgSeq = (instance._msgSeq || 0) + 1;
      const stamped = {
        ...message,
        seq: instance._msgSeq,
        timestamp: message && message.timestamp ? message.timestamp : Date.now(),
      };
      instance.conversation.push(stamped);
      instance.lastActivity = Date.now();
      if (!instance.firstPrompt) {
        const first = firstPromptOf(stamped);
        if (first) instance.firstPrompt = first;
      }
      // Keep only last 200 messages per instance to manage memory
      if (instance.conversation.length > 200) {
        instance.conversation = instance.conversation.slice(-200);
      }
      this.emit('instance:message', { id, message: stamped });
    }
  }

  /**
   * Change who may drive an instance.
   *
   * `canReceivePrompts` false puts it in watch-only mode: the dashboard
   * shows the takeover banner instead of the prompt box. `heldBy` names
   * who took it over ('dashboard', 'gateway:<client>'), or null.
   */
  /** Give an instance a label to show instead of its first prompt. */
  setTitle(id, title) {
    const instance = this.instances.get(id);
    if (!instance) return;
    instance.title = typeof title === 'string' && title ? title : null;
    this.emit('instance:title', { id, title: instance.title });
  }

  setControl(id, control) {
    const instance = this.instances.get(id);
    if (!instance || !control) return;
    if (typeof control.canReceivePrompts === 'boolean') {
      instance.canReceivePrompts = control.canReceivePrompts;
    }
    if (control.heldBy !== undefined) {
      instance.heldBy = typeof control.heldBy === 'string' ? control.heldBy : null;
    }
    if (control.permissionMode !== undefined) {
      instance.permissionMode = typeof control.permissionMode === 'string' ? control.permissionMode : null;
    }
    this.emit('instance:control', {
      id,
      canReceivePrompts: instance.canReceivePrompts !== false,
      heldBy: instance.heldBy || null,
      permissionMode: instance.permissionMode || null,
    });
  }

  getConversation(id, limit = 50) {
    const instance = this.instances.get(id);
    if (!instance) return [];
    return instance.conversation.slice(-limit);
  }

  setPendingApproval(id, approval) {
    const instance = this.instances.get(id);
    if (instance) {
      instance.pendingApproval = approval;
      instance.status = 'waiting';
      instance.lastActivity = Date.now();
      this.emit('instance:approval', { id, approval });
    }
  }

  clearPendingApproval(id) {
    const instance = this.instances.get(id);
    if (instance) {
      instance.pendingApproval = null;
      if (instance.status === 'waiting') {
        instance.status = 'busy';
      }
      instance.lastActivity = Date.now();
      this.emit('instance:approval', { id, approval: null });
    }
  }

  setAutoApprove(id, value) {
    const instance = this.instances.get(id);
    if (instance) {
      instance.autoApprove = !!value;
      instance.lastActivity = Date.now();
      this.emit('instance:autoApprove', { id, autoApprove: instance.autoApprove });
    }
  }

  setSessionInfo(id, sessionId, transcriptPath) {
    const instance = this.instances.get(id);
    if (instance) {
      instance.sessionId = sessionId;
      // Keep a path we already know. polpo's claude agent reports its
      // session without one, which used to wipe the path a takeover had
      // carried over and left the session unwatched.
      if (transcriptPath) instance.transcriptPath = transcriptPath;
      instance.lastActivity = Date.now();
      this.emit('instance:session_info', { id, sessionId, transcriptPath: instance.transcriptPath || transcriptPath });
    }
  }

  setAgentSocket(id, socket) {
    const instance = this.instances.get(id);
    if (instance) {
      instance.agentSocket = socket;
    }
  }

  sendToAgent(id, message) {
    const instance = this.instances.get(id);
    if (instance && instance.agentSocket && instance.agentSocket.readyState === 1) {
      instance.agentSocket.send(JSON.stringify(message));
      return true;
    }
    return false;
  }
}

// Attached rather than exported separately so the module keeps its
// single-class export shape and every existing require stays valid.
InstanceManager.isInternalInstance = isInternalInstance;
InstanceManager.INTERNAL_SOURCES = INTERNAL_SOURCES;

module.exports = InstanceManager;
