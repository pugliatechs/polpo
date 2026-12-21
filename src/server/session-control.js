/**
 * Session control: reading live coding sessions and deciding who may
 * drive them.
 *
 * One module, so the dashboard, the dashboard WebSocket and the gateway
 * apply the same rules. The read side lives here; see the takeover and
 * prompt helpers for the write side.
 *
 * The rule polpo enforces is one writer at a time. While a session's
 * agent is busy, polpo only reads it. Once it is idle, polpo may take it
 * over and continue the same session. A session polpo holds is handed
 * back as soon as someone else (VSCode, a terminal) writes to it again.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { redact, redactSecrets } = require('./redact');

// A single message can be large (a tool result, a whole file the agent
// read). The conversation API caps each one so a poll stays small.
const MAX_MESSAGE_CHARS = 20000;
const DEFAULT_CONVERSATION_LIMIT = 50;
const MAX_CONVERSATION_LIMIT = 200;
const MAX_APPROVAL_INPUT_CHARS = 2000;
// AskUserQuestion asks a handful at most; this only bounds a malformed call.
const MAX_QUESTIONS = 20;

// Instance ids are UUIDs minted by the instance manager; anything else is
// rejected before it reaches a lookup.
const INSTANCE_ID_RE = /^[A-Za-z0-9-]{1,64}$/;

// Every Claude transcript entry records which program wrote it in an
// `entrypoint` field: 'claude-vscode' for the VSCode extension, 'cli' for
// a terminal, and 'sdk-cli' for claude driven over stream-json, which is
// how polpo runs it. Desk-to-phone handoffs show up in real transcripts
// as alternating claude-vscode and sdk-cli runs.
const POLPO_WRITERS = new Set(['sdk-cli']);

// How much of a transcript's end the handback check reads. Entries can be
// large (a tool result with a whole file), so this is bytes, not lines.
const TRANSCRIPT_TAIL_BYTES = 512 * 1024;

const GEMINI_TMP_DIR = path.join(os.homedir(), '.gemini', 'tmp');

// A turn that has not written anything for this long is treated as
// interrupted rather than in progress (closing VSCode mid-turn never
// writes an end_turn). The cost: one silent tool call running longer than
// this would look idle. POLPO_SESSION_STALE_MS overrides it.
const DEFAULT_STALE_MS = 10 * 60 * 1000;

// Claude permission modes a takeover may carry over from the session.
// Never bypassPermissions: it would also skip polpo's own approval
// prompt. 'default' (or 'manual') needs no flag.
const INHERITABLE_PERMISSION_MODES = new Set(['acceptEdits', 'auto', 'plan', 'dontAsk']);
// What a caller may choose for a session it drives, among the modes the
// host allows: one of the above, or 'default' for none, which sends every
// approval to polpo.
const CHOOSABLE_PERMISSION_MODES = new Set(['default', ...INHERITABLE_PERMISSION_MODES]);

// Assistant stop reasons that end a turn.
const TURN_ENDED = new Set(['end_turn', 'refusal', 'max_tokens', 'stop_sequence']);

function capText(text, max) {
  const s = typeof text === 'string' ? text : (text == null ? '' : String(text));
  return s.length > max ? { text: s.slice(0, max), truncated: true } : { text: s, truncated: false };
}

/**
 * Where an instance came from.
 *
 *   discovered  polpo found its transcript and only watches it (VSCode,
 *               a terminal, another tool); it cannot be prompted until
 *               taken over
 *   polpo       started or taken over from the dashboard or the phone
 *   gateway     a /v1/tasks run
 *   mind        the Alien Mind itself
 *   mind-arm    an arm the mind dispatched
 */
function originOf(inst) {
  if (!inst) return null;
  if (inst.agentType === 'mind') return 'mind';
  const src = typeof inst.source === 'string' ? inst.source : '';
  if (src.indexOf('mind:') === 0) return 'mind-arm';
  if (src.indexOf('gateway:') === 0) return 'gateway';
  if (inst.canReceivePrompts === false) return 'discovered';
  return 'polpo';
}

/**
 * The approval an agent is waiting on, without dumping whatever large
 * input the tool was called with (a Write tool's input is a whole file).
 */
function describeApproval(approval) {
  if (!approval || typeof approval !== 'object') return null;
  let input = null;
  if (approval.input !== undefined) {
    const raw = typeof approval.input === 'string' ? approval.input : JSON.stringify(approval.input);
    // Redacted before capping, so a cap cannot split a secret into a
    // fragment too short to recognise.
    input = capText(redact(raw), MAX_APPROVAL_INPUT_CHARS).text;
  }
  return {
    // Which tool call this is: an answer through the gateway names it, so
    // it cannot land on a newer approval the user was never shown.
    toolUseId: typeof approval.toolUseId === 'string' ? approval.toolUseId : null,
    approvalType: typeof approval.approvalType === 'string' ? approval.approvalType : 'tool',
    tool: typeof approval.tool === 'string' ? approval.tool : null,
    description: typeof approval.description === 'string' ? capText(redact(approval.description), 1000).text : null,
    // The whole command, or the plan for a plan review.
    command: typeof approval.command === 'string' && approval.command
      ? capText(redact(approval.command), MAX_MESSAGE_CHARS).text
      : null,
    questions: describeQuestions(approval.questions),
    input: input,
    browserPlan: describeBrowserPlan(approval.browserPlan),
  };
}

/**
 * A browser plan waiting on the user (approvalType 'browser_plan'). Its
 * screenshot is fetched separately, from
 * GET /v1/instances/:id/approval/screenshot.
 */
function describeBrowserPlan(plan) {
  if (!plan || typeof plan !== 'object') return null;
  const text = (v, max) => (typeof v === 'string' ? capText(redact(v), max).text : null);
  return {
    site: typeof plan.site === 'string' ? plan.site : null,
    minutes: Number.isInteger(plan.minutes) ? plan.minutes : null,
    purpose: text(plan.purpose, 500),
    steps: Array.isArray(plan.steps) ? plan.steps.slice(0, 20).map((st) => text(st, 300)) : [],
    screenshot: plan.screenshot === true,
  };
}

/** AskUserQuestion's questions, as text a caller can put to the user. */
function describeQuestions(questions) {
  if (!Array.isArray(questions) || !questions.length) return null;
  const text = (v, max) => (typeof v === 'string' ? capText(redact(v), max).text : null);
  return questions.slice(0, MAX_QUESTIONS).map((q) => ({
    question: text(q && q.question, 1000),
    header: text(q && q.header, 100),
    multiSelect: !!(q && q.multiSelect),
    options: Array.isArray(q && q.options)
      ? q.options.slice(0, MAX_QUESTIONS).map((o) => ({ label: text(o && o.label, 200), description: text(o && o.description, 500) }))
      : [],
  }));
}

/**
 * A live instance as an external caller sees it.
 * @param {object} inst - raw instance from the instance manager
 */
function describeInstance(inst) {
  if (!inst) return null;
  const conversation = Array.isArray(inst.conversation) ? inst.conversation : [];
  const last = conversation.length ? conversation[conversation.length - 1] : null;
  return {
    instanceId: inst.id,
    sessionId: inst.sessionId || null,
    agentType: inst.agentType || null,
    origin: originOf(inst),
    source: inst.source || null,
    project: inst.project || null,
    cwd: inst.cwd || null,
    status: inst.status || null,
    canReceivePrompts: inst.canReceivePrompts !== false,
    // Who took it over ('dashboard', 'gateway:<client>'), or null when
    // nobody holds it through polpo.
    heldBy: inst.heldBy || null,
    // Claude's permission mode while polpo drives it ('auto', ...), or
    // null when every approval goes to the dashboard.
    permissionMode: inst.permissionMode || null,
    pendingApproval: describeApproval(inst.pendingApproval),
    firstPrompt: inst.firstPrompt ? capText(redact(inst.firstPrompt), 200).text : null,
    title: inst.title || null,
    lastActivity: inst.lastActivity || null,
    lastSeq: last && typeof last.seq === 'number' ? last.seq : 0,
  };
}

function serializeMessage(m) {
  const clean = redactSecrets(typeof m.content === 'string' ? m.content : JSON.stringify(m.content));
  const content = capText(clean.text, MAX_MESSAGE_CHARS);
  const out = {
    seq: typeof m.seq === 'number' ? m.seq : null,
    role: m.role || null,
    contentType: m.contentType || 'text',
    content: content.text,
    timestamp: m.timestamp || null,
  };
  if (content.truncated) out.truncated = true;
  if (clean.redacted) out.redacted = true;
  if (m.source) out.source = m.source;
  // A message from another agent: whose it was (session-messages.js).
  if (m.source === 'message') {
    if (typeof m.from === 'string') out.from = m.from;
    if (typeof m.for === 'string') out.for = m.for;
    if (typeof m.messageId === 'string') out.messageId = m.messageId;
  }
  if (m.toolUseId) out.toolUseId = m.toolUseId;
  if (m.isError) out.isError = true;
  if (Array.isArray(m.attachments) && m.attachments.length) {
    out.attachments = m.attachments.map((a) => ({ filename: a && a.filename ? String(a.filename) : null }));
  }
  return out;
}

/**
 * Messages newer than `since`, for polling. polpo keeps the last 200
 * messages per instance; `gap` says the caller fell further behind than
 * that and some messages are no longer available here.
 *
 * @param {object} inst - raw instance
 * @param {number} since - last seq the caller has seen (0 for everything kept)
 * @param {number} [limit]
 */
function conversationSince(inst, since, limit) {
  const max = Math.min(Math.max(1, limit || DEFAULT_CONVERSATION_LIMIT), MAX_CONVERSATION_LIMIT);
  const all = Array.isArray(inst.conversation) ? inst.conversation : [];
  const newer = all.filter((m) => typeof m.seq === 'number' && m.seq > since);
  const page = newer.slice(0, max);
  const firstKept = all.length && typeof all[0].seq === 'number' ? all[0].seq : null;
  return {
    instanceId: inst.id,
    status: inst.status || null,
    messages: page.map(serializeMessage),
    lastSeq: page.length ? page[page.length - 1].seq : since,
    hasMore: newer.length > page.length,
    gap: since > 0 && firstKept !== null && firstKept > since + 1,
  };
}

// ---------------------------------------------------------------------
// Write side: who may drive a session
// ---------------------------------------------------------------------

/**
 * Parsed entries from the end of a JSONL transcript, oldest first. Reads
 * at most `maxBytes` from the end and drops the first, possibly partial,
 * line when it did not start at the beginning of the file.
 *
 * @returns {Array<object>} [] when the file is missing or unreadable
 */
function readTranscriptTail(filePath, maxBytes) {
  const limit = maxBytes || TRANSCRIPT_TAIL_BYTES;
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - limit);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    const out = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch { /* partial or malformed */ }
    }
    return out;
  } catch {
    return [];
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

/**
 * Parsed entries in the complete lines of a JSONL transcript from byte
 * `start` to its end. With `align`, the first line is dropped unless
 * `start` is 0, as it may begin mid-line.
 *
 * @returns {?{entries: Array<object>, next: number}} `next` is where the
 *   last complete line ends; null when the file is unreadable or shorter
 *   than `start`
 */
function readTranscriptFrom(filePath, start, align) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = fs.fstatSync(fd).size;
    if (size < start) return null;
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lastNl = buf.lastIndexOf(0x0a);
    if (lastNl < 0) return { entries: [], next: start };
    const lines = buf.subarray(0, lastNl).toString('utf8').split('\n');
    if (align && start > 0) lines.shift();
    const entries = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try { entries.push(JSON.parse(line)); } catch { /* malformed */ }
    }
    return { entries, next: start + lastNl + 1 };
  } catch {
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

// How far back polpo looks for a desk session's last prompt when it has
// none on record: only prompts carry the permission mode, and a turn with
// large tool output pushes the last one far from the end.
const DESK_MODE_SCAN_BYTES = [TRANSCRIPT_TAIL_BYTES, 4 * 1024 * 1024, 16 * 1024 * 1024];
const MAX_DESK_MODE_RECORDS = 500;

/**
 * The permission mode a desk session's transcript last recorded on a
 * prompt (lastDeskPermissionMode), kept in `records` per path so that
 * later calls read only what was appended since.
 *
 * @param {string} filePath
 * @param {Map<string, {next: number, mode: ?string}>} records
 * @returns {?string} null when none is found within the scan limit
 */
function deskPermissionModeIn(filePath, records) {
  let size;
  try { size = fs.statSync(filePath).size; } catch { records.delete(filePath); return null; }
  const known = records.get(filePath);
  if (known && size - known.next <= DESK_MODE_SCAN_BYTES[DESK_MODE_SCAN_BYTES.length - 1]) {
    const read = readTranscriptFrom(filePath, known.next, false);
    if (read) {
      const mode = lastDeskPermissionMode(read.entries);
      if (mode) known.mode = mode;
      known.next = read.next;
      return known.mode;
    }
  }
  records.delete(filePath);
  let found = null;
  for (const limit of DESK_MODE_SCAN_BYTES) {
    const read = readTranscriptFrom(filePath, Math.max(0, size - limit), true);
    if (!read) return null;
    found = { next: read.next, mode: lastDeskPermissionMode(read.entries) };
    if (found.mode || size <= limit) break;
  }
  if (records.size >= MAX_DESK_MODE_RECORDS) records.delete(records.keys().next().value);
  records.set(filePath, found);
  return found.mode;
}

/** A turn in the main conversation, as opposed to metadata or a subagent. */
function isConversational(entry) {
  return !!entry && (entry.type === 'user' || entry.type === 'assistant') && !entry.isSidechain;
}

/** uuid of the newest conversational entry, or null. */
function lastConversationalUuid(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (isConversational(entries[i]) && entries[i].uuid) return entries[i].uuid;
  }
  return null;
}

/**
 * Whether anyone other than polpo has written a conversational entry
 * after `baselineUuid` (or at all, when there is no baseline).
 *
 * The baseline is the transcript's newest entry when polpo took the
 * session over. Entries after it written by polpo's own process are its
 * turns; any other writer means the session was picked up again
 * elsewhere, typically VSCode after a window reload.
 *
 * @returns {?{writer: string}} the foreign writer, or null
 */
function foreignWriterSince(entries, baselineUuid) {
  let from = 0;
  if (baselineUuid) {
    const at = entries.findIndex((e) => e && e.uuid === baselineUuid);
    // Not in the window: polpo has written so much since that the
    // baseline scrolled out, so everything in the window is newer.
    from = at === -1 ? 0 : at + 1;
  }
  for (let i = from; i < entries.length; i++) {
    const e = entries[i];
    if (!isConversational(e)) continue;
    const writer = typeof e.entrypoint === 'string' ? e.entrypoint : null;
    if (writer && !POLPO_WRITERS.has(writer)) return { writer };
  }
  return null;
}

/**
 * The permission mode the session was last used with outside polpo
 * (VSCode, a terminal), as recorded on its prompts. Only a mode from
 * INHERITABLE_PERMISSION_MODES is returned; anything else means polpo
 * asks for every approval, as before.
 *
 * @returns {?string}
 */
function sessionPermissionMode(entries) {
  const mode = lastDeskPermissionMode(entries);
  return mode && INHERITABLE_PERMISSION_MODES.has(mode) ? mode : null;
}

/**
 * The permission mode the session was last used with outside polpo, as
 * recorded on its prompts, whatever it is ('bypassPermissions' included),
 * or null when none is recorded.
 *
 * @returns {?string}
 */
function lastDeskPermissionMode(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (!e || e.type !== 'user' || e.isSidechain) continue;
    if (POLPO_WRITERS.has(e.entrypoint)) continue;
    if (typeof e.permissionMode !== 'string') continue;
    return e.permissionMode;
  }
  return null;
}

/**
 * The permission mode polpo last drove the session in, as recorded on the
 * prompts it sent (Claude writes the mode on a prompt it was given one
 * for), or null. Only consulted when the session was never used at the
 * desk: see _permissionModeFor.
 *
 * @returns {?string}
 */
function lastPolpoPermissionMode(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (!e || e.type !== 'user' || e.isSidechain) continue;
    if (!POLPO_WRITERS.has(e.entrypoint)) continue;
    if (typeof e.permissionMode !== 'string') continue;
    return e.permissionMode;
  }
  return null;
}

/**
 * Parse POLPO_GATEWAY_ALLOWED_PERMISSION_MODES: the permission modes a
 * gateway caller may choose for a session it drives. Throws on bypass and
 * on anything unknown, so a typo cannot widen it silently.
 * @returns {Set<string>} empty when the host allows none
 */
function parseAllowedPermissionModes(value) {
  const out = new Set();
  if (value === undefined || value === null || String(value).trim() === '') return out;
  for (const raw of String(value).split(',')) {
    const m = raw.trim();
    if (!m) continue;
    if (m === 'bypassPermissions' || m === 'bypass') {
      throw new Error('POLPO_GATEWAY_ALLOWED_PERMISSION_MODES: "' + m + '" is never allowed: '
        + "it would also skip polpo's own approvals");
    }
    if (!CHOOSABLE_PERMISSION_MODES.has(m)) {
      throw new Error('POLPO_GATEWAY_ALLOWED_PERMISSION_MODES: unknown permission mode "' + m + '"; use '
        + [...CHOOSABLE_PERMISSION_MODES].join(', '));
    }
    out.add(m);
  }
  return out;
}

/**
 * The mode to run in when a caller chose one: null for 'default'.
 * @returns {{ok: true, mode: ?string} | {ok: false, error: string, message: string}}
 */
function isolatedAutoRefusal() {
  return fail('isolated_auto_mode', 'A campaign session cannot run in auto mode: auto approves on its own '
    + 'what polpo would ask you about. Use default or acceptEdits.');
}

function chosenMode(mode) {
  if (!CHOOSABLE_PERMISSION_MODES.has(mode)) {
    return fail('invalid_permission_mode', 'permissionMode must be one of: ' + [...CHOOSABLE_PERMISSION_MODES].join(', ') + '.');
  }
  return { ok: true, mode: mode === 'default' ? null : mode };
}

// How long start() waits for a new agent's connection to polpo.
const CONNECT_WAIT_MS = 5000;

function staleMs() {
  const n = Number(process.env.POLPO_SESSION_STALE_MS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_STALE_MS;
}

/**
 * Whether a Claude session is mid-turn, read from its transcript.
 *
 * The same rule the transcript watcher uses (a turn has ended when the
 * last main-conversation entry is an assistant message that ended it),
 * plus the stale escape for interrupted turns. Used instead of the
 * instance's status where that can be wrong: a session discovered just
 * after its last turn used to stay "busy" until you typed again, because
 * the watcher only sees what is written after it starts.
 *
 * @param {Array<object>} entries - transcript tail, oldest first
 * @param {object} [opts] - { now, staleMs }
 * @returns {{state: 'idle'|'busy'|'unknown', reason: string}}
 */
function transcriptActivity(entries, opts) {
  const o = opts || {};
  const now = o.now || Date.now();
  const stale = o.staleMs || staleMs();
  let last = null;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (isConversational(entries[i])) { last = entries[i]; break; }
  }
  if (!last) return { state: 'unknown', reason: 'no_turns' };
  const stop = last.type === 'assistant' && last.message ? last.message.stop_reason : null;
  if (stop && TURN_ENDED.has(stop)) return { state: 'idle', reason: 'turn_ended' };
  const at = Date.parse(last.timestamp || '');
  if (Number.isFinite(at) && now - at > stale) return { state: 'idle', reason: 'stale' };
  return { state: 'busy', reason: 'in_progress' };
}

/** Human name for a transcript writer, for messages shown to the user. */
function writerLabel(writer) {
  if (writer === 'claude-vscode') return 'VSCode';
  if (writer === 'cli') return 'a terminal';
  return 'another program';
}

/**
 * Gemini resumes by the session id inside its JSON transcript, which can
 * differ from the filename-derived id polpo lists.
 */
function resolveGeminiSessionId(sessionId, transcriptPath) {
  if (transcriptPath && transcriptPath.endsWith('.json')) {
    try {
      const data = JSON.parse(fs.readFileSync(transcriptPath, 'utf8'));
      if (data.sessionId) return data.sessionId;
    } catch {}
  }
  try {
    const slugDirs = fs.readdirSync(GEMINI_TMP_DIR, { withFileTypes: true })
      .filter(d => d.isDirectory()).map(d => d.name);
    for (const slug of slugDirs) {
      const candidate = path.join(GEMINI_TMP_DIR, slug, 'chats', `session-${sessionId}.json`);
      if (fs.existsSync(candidate)) {
        const data = JSON.parse(fs.readFileSync(candidate, 'utf8'));
        if (data.sessionId) return data.sessionId;
      }
    }
  } catch {}
  return sessionId;
}

function isUsableDir(p) {
  if (!p || typeof p !== 'string' || !path.isAbsolute(p)) return false;
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function fail(error, message, extra) {
  return Object.assign({ ok: false, error, message }, extra || {});
}

/**
 * Drives sessions on behalf of the dashboard, the phone and the gateway,
 * under one rule: one writer at a time.
 *
 *   - a session whose agent is busy can only be read
 *   - an idle session can be taken over and continued (same session id)
 *   - a session polpo drives is handed back as soon as someone else writes
 *     to its transcript, e.g. VSCode after you reload the window
 *
 * A single instance is shared by every entry point, so that a takeover
 * made from the phone is respected by a prompt sent through the gateway.
 */
class SessionController {
  /**
   * @param {object} opts
   * @param {object} opts.instanceManager
   * @param {object} [opts.outboxManager]
   * @param {function} [opts.getAuthState]
   * @param {number} [opts.hubPort] - polpo's port, for agents to dial back
   * @param {function} [opts.createAgent] - injectable for tests
   * @param {object} [opts.sessions] - injectable sessions module, for tests
   * @param {object} [opts.browserGuard] - BrowserGuard, when the gateway
   *   may open browser sessions
   */
  constructor(opts) {
    this.instanceManager = opts.instanceManager;
    this.outboxManager = opts.outboxManager || null;
    this.getAuthState = opts.getAuthState || null;
    this.hubPort = opts.hubPort || null;
    this._createAgent = opts.createAgent || null;
    this._sessions = opts.sessions || null;
    this.browserGuard = opts.browserGuard || null;
    // A session that ends takes its browser state and grants with it.
    if (this.browserGuard && this.instanceManager && typeof this.instanceManager.on === 'function') {
      this.instanceManager.on('instance:disconnected', (inst) => this.browserGuard.forget(inst.id));
    }
    // sessionId (or instanceId, for brand-new sessions) -> agent object.
    // Formerly a map private to the dashboard API router.
    this.agents = new Map();
    // instanceId -> { baselineUuid, heldBy }
    this.held = new Map();
    // transcript path -> the permission mode its last desk prompt recorded
    this._deskModes = new Map();
    // Instances whose transcript polpo has been asked to watch.
    this._watched = new Set();
  }

  _createAgentFn() {
    return this._createAgent || require('../agent/agent-factory').createAgent;
  }

  _sessionsModule() {
    return this._sessions || require('./sessions');
  }

  _serverUrl(serverUrl) {
    return serverUrl || ('ws://127.0.0.1:' + (this.hubPort || 7890));
  }

  _authToken() {
    const authState = typeof this.getAuthState === 'function' ? this.getAuthState() : null;
    return authState && authState.enabled ? authState.token : undefined;
  }

  /** Transcript path for an instance, looked up by session id if needed. */
  transcriptPathFor(inst) {
    if (!inst) return null;
    if (inst.transcriptPath) return inst.transcriptPath;
    const sessions = this._sessionsModule();
    if (inst.sessionId && typeof sessions.findSessionFile === 'function') {
      try { return sessions.findSessionFile(inst.sessionId) || null; } catch { return null; }
    }
    return null;
  }

  /** The mode a session polpo only watches was last used with at the desk. */
  deskPermissionMode(inst) {
    const p = this.transcriptPathFor(inst);
    if (!p) return null;
    return deskPermissionModeIn(p, this._deskModes);
  }

  /**
   * Is the session mid-turn? For a Claude session the transcript decides,
   * and a stale status is corrected on the way. An approval polpo itself
   * is waiting on always counts as busy.
   */
  _busy(inst) {
    if (inst.status === 'waiting') return true;
    if (this._guarded(inst)) {
      const p = this.transcriptPathFor(inst);
      if (p) {
        const activity = transcriptActivity(readTranscriptTail(p));
        if (activity.state === 'idle') {
          if (inst.status === 'busy') this.instanceManager.updateStatus(inst.id, 'idle');
          return false;
        }
        if (activity.state === 'busy') return true;
      }
    }
    return inst.status === 'busy';
  }

  /**
   * The permission mode to drive a session in: the one it was last used
   * with outside polpo, when the caller may carry it over; otherwise none,
   * and every approval goes to the dashboard.
   *
   * `polpoModes` (the gateway passes the modes its host lets a caller
   * choose) covers a session that was only ever driven by polpo, say one a
   * gateway caller started in 'auto': with no desk mode recorded at all, it
   * continues in the mode polpo last drove it in, if that mode is one of
   * them. Not a raise: it is the mode the session already ran in, and one
   * the caller could have asked for. A desk mode, even one that is not
   * carried over (bypassPermissions), always decides instead.
   *
   * @param {?string} transcriptPath
   * @param {boolean} inherit
   * @param {Set<string>} [polpoModes]
   */
  _permissionModeFor(transcriptPath, inherit, polpoModes) {
    if (!inherit || !transcriptPath) return null;
    const entries = readTranscriptTail(transcriptPath);
    if (lastDeskPermissionMode(entries) !== null) return sessionPermissionMode(entries);
    if (!(polpoModes instanceof Set) || !polpoModes.size) return null;
    const mode = lastPolpoPermissionMode(entries);
    return mode && INHERITABLE_PERMISSION_MODES.has(mode) && polpoModes.has(mode) ? mode : null;
  }

  /** Point a running agent at a new permission mode, if it has one. */
  _applyPermissionMode(agent, mode) {
    if (agent && typeof agent.setClaudePermissionMode === 'function') agent.setClaudePermissionMode(mode);
  }

  /**
   * Whether a running agent loads the operator's settings files: the new
   * holder decides, as with the permission mode (a campaign never does).
   */
  _applyIsolation(agent, on) {
    if (agent && typeof agent.setIsolateSettings === 'function') agent.setIsolateSettings(on === true);
  }

  /**
   * The mode an isolated session (a campaign's) runs in. Never auto: it
   * approves on its own most of what polpo would otherwise ask you about,
   * which is what isolation is there to prevent. A mode the caller chose
   * is refused; one carried over from the desk falls back to default.
   * @returns {{ok: true, mode: ?string, dropped: ?string} | {ok: false}}
   */
  _isolatedMode(mode, o) {
    if (o.isolateSettings !== true || mode !== 'auto') return { ok: true, mode, dropped: null };
    if (o.permissionMode !== undefined) return isolatedAutoRefusal();
    return { ok: true, mode: null, dropped: 'auto' };
  }

  /** Tell the conversation that the desk's auto mode was not carried over. */
  _noteDroppedMode(instanceId, dropped) {
    if (!dropped) return;
    this.instanceManager.addMessage(instanceId, {
      role: 'system',
      content: 'This session ran in ' + dropped + ' mode at the desk. A campaign does not: it runs in default mode, '
        + 'so what the agent does comes to you for approval.',
      source: 'polpo',
    });
  }

  /** Whether the handback check applies: a Claude JSONL transcript. */
  _guarded(inst) {
    return !!inst && (!inst.agentType || inst.agentType === 'claude');
  }

  /** The live agent object for an instance's session, or null. */
  agentFor(inst) {
    if (!inst) return null;
    const agent = (inst.sessionId && this.agents.get(inst.sessionId)) || this.agents.get(inst.id) || null;
    if (!agent || agent.instanceId !== inst.id) return null;
    return agent;
  }

  _agentAlive(agent) {
    return !!(agent && this.instanceManager.get(agent.instanceId) && agent.ws && agent.ws.readyState === 1);
  }

  /** Mark an instance as driven by polpo, recording the takeover point. */
  _hold(instanceId, heldBy, permissionMode) {
    const inst = this.instanceManager.get(instanceId);
    if (!inst) return;
    let baselineUuid = null;
    if (this._guarded(inst)) {
      const p = this.transcriptPathFor(inst);
      if (p) {
        baselineUuid = lastConversationalUuid(readTranscriptTail(p));
        // Watch the transcript, as polpo does for sessions it only
        // observes. Status and messages then reflect whoever writes it,
        // polpo or VSCode, so "busy" stays true while VSCode works and
        // the session is really monitored after a handback. The watcher
        // starts at the end of the file, so history is not duplicated.
        if (inst.transcriptPath !== p || !this._watched.has(instanceId)) {
          this._watched.add(instanceId);
          this.instanceManager.setSessionInfo(instanceId, inst.sessionId, p);
        }
      }
    }
    this.held.set(instanceId, { baselineUuid, heldBy: heldBy || 'polpo' });
    this.instanceManager.setControl(instanceId, {
      canReceivePrompts: true,
      heldBy: heldBy || 'polpo',
      permissionMode: permissionMode || null,
    });
  }

  /**
   * Has someone else written to this session since polpo took it?
   * @returns {?{writer: string}}
   */
  checkHandback(inst) {
    if (!this._guarded(inst)) return null;
    const p = this.transcriptPathFor(inst);
    if (!p) return null;
    const rec = this.held.get(inst.id);
    return foreignWriterSince(readTranscriptTail(p), rec ? rec.baselineUuid : null);
  }

  /**
   * Stop driving a session and go back to watching it.
   *
   * Only the agent's claude process is stopped. Its in-memory state is
   * now stale, and the next takeover resumes from the transcript, which
   * includes whatever happened elsewhere. The instance and its transcript
   * watcher stay, so the session keeps one card in the dashboard.
   */
  release(instanceId, writer) {
    const inst = this.instanceManager.get(instanceId);
    if (!inst) return false;
    this.held.delete(instanceId);
    // Nobody drives it now: no browser grant outlives that.
    if (this.browserGuard) this.browserGuard.revokeGrants(instanceId);
    const agent = this.agentFor(inst);
    if (agent && typeof agent.releaseProcess === 'function') {
      try { agent.releaseProcess(); } catch {}
    }
    this.instanceManager.setControl(instanceId, { canReceivePrompts: false, heldBy: null, permissionMode: null });
    this.instanceManager.addMessage(instanceId, {
      role: 'system',
      content: 'This session was picked up again in ' + writerLabel(writer) +
        '. polpo stopped driving it and is now only watching. Take it over again once it is idle.',
      source: 'polpo',
    });
    return true;
  }

  /**
   * Send a prompt into a session.
   *
   * @param {string} instanceId
   * @param {string} text
   * @param {object} [opts]
   * @param {string} [opts.source] - who sent it: 'mobile', 'gateway:<client>'
   * @param {Array} [opts.attachments]
   * @param {string} [opts.clientMsgId] - the dashboard's optimistic-render id
   * @param {boolean} [opts.requireDelivery] - fail when no agent socket took
   *   it. The dashboard WebSocket path leaves this off, because the mind's
   *   chat has no agent socket and is driven by the message being logged.
   * @param {Array<object>} [opts.log] - what the conversation records in
   *   place of `text`: the messages of other agents, each on its own, while
   *   the agent gets them framed as one prompt.
   * @returns {{ok: true, queued: boolean} | {ok: false, error: string, message: string}}
   */
  sendPrompt(instanceId, text, opts) {
    const o = opts || {};
    const inst = this.instanceManager.get(instanceId);
    if (!inst) return fail('instance_not_found', 'No such session.');

    if (inst.canReceivePrompts !== false && this._guarded(inst) && this.agentFor(inst)) {
      const foreign = this.checkHandback(inst);
      if (foreign) {
        this.release(instanceId, foreign.writer);
        return fail('session_resumed_elsewhere',
          'This session was picked up again in ' + writerLabel(foreign.writer) +
          '. polpo stopped driving it; take it over again once it is idle.',
          { writer: foreign.writer });
      }
    }

    const promptText = this.outboxManager ? this.outboxManager.injectDirective(instanceId, text) : text;
    const sent = this.instanceManager.sendToAgent(instanceId, {
      type: 'prompt',
      text: promptText,
      attachments: o.attachments || [],
    });
    if (!sent && o.requireDelivery) {
      return fail('agent_not_connected', 'The agent for this session is not connected.');
    }
    if (Array.isArray(o.log)) {
      for (const entry of o.log) this.instanceManager.addMessage(instanceId, entry);
    } else {
      this.instanceManager.addMessage(instanceId, {
        role: 'user',
        content: text,
        source: o.source || 'mobile',
        attachments: o.attachments || [],
        clientMsgId: typeof o.clientMsgId === 'string' ? o.clientMsgId : undefined,
      });
    }
    return { ok: true, queued: inst.status === 'busy' };
  }

  /**
   * Change the permission mode of a session polpo drives. The running
   * Claude process keeps the mode it started with, so it is let go and
   * the next prompt starts one in the new mode: the change applies from
   * the next turn. Refused while the agent works or waits for an approval.
   *
   * @param {string} instanceId
   * @param {string} mode - 'auto', 'default', ...; the caller checks it is allowed
   * @param {object} [opts] - { by: who asked, for the conversation }
   * @returns {{ok: true, permissionMode: ?string} | {ok: false, error: string, message: string}}
   */
  setPermissionMode(instanceId, mode, opts) {
    const o = opts || {};
    const inst = this.instanceManager.get(instanceId);
    if (!inst) return fail('instance_not_found', 'No such session.');
    if (!this._guarded(inst)) return fail('permission_mode_unsupported', 'Only Claude sessions have a permission mode.');
    const chosen = chosenMode(mode);
    if (!chosen.ok) return chosen;
    if (chosen.mode === 'auto' && this.browserGuard && this.browserGuard.has(instanceId)) {
      return fail('browser_auto_mode', 'A browser session cannot run in auto mode: polpo guards the browser tools, '
        + 'and auto would run every other tool without asking.');
    }
    if (!this.held.has(instanceId) || inst.canReceivePrompts === false) {
      return fail('takeover_required', 'polpo is only watching this session. Take it over first, once it is idle.');
    }
    if (this._busy(inst)) {
      return fail('session_busy', 'The agent is still working. Change the mode once it is idle.', { status: inst.status });
    }
    const agent = this.agentFor(inst);
    if (!agent) return fail('agent_not_connected', 'The agent for this session is not connected.');
    if (chosen.mode === 'auto' && agent.isolateSettings === true) return isolatedAutoRefusal();
    this._applyPermissionMode(agent, chosen.mode);
    this.instanceManager.setControl(instanceId, { permissionMode: chosen.mode });
    this.instanceManager.addMessage(instanceId, {
      role: 'system',
      content: 'Permission mode set to ' + mode + (o.by ? ' by ' + o.by : '') + '. It applies from the next prompt.',
      source: 'polpo',
    });
    return { ok: true, permissionMode: chosen.mode };
  }

  /**
   * Take over a session so polpo can drive it.
   *
   * Refused while the agent is busy or waiting for an approval: whoever
   * is driving it must finish first. Works both for a session polpo only
   * watches (VSCode, a terminal) and for one polpo handed back earlier.
   *
   * @param {string} instanceId
   * @param {object} [opts]
   * @param {string} [opts.heldBy] - 'dashboard' or 'gateway:<client>'
   * @param {string} [opts.serverUrl]
   * @param {boolean} [opts.inheritPermissionMode] - continue in the
   *   permission mode the session was last used with outside polpo
   * @param {Set<string>} [opts.polpoModes] - with inheritPermissionMode, a
   *   session never used at the desk continues in the mode polpo last
   *   drove it in, if it is one of these (the gateway's allowed modes)
   * @param {string} [opts.permissionMode] - a mode the caller chose
   *   instead ('auto', 'default', ...); the caller checks it is allowed
   * @returns {Promise<{ok: true, instanceId: string, retaken?: boolean} | {ok: false, error: string, message: string}>}
   */
  async takeover(instanceId, opts) {
    const o = opts || {};
    const inst = this.instanceManager.get(instanceId);
    if (!inst) return fail('instance_not_found', 'No such session.');
    if (!inst.sessionId) return fail('no_session', 'This instance has no session to continue.');
    if (this._busy(inst)) {
      return fail('session_busy', 'The agent is still working. Wait until it is idle, then take it over.',
        { status: inst.status });
    }

    let mode = null;
    if (o.permissionMode !== undefined) {
      if (!this._guarded(inst)) return fail('permission_mode_unsupported', 'Only Claude sessions have a permission mode.');
      const chosen = chosenMode(o.permissionMode);
      if (!chosen.ok) return chosen;
      mode = chosen.mode;
    } else if (this._guarded(inst)) {
      mode = this._permissionModeFor(this.transcriptPathFor(inst), o.inheritPermissionMode, o.polpoModes);
    }
    const isolated = this._isolatedMode(mode, o);
    if (!isolated.ok) return isolated;
    mode = isolated.mode;

    // A session polpo already runs an agent for (taken over earlier and
    // handed back, or open twice): reclaim it rather than spawning another.
    const existing = this.agents.get(inst.sessionId);
    if (existing && this._agentAlive(existing)) {
      if (existing.instanceId !== instanceId) {
        // The card the caller saw is a discovered duplicate of a session
        // polpo already runs; keep the agent's instance.
        this.instanceManager.unregister(instanceId);
      }
      // The new holder may not be allowed the mode the last one had.
      this._applyPermissionMode(existing, mode);
      this._applyIsolation(existing, o.isolateSettings);
      this._hold(existing.instanceId, o.heldBy, mode);
      this._noteDroppedMode(existing.instanceId, isolated.dropped);
      return { ok: true, instanceId: existing.instanceId, retaken: true, droppedMode: isolated.dropped || undefined };
    }
    if (existing) this._forget(inst.sessionId, existing);

    const resumeId = inst.agentType === 'gemini'
      ? resolveGeminiSessionId(inst.sessionId, inst.transcriptPath)
      : inst.sessionId;
    const agent = this._createAgentFn()(inst.agentType || 'claude', {
      name: 'Takeover (' + (inst.name || inst.sessionId.slice(0, 8)) + ')',
      cwd: inst.cwd,
      resumeSessionId: resumeId,
      serverUrl: this._serverUrl(o.serverUrl),
      token: this._authToken(),
      claudePermissionMode: mode || undefined,
      isolateSettings: o.isolateSettings === true,
    });
    await agent.start();
    this.track(inst.sessionId, agent);

    // Carry the session over to the agent's instance and retire the
    // watched one it replaces.
    const newInst = this.instanceManager.get(agent.instanceId);
    if (newInst) {
      newInst.sessionId = inst.sessionId;
      newInst.transcriptPath = inst.transcriptPath;
      if (Array.isArray(inst.conversation) && inst.conversation.length) {
        newInst.conversation = inst.conversation.slice();
      }
    }
    this.instanceManager.unregister(instanceId);
    this._hold(agent.instanceId, o.heldBy, mode);
    this._noteDroppedMode(agent.instanceId, isolated.dropped);
    return { ok: true, instanceId: agent.instanceId, droppedMode: isolated.dropped || undefined };
  }

  /**
   * Resume a session from the catalogue (not necessarily live), so polpo
   * can drive it. Refused while a live copy of it is busy elsewhere.
   *
   * @param {string} sessionId
   * @param {object} [opts] - { name, cwd, agentType, heldBy, serverUrl,
   *   inheritPermissionMode, polpoModes, permissionMode }, as for takeover
   */
  async resume(sessionId, opts) {
    const o = opts || {};
    const liveSummary = (this.instanceManager.getAll() || []).find((i) => i && i.sessionId === sessionId);
    const live = liveSummary ? this.instanceManager.get(liveSummary.id) : null;
    if (live && this._busy(live)) {
      return fail('session_busy', 'The agent is still working. Wait until it is idle, then resume it.',
        { status: live.status, instanceId: live.id });
    }

    let mode = null;
    if (o.permissionMode !== undefined) {
      if (o.agentType && o.agentType !== 'claude') {
        return fail('permission_mode_unsupported', 'Only Claude sessions have a permission mode.');
      }
      const chosen = chosenMode(o.permissionMode);
      if (!chosen.ok) return chosen;
      mode = chosen.mode;
    } else if (!o.agentType || o.agentType === 'claude') {
      const sessions = this._sessionsModule();
      let p = null;
      if (typeof sessions.findSessionFile === 'function') {
        try { p = sessions.findSessionFile(sessionId) || null; } catch { p = null; }
      }
      mode = this._permissionModeFor(p, o.inheritPermissionMode, o.polpoModes);
    }
    const isolated = this._isolatedMode(mode, o);
    if (!isolated.ok) return isolated;
    mode = isolated.mode;

    const existing = this.agents.get(sessionId);
    if (existing && this._agentAlive(existing)) {
      this._applyPermissionMode(existing, mode);
      this._applyIsolation(existing, o.isolateSettings);
      this._hold(existing.instanceId, o.heldBy, mode);
      this._noteDroppedMode(existing.instanceId, isolated.dropped);
      return { ok: true, instanceId: existing.instanceId, alreadyRunning: true, droppedMode: isolated.dropped || undefined };
    }
    if (existing) this._forget(sessionId, existing);

    // The cwd recorded in the session's own transcript wins: agents find
    // a transcript by hashing the cwd into a project slug, so resuming
    // from anywhere else does not find it. The caller's cwd is a fallback
    // for stores this cannot read and for a project that has moved.
    let resolvedCwd = null;
    try {
      const sessions = this._sessionsModule();
      const recorded = typeof sessions.resolveSessionCwd === 'function'
        ? await sessions.resolveSessionCwd(sessionId)
        : null;
      if (isUsableDir(recorded)) resolvedCwd = recorded;
    } catch { /* unreadable store */ }
    if (!resolvedCwd && isUsableDir(o.cwd)) resolvedCwd = o.cwd;
    if (!resolvedCwd) resolvedCwd = process.cwd();

    const resumeId = o.agentType === 'gemini' ? resolveGeminiSessionId(sessionId) : sessionId;
    const agent = this._createAgentFn()(o.agentType || 'claude', {
      name: o.name || ('Resumed (' + sessionId.slice(0, 8) + ')'),
      cwd: resolvedCwd,
      resumeSessionId: resumeId,
      serverUrl: this._serverUrl(o.serverUrl),
      token: this._authToken(),
      claudePermissionMode: mode || undefined,
      isolateSettings: o.isolateSettings === true,
    });
    await agent.start();
    this.track(sessionId, agent);
    // Set the session id right away so the dashboard can dedup.
    this.instanceManager.setSessionInfo(agent.instanceId, resumeId, null);
    this._hold(agent.instanceId, o.heldBy, mode);
    this._noteDroppedMode(agent.instanceId, isolated.dropped);
    return { ok: true, instanceId: agent.instanceId, droppedMode: isolated.dropped || undefined };
  }

  /**
   * Start a new session polpo drives.
   *
   * @param {object} opts - { agentType, cwd, name, model, serverUrl, heldBy,
   *   permissionMode, browser, isolateSettings }
   *   `heldBy` marks it as held from the start, as a takeover would.
   *   `permissionMode` is a mode the caller chose; the caller checks it is
   *   allowed. `browser` is { sites } (already parsed): the session runs
   *   with Claude in Chrome under polpo's browser guard. Never 'auto': the
   *   guard covers the browser tools only, and auto would run every other
   *   tool without asking. `isolateSettings` starts it without the
   *   operator's settings files (a campaign's session); takeover() and
   *   resume() take it too.
   */
  async start(opts) {
    const o = opts || {};
    const agentType = o.agentType || 'claude';
    let mode = null;
    if (o.permissionMode !== undefined) {
      if (agentType !== 'claude') return fail('permission_mode_unsupported', 'Only Claude sessions have a permission mode.');
      const chosen = chosenMode(o.permissionMode);
      if (!chosen.ok) return chosen;
      mode = chosen.mode;
    }
    let browser = null;
    if (o.browser) {
      if (!this.browserGuard) return fail('browser_not_enabled', 'This host does not run browser sessions.');
      if (agentType !== 'claude') return fail('browser_unsupported', 'Only Claude sessions can use the browser.');
      if (mode === 'auto') {
        return fail('browser_auto_mode', 'A browser session cannot run in auto mode: polpo guards the browser tools, '
          + 'and auto would run every other tool without asking. Use default or acceptEdits.');
      }
      browser = { sites: o.browser.sites.slice(), cli: null };
    }
    if (o.isolateSettings === true && mode === 'auto') return isolatedAutoRefusal();
    const agent = this._createAgentFn()(agentType, {
      name: o.name || ('Session (' + path.basename(o.cwd || '') + ')'),
      cwd: o.cwd,
      model: o.model || undefined,
      serverUrl: this._serverUrl(o.serverUrl),
      token: this._authToken(),
      claudePermissionMode: mode || undefined,
      browser: browser || undefined,
      isolateSettings: o.isolateSettings === true,
    });
    await agent.start();
    this.track(agent.instanceId, agent);
    // start() returns before the agent's connection to polpo is open; a
    // prompt sent right away (POST /v1/instances with a prompt) needs it.
    await this._connected(agent.instanceId, CONNECT_WAIT_MS);
    if (browser) {
      // Before the first prompt, which is when the CLI starts: the guard
      // knows the session, and the CLI gets the tools it refuses outright.
      this.browserGuard.register(agent.instanceId, browser.sites);
      browser.cli = require('./browser-guard').browserCliArgs(this.browserGuard.disallowedTools(agent.instanceId));
    }
    if (o.heldBy) this._hold(agent.instanceId, o.heldBy, mode);
    return { ok: true, instanceId: agent.instanceId };
  }

  /**
   * Pass a session polpo drives to another holder (a campaign that ended
   * hands its session to the dashboard). Keeps the permission mode.
   */
  handOver(instanceId, heldBy) {
    const inst = this.instanceManager.get(instanceId);
    if (!inst || !this.held.has(instanceId)) return false;
    this.held.get(instanceId).heldBy = heldBy;
    this.instanceManager.setControl(instanceId, { canReceivePrompts: true, heldBy });
    return true;
  }

  /**
   * Wait until polpo sees the agent's connection, up to `ms`. Resolves
   * either way: a prompt sent too early fails with agent_not_connected.
   */
  _connected(instanceId, ms) {
    const ready = () => {
      const inst = this.instanceManager.get(instanceId);
      return !!(inst && inst.agentSocket && inst.agentSocket.readyState === 1);
    };
    if (ready()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const deadline = Date.now() + ms;
      const timer = setInterval(() => {
        if (ready()) { clearInterval(timer); resolve(true); } else if (Date.now() > deadline) { clearInterval(timer); resolve(false); }
      }, 25);
    });
  }

  /** Remember an agent and forget it when its connection closes. */
  track(key, agent) {
    this.agents.set(key, agent);
    if (agent.ws && typeof agent.ws.on === 'function') {
      agent.ws.on('close', () => {
        if (this.agents.get(key) === agent) this.agents.delete(key);
        this.held.delete(agent.instanceId);
        this._watched.delete(agent.instanceId);
        this.instanceManager.unregister(agent.instanceId);
      });
    }
  }

  _forget(key, agent) {
    if (agent.instanceId) this.instanceManager.unregister(agent.instanceId);
    this.agents.delete(key);
    this.held.delete(agent.instanceId);
    if (agent.ws) { try { agent.ws.close(); } catch {} }
  }
}

module.exports = {
  SessionController,
  transcriptActivity,
  sessionPermissionMode,
  lastDeskPermissionMode,
  lastPolpoPermissionMode,
  deskPermissionModeIn,
  DESK_MODE_SCAN_BYTES,
  parseAllowedPermissionModes,
  INHERITABLE_PERMISSION_MODES,
  CHOOSABLE_PERMISSION_MODES,
  DEFAULT_STALE_MS,
  POLPO_WRITERS,
  readTranscriptTail,
  lastConversationalUuid,
  foreignWriterSince,
  writerLabel,
  resolveGeminiSessionId,
  INSTANCE_ID_RE,
  MAX_MESSAGE_CHARS,
  MAX_CONVERSATION_LIMIT,
  originOf,
  describeInstance,
  describeApproval,
  conversationSince,
  serializeMessage,
};
