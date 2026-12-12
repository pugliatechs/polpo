/**
 * Campaigns: long-running work by one held session against milestones
 * and gates you define (Human-Directed Agentic Engineering).
 *
 * Phase 1 of docs/campaigns.md: the campaign file and its pin, binding
 * to a session, gates, the ledger, pending decisions on every surface,
 * and tool approvals that wait for you. Phase 2 (section 9): the loop
 * that keeps the agent working between your decisions, milestone
 * verdicts and budgets.
 *
 * Statuses:
 *
 *   awaiting_definition  nothing runs until you approve the campaign file
 *                        (a new campaign, or a changed file)
 *   active               polpo holds the session as campaign:<id>
 *   paused               paused by you, by a restart, or the session ended
 *   paused_desk          the session was picked up elsewhere (VSCode, a
 *                        terminal, another holder)
 *   stopped              ended; only you can do this
 *   completed            you accepted the last milestone
 */

'use strict';

const EventEmitter = require('events');
const path = require('path');
const def = require('./definition');
const { Ledger } = require('./ledger');
const { CampaignStore } = require('./store');
const gateRunner = require('./gate-runner');
const decisions = require('./decisions');
const { redact, redactDeep } = require('../server/redact');
const { makeLogger } = require('../util/logger');

const log = makeLogger('campaign');

const MAX_GATE_RUNS_KEPT = 50;
const MAX_CLOSED_DECISIONS_KEPT = 50;
const MAX_PROMPT_CHARS = 50000;
const SESSION_ID_RE = /^[a-zA-Z0-9._-]{1,200}$/;

function fail(error, message, extra) {
  return Object.assign({ ok: false, error, message }, extra || {});
}

/** A campaign that has ended, stopped by you or completed. */
function ended(c) {
  return c.status === 'stopped' || c.status === 'completed';
}

// The loop's own prompts and decisions (docs/campaigns.md, section 9).
const FEEDBACK_TAIL_LINES = 200;
const SIGNATURE_LINES = 20;
// Turns in a row with no change to the tree: the first gets a reminder,
// this many pause the loop.
const NO_CHANGE_LIMIT = 2;
const VERDICT_OPTIONS = ['accept', 'reject', 'redirect', 'stop'];
const BUDGET_OPTIONS = ['continue', 'redirect', 'pause'];

/**
 * What makes two gate failures "the same": the exit code and the last
 * lines of output, with numbers and hex ids blanked so timings, ports
 * and hashes do not make every failure look new.
 */
function failureSignature(run) {
  const tail = String(run.tail || '').split('\n').slice(-SIGNATURE_LINES).join('\n')
    .replace(/\b0x[0-9a-f]+\b/gi, '#')
    .replace(/\b[0-9a-f]{7,}\b/gi, '#')
    .replace(/\d+/g, 'N');
  return def.sha256(String(run.exit) + '|' + (run.timedOut ? 'timeout' : '') + '|' + tail);
}

/** Where a message in the session came from, as a ledger channel. */
function channelOfSource(source) {
  if (source === 'mobile') return 'dashboard';
  if (typeof source === 'string' && source.indexOf('gateway:') === 0) return source;
  if (source === 'polpo') return 'polpo';
  return null;
}

/** The message source a prompt from `channel` is logged with. */
function sourceOfChannel(channel) {
  if (channel === 'dashboard') return 'mobile';
  return channel || 'polpo';
}

/** The model the session reported when it started, if any. */
function modelOf(inst) {
  const conv = inst && Array.isArray(inst.conversation) ? inst.conversation : [];
  for (let i = conv.length - 1; i >= 0; i--) {
    const m = conv[i];
    if (m.role !== 'system' || typeof m.content !== 'string' || m.content.indexOf('"init"') === -1) continue;
    try {
      const c = JSON.parse(m.content);
      if (c && c.subtype === 'init' && typeof c.model === 'string') return c.model;
    } catch {}
  }
  return null;
}

// Fields of a decision's details that identify things polpo matches on;
// a long random-looking id would otherwise be taken for a secret.
const DETAIL_IDS = new Set(['hash', 'previousHash', 'instanceId', 'toolUseId', 'runId', 'commit', 'treeHash']);

/** Decision details as the gateway shows them: filtered like the text. */
function filterDetails(details) {
  const out = {};
  for (const k of Object.keys(details)) {
    out[k] = DETAIL_IDS.has(k) ? details[k] : redactDeep(details[k]);
  }
  return out;
}

class CampaignManager extends EventEmitter {
  /**
   * @param {object} opts
   * @param {object} opts.instanceManager
   * @param {object} opts.sessionController
   * @param {object} opts.approvals - PendingApprovals
   * @param {object} [opts.store] - CampaignStore
   * @param {Set<string>} [opts.agentMay] - decision kinds a PA may decide
   * @param {function} [opts.runGate] - injectable for tests
   * @param {function} [opts.gitState] - injectable for tests
   * @param {boolean} [opts.gatewayInheritPermissionMode] - whether a campaign
   *   proposed through the gateway keeps the session's desk permission mode;
   *   the host's POLPO_GATEWAY_INHERIT_PERMISSION_MODE, as for takeovers
   * @param {object} [opts.defaultBudgets] - budgets for a campaign file
   *   without its own (definition.defaultBudgets)
   * @param {function} [opts.commitsSince] - injectable for tests
   * @param {function} [opts.now] - injectable clock for tests
   */
  constructor(opts) {
    super();
    this.instanceManager = opts.instanceManager;
    this.sessionController = opts.sessionController;
    this.approvals = opts.approvals;
    this.store = opts.store || new CampaignStore();
    this.agentMay = opts.agentMay || new Set();
    this.gatewayInheritPermissionMode = opts.gatewayInheritPermissionMode === true;
    this.defaultBudgets = opts.defaultBudgets || def.defaultBudgets({});
    this._runGate = opts.runGate || gateRunner.runGate;
    this._gitState = opts.gitState || gateRunner.gitState;
    this._commitsSince = opts.commitsSince || gateRunner.commitsSince;
    this._now = opts.now || (() => Date.now());
    this.campaigns = new Map();
    this._ledgers = new Map();
    this._gates = new Map();
    this._binding = new Set();
    // Per campaign, in memory only: the turn in progress (whether one
    // started, when the agent started working, whether you denied
    // something in it) and whether the loop is handling a turn's end.
    this._turns = new Map();
    this._looping = new Set();
    this._lastSeq = 0;

    this._listeners = {
      'instance:control': (e) => this._onControl(e),
      'instance:disconnected': (inst) => this._onDisconnected(inst),
      'instance:session_info': (e) => this._onSessionInfo(e),
      'instance:message': (e) => this._onMessage(e),
      'instance:status': (e) => this._onStatus(e),
      'instance:approval': (e) => this._onApprovalChange(e),
    };
    for (const [ev, fn] of Object.entries(this._listeners)) this.instanceManager.on(ev, fn);
    this._onSettled = (e) => this._onApprovalSettled(e);
    if (this.approvals) this.approvals.on('settled', this._onSettled);
  }

  // ------------------------------------------------------------------
  // Loading and saving
  // ------------------------------------------------------------------

  /**
   * Load stored campaigns. A campaign that was running comes back paused:
   * its session's process is gone, and resuming it is your call.
   */
  load() {
    for (const c of this.store.loadAll()) {
      this.campaigns.set(c.id, c);
      for (const d of c.decisions || []) {
        this._lastSeq = Math.max(this._lastSeq, d.seq || 0, d.closedSeq || 0);
      }
      const ledger = this._ledger(c);
      if (!ledger.ok) log.warn('Campaign ' + c.id + ': the ledger chain breaks at ' + ledger.brokenAt);
      if (typeof c.inheritPermissionMode !== 'boolean') {
        // Stored before the setting existed: decide it as create() would,
        // from where the campaign was proposed, and never from a guess.
        const created = ledger.all().find((e) => e.kind === 'campaign_created');
        c.inheritPermissionMode = !!created && this._mayInherit(created.channel);
      }
      c.instanceId = null;
      if (c.gateRunning) {
        this._record(c, 'gate_run', 'polpo', { milestone: c.gateRunning.milestone, runId: c.gateRunning.runId, interrupted: true });
        c.gateRunning = null;
      }
      for (const d of c.decisions || []) {
        if (d.status === 'pending' && d.kind === 'approval') {
          this._supersede(c, d, 'restart');
          this._record(c, 'approval_expired', 'polpo', { decisionId: d.decisionId, tool: d.details.tool, reason: 'restart' });
        }
      }
      if (c.status === 'active' || c.status === 'paused_desk') {
        c.status = 'paused';
        c.statusReason = 'polpo restarted';
        this._record(c, 'pause', 'polpo', { reason: 'restart' });
      }
      this.store.save(c);
    }
    return this.campaigns.size;
  }

  _ledger(c) {
    let l = this._ledgers.get(c.id);
    if (!l) {
      l = new Ledger(this.store.ledgerPath(c.id));
      this._ledgers.set(c.id, l);
    }
    return l;
  }

  _record(c, kind, channel, fields) {
    try {
      const entry = this._ledger(c).append(kind, channel, fields);
      this.emit('ledger', { campaignId: c.id, entry });
      return entry;
    } catch (err) {
      log.error('Campaign ' + c.id + ': cannot write the ledger:', err.message);
      return null;
    }
  }

  _save(c) {
    c.updatedAt = new Date().toISOString();
    this.store.save(c);
    this.emit('campaign', this.describe(c));
  }

  _nextSeq() {
    this._lastSeq = Math.max(Date.now(), this._lastSeq + 1);
    return this._lastSeq;
  }

  // ------------------------------------------------------------------
  // Reading
  // ------------------------------------------------------------------

  get(id) {
    return this.campaigns.get(id) || null;
  }

  list() {
    return Array.from(this.campaigns.values())
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .map((c) => this.describe(c));
  }

  /** The campaign holding an instance's session, if one does and runs. */
  campaignForInstance(instanceId) {
    const inst = this.instanceManager.get(instanceId);
    if (!inst || typeof inst.heldBy !== 'string' || inst.heldBy.indexOf('campaign:') !== 0) return null;
    const c = this.campaigns.get(inst.heldBy.slice('campaign:'.length));
    return c && !ended(c) && c.instanceId === instanceId ? c.id : null;
  }

  _byInstance(instanceId) {
    for (const c of this.campaigns.values()) {
      if (c.instanceId === instanceId && !ended(c)) return c;
    }
    return null;
  }

  _heldBy(c) {
    return 'campaign:' + c.id;
  }

  _pending(c, kind) {
    return (c.decisions || []).filter((d) => d.status === 'pending' && (!kind || d.kind === kind));
  }

  /** The definition shown for a campaign: the approved one, else the proposed one. */
  _shownDefinition(c) {
    if (c.definition) return c.definition;
    const d = this._pending(c, 'definition')[0];
    return d ? d.details.definition : null;
  }

  /**
   * A campaign as the dashboard and the gateway show it.
   * @param {object} c
   * @param {{full?: boolean}} [opts] - full adds the definition and gate runs
   */
  describe(c, opts) {
    const shown = this._shownDefinition(c);
    const lastRunOf = (mid) => {
      const runs = (c.gateRuns || []).filter((r) => r.milestone === mid);
      if (!runs.length) return null;
      const r = runs[runs.length - 1];
      return { runId: r.runId, at: r.finishedAt, passed: r.passed, exit: r.exit, commit: r.commit, durationMs: r.durationMs };
    };
    const ledger = this._ledger(c);
    const out = {
      campaignId: c.id,
      status: c.status,
      statusReason: c.statusReason || null,
      cwd: c.cwd,
      file: c.file,
      agentType: c.agentType,
      sessionId: c.sessionId || null,
      instanceId: c.instanceId || null,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
      approvedAt: c.approvedAt || null,
      definitionHash: c.definitionHash || null,
      objective: shown ? shown.objective : null,
      activeMilestone: c.activeMilestone || null,
      milestones: shown ? shown.milestones.map((m) => ({
        id: m.id,
        goal: m.goal,
        gate: def.formatArgv(m.gate.run),
        timeoutS: def.gateTimeoutS(m),
        accept: m.accept,
        active: m.id === c.activeMilestone,
        lastRun: lastRunOf(m.id),
      })) : [],
      gateRunning: c.gateRunning || null,
      loop: this._describeLoop(c),
      pendingDecisions: this._pending(c).map(decisions.publicDecision),
      ledger: { lastSeq: ledger.lastSeq, chainOk: ledger.ok },
    };
    if (opts && opts.full) {
      out.definition = c.definition ? redactDeep(c.definition) : null;
      out.proposedDefinition = c.definition ? null : shown;
      out.pinnedPaths = Object.keys(c.pinned || {});
      out.gateRuns = (c.gateRuns || []).slice(-20);
    }
    return out;
  }

  /**
   * Pending decisions across campaigns, for polling.
   *
   * @param {number} since - the cursor from the last call (0 for all pending)
   * @returns {{decisions: object[], closed: object[], cursor: number}}
   *   `closed` lists decisions answered or superseded since the cursor,
   *   so a PA can tell you one was settled elsewhere.
   */
  decisionsSince(since) {
    const s = since || 0;
    const open = [];
    const closed = [];
    let cursor = s;
    for (const c of this.campaigns.values()) {
      for (const d of c.decisions || []) {
        cursor = Math.max(cursor, d.seq || 0, d.closedSeq || 0);
        if (d.status === 'pending' && d.seq > s) open.push(decisions.publicDecision(d));
        else if (d.status !== 'pending' && s > 0 && d.closedSeq > s) closed.push(decisions.publicDecision(d));
      }
    }
    open.sort((a, b) => a.seq - b.seq);
    return { decisions: open, closed, cursor };
  }

  /** One decision, pending or not, or null. */
  getDecision(id, decisionId) {
    const c = this.campaigns.get(id);
    if (!c) return null;
    const d = (c.decisions || []).find((x) => x.decisionId === decisionId);
    return d ? decisions.publicDecision(d) : null;
  }

  ledgerSince(id, since, limit) {
    const c = this.campaigns.get(id);
    if (!c) return null;
    return this._ledger(c).since(since, limit);
  }

  // ------------------------------------------------------------------
  // Decisions
  // ------------------------------------------------------------------

  _raise(c, kind, fields) {
    const d = {
      decisionId: decisions.newDecisionId(),
      campaignId: c.id,
      kind,
      milestone: fields.milestone || c.activeMilestone || null,
      createdAt: new Date().toISOString(),
      seq: this._nextSeq(),
      status: 'pending',
      text: def.capDecisionText(redact(fields.text), fields.rest || 'GET /v1/campaigns/' + c.id + ' has the rest'),
      options: fields.options,
      needsText: fields.needsText || {},
      details: filterDetails(fields.details || {}),
    };
    c.decisions = c.decisions || [];
    c.decisions.push(d);
    this._pruneDecisions(c);
    this._save(c);
    this.emit('decision', decisions.publicDecision(d));
    return d;
  }

  _pruneDecisions(c) {
    const closed = c.decisions.filter((d) => d.status !== 'pending');
    if (closed.length <= MAX_CLOSED_DECISIONS_KEPT) return;
    const drop = new Set(closed.slice(0, closed.length - MAX_CLOSED_DECISIONS_KEPT));
    c.decisions = c.decisions.filter((d) => !drop.has(d));
  }

  _close(c, d, how) {
    d.status = 'closed';
    d.answer = how.answer;
    d.answerText = how.text || null;
    d.channel = how.channel;
    d.decidedBy = how.decidedBy || 'user';
    d.closedAt = new Date().toISOString();
    d.closedSeq = this._nextSeq();
    this._save(c);
    this.emit('decision_closed', decisions.publicDecision(d));
  }

  _supersede(c, d, reason) {
    d.status = 'superseded';
    d.supersededBy = reason;
    d.closedAt = new Date().toISOString();
    d.closedSeq = this._nextSeq();
    this.emit('decision_closed', decisions.publicDecision(d));
  }

  /**
   * Answer a pending decision. The first valid answer wins.
   *
   * @param {string} id
   * @param {string} decisionId
   * @param {object} a - { answer, text, hash, channel, decidedBy, userMessage }
   */
  async answer(id, decisionId, a) {
    const c = this.campaigns.get(id);
    if (!c) return fail('campaign_not_found', 'No such campaign.');
    const d = (c.decisions || []).find((x) => x.decisionId === decisionId);
    if (!d) return fail('decision_not_found', 'No such decision.');
    const check = decisions.checkAnswer(d, a, this.agentMay);
    if (!check.ok) return check;
    const how = {
      answer: a.answer,
      text: typeof a.text === 'string' ? a.text.trim() : '',
      channel: a.channel || 'dashboard',
      decidedBy: a.decidedBy || 'user',
      userMessage: a.userMessage || null,
    };
    if (d.kind === 'definition') return this._answerDefinition(c, d, how);
    if (d.kind === 'approval') return this._answerApproval(c, d, how);
    if (d.kind === 'verdict') return this._answerVerdict(c, d, how);
    if (d.kind === 'budget') return this._answerBudget(c, d, how);
    return fail('not_supported', 'This kind of decision is not answered here yet.');
  }

  async _answerDefinition(c, d, how) {
    const file = def.resolveCampaignFile(c.cwd, c.file);
    const read = file.ok ? def.readDefinition(file.path) : file;
    if (!read.ok || read.hash !== d.details.hash) {
      // The file moved on since you were asked: ask about what is there now.
      this._supersede(c, d, 'definition_changed');
      this._save(c);
      this._checkDefinition(c);
      return fail('decision_superseded', 'The campaign file changed since this decision was raised.', { reason: 'definition_changed' });
    }
    if (how.answer === 'reject') {
      this._close(c, d, how);
      c.lastRejectedHash = d.details.hash;
      c.statusReason = 'campaign file rejected: ' + how.text;
      this._record(c, 'definition_rejected', how.channel, {
        decisionId: d.decisionId, hash: d.details.hash, reason: how.text,
        decidedBy: how.decidedBy, userMessage: how.userMessage,
      });
      this._save(c);
      return { ok: true, decision: decisions.publicDecision(d), campaign: this.describe(c) };
    }

    this._close(c, d, how);
    const previousHash = c.definitionHash || null;
    c.definition = read.definition;
    c.definitionHash = read.hash;
    c.pinned = def.hashPinnedPaths(c.cwd, read.definition);
    c.approvedAt = new Date().toISOString();
    c.lastRejectedHash = null;
    if (!read.definition.milestones.some((m) => m.id === c.activeMilestone)) {
      c.activeMilestone = read.definition.milestones[0].id;
    }
    this._record(c, 'campaign_approved', how.channel, {
      decisionId: d.decisionId, hash: read.hash, previousHash,
      pinned: c.pinned, decidedBy: how.decidedBy, userMessage: how.userMessage,
    });
    const back = c.statusBeforeDefinition || null;
    c.statusBeforeDefinition = null;
    if (back === 'paused' || back === 'paused_desk') {
      c.status = back;
      c.statusReason = 'campaign file approved; still ' + (back === 'paused' ? 'paused' : 'handed back');
      this._save(c);
    } else {
      await this._activate(c, previousHash ? 'changed' : 'start', how.channel);
    }
    return { ok: true, decision: decisions.publicDecision(d), campaign: this.describe(c) };
  }

  _answerApproval(c, d, how) {
    const inst = d.details.instanceId;
    const current = this.approvals.current(inst);
    if (!current || (d.details.toolUseId && current.toolUseId !== d.details.toolUseId)) {
      this._supersede(c, d, 'approval_gone');
      this._save(c);
      return fail('decision_superseded', 'The agent is no longer waiting on this approval.', { reason: 'approval_gone' });
    }
    const meta = Object.assign({ decisionId: d.decisionId }, how);
    let ok;
    if (how.answer === 'allow' || how.answer === 'approve') {
      ok = this.approvals.approve(inst, meta);
    } else if (how.answer === 'answer') {
      const answers = {};
      for (const q of d.details.questions || []) {
        if (q && typeof q.question === 'string') answers[q.question] = how.text;
      }
      ok = this.approvals.answer(inst, answers, meta);
    } else {
      ok = this.approvals.reject(inst, how.text ? 'Denied: ' + how.text : 'Denied', meta);
    }
    if (!ok) return fail('decision_superseded', 'The agent is no longer waiting on this approval.');
    return { ok: true, decision: decisions.publicDecision(d), campaign: this.describe(c) };
  }

  /**
   * An approval the agent of a campaign session waits on: it becomes an
   * `approval` decision and waits for an answer, however long it takes.
   */
  approvalRequested(campaignId, instanceId, info) {
    const c = this.campaigns.get(campaignId);
    if (!c) return null;
    const type = info.approvalType || 'tool';
    let options = ['allow', 'deny'];
    let needsText = {};
    const lines = ['The agent in campaign ' + c.id + ' is waiting for your approval.'];
    if (type === 'plan') {
      options = ['approve', 'reject'];
      lines.push('Plan for review:', String(info.command || info.description || ''));
    } else if (type === 'question') {
      options = ['answer', 'deny'];
      needsText = { answer: 'your answer' };
      lines.push('It asks:');
      for (const q of info.questions || []) {
        const opts = Array.isArray(q.options) ? q.options.map((o) => o && o.label).filter(Boolean) : [];
        lines.push('- ' + q.question + (opts.length ? ' (' + opts.join(' / ') + ')' : ''));
      }
    } else {
      lines.push('Tool: ' + (info.tool || 'unknown'));
      if (info.description) lines.push(info.description);
      if (info.toolInput !== undefined && info.tool !== 'Bash') {
        const raw = typeof info.toolInput === 'string' ? info.toolInput : JSON.stringify(info.toolInput);
        lines.push('Input: ' + (raw.length > 1500 ? raw.slice(0, 1500) + ' ...' : raw));
      } else if (info.command) {
        lines.push('Command: ' + info.command);
      }
    }
    return this._raise(c, 'approval', {
      text: lines.join('\n'),
      options,
      needsText,
      details: {
        instanceId,
        toolUseId: info.toolUseId || null,
        tool: info.tool || null,
        approvalType: type,
        questions: type === 'question' ? (info.questions || []) : undefined,
      },
    });
  }

  _onApprovalSettled(e) {
    const c = this._byInstance(e.instanceId);
    if (!c) return;
    const settledMeta = e.meta || {};
    if (!settledMeta.via && !(e.decision && e.decision.behavior === 'allow')) this._turn(c).denied = true;
    const d = this._pending(c, 'approval').find((x) => x.details.instanceId === e.instanceId
      && (!e.toolUseId || !x.details.toolUseId || x.details.toolUseId === e.toolUseId));
    if (!d) return;
    const meta = e.meta || {};
    if (meta.via) {
      this._supersede(c, d, meta.via);
      this._save(c);
      this._record(c, 'approval_expired', 'polpo', { decisionId: d.decisionId, tool: d.details.tool, reason: meta.via });
      return;
    }
    const allowed = e.decision && e.decision.behavior === 'allow';
    const how = {
      answer: meta.answer || (allowed ? d.options[0] : d.options[d.options.length - 1]),
      text: meta.text || null,
      channel: meta.channel || 'dashboard',
      decidedBy: meta.decidedBy || 'user',
    };
    this._close(c, d, how);
    this._record(c, allowed ? 'approval' : 'denial', how.channel, {
      decisionId: d.decisionId,
      tool: d.details.tool,
      approvalType: d.details.approvalType,
      text: d.text,
      reason: how.text,
      decidedBy: how.decidedBy,
      userMessage: meta.userMessage || null,
      auto: meta.auto ? true : undefined,
    });
  }

  // ------------------------------------------------------------------
  // The campaign file
  // ------------------------------------------------------------------

  _raiseDefinition(c, read, changes) {
    for (const old of this._pending(c, 'definition')) this._supersede(c, old, 'newer_definition');
    const header = c.definition
      ? 'The campaign file of ' + c.id + ' changed since you approved it. It is paused until you approve the new version.\n'
        + (changes.length ? 'Changes:\n- ' + changes.join('\n- ') + '\n' : '')
        + '\nThe new version:\n'
      : 'Approve campaign ' + c.id + ' before it runs anything.\n\n';
    return this._raise(c, 'definition', {
      text: header + def.renderDefinition(read.definition) + '\n\nFile: ' + c.file + ', sha256 ' + read.hash.slice(0, 12),
      options: ['approve', 'reject'],
      needsText: { reject: 'what to change' },
      details: { hash: read.hash, previousHash: c.definitionHash || null, file: c.file, changes, definition: read.definition },
    });
  }

  /**
   * Compare the campaign file with what was approved; pause and ask when
   * it differs.
   * @returns {boolean} true when the campaign must wait for a definition
   */
  _checkDefinition(c) {
    if (ended(c)) return false;
    const file = def.resolveCampaignFile(c.cwd, c.file);
    const read = file.ok ? def.readDefinition(file.path) : file;
    if (!read.ok) {
      const reason = 'The campaign file cannot be used: ' + read.message;
      if (c.statusReason !== reason) {
        this._enterAwaitingDefinition(c, reason);
        this._record(c, 'campaign_changed', 'polpo', { invalid: true, error: read.error, errors: read.errors || null });
        this._save(c);
      }
      return true;
    }
    if (read.hash === c.definitionHash) {
      if (c.status === 'awaiting_definition') {
        // Back to the approved version (an invalid edit was undone).
        for (const old of this._pending(c, 'definition')) this._supersede(c, old, 'definition_restored');
        c.status = c.statusBeforeDefinition || 'paused';
        c.statusBeforeDefinition = null;
        if (c.status === 'active') c.status = 'paused';
        c.statusReason = 'the campaign file is back to the approved version';
        this._save(c);
      }
      return false;
    }
    if (this._pending(c, 'definition').some((d) => d.details.hash === read.hash)) return true;
    if (c.lastRejectedHash === read.hash) return true;
    const changes = c.definition ? def.describeChange(c.definition, read.definition) : [];
    if (c.definition) {
      this._record(c, 'campaign_changed', 'polpo', { hash: read.hash, previousHash: c.definitionHash, changes });
    }
    this._enterAwaitingDefinition(c, c.definition ? 'the campaign file changed' : 'waiting for the campaign file to be approved');
    this._raiseDefinition(c, read, changes);
    return true;
  }

  _enterAwaitingDefinition(c, reason) {
    if (c.status !== 'awaiting_definition') {
      c.statusBeforeDefinition = c.status;
      c.status = 'awaiting_definition';
    }
    c.statusReason = reason;
  }

  // ------------------------------------------------------------------
  // Lifecycle
  // ------------------------------------------------------------------

  /**
   * Start a campaign from a repository's campaign file. Nothing runs
   * until its `definition` decision is answered.
   *
   * @param {object} o - { cwd, file, sessionId, channel }
   */
  create(o) {
    const opts = o || {};
    const file = def.resolveCampaignFile(opts.cwd, opts.file);
    if (!file.ok) return file;
    const read = def.readDefinition(file.path);
    if (!read.ok) return read;
    let sessionId = null;
    if (opts.sessionId !== undefined && opts.sessionId !== null) {
      if (typeof opts.sessionId !== 'string' || !SESSION_ID_RE.test(opts.sessionId)) {
        return fail('invalid_session_id', 'sessionId is not a session id.');
      }
      if (!this.sessionController.transcriptPathFor({ sessionId: opts.sessionId, agentType: 'claude' })) {
        return fail('session_not_found', 'No Claude session with that id on this machine.');
      }
      sessionId = opts.sessionId;
    }
    const id = read.definition.name;
    if (!this.store.create(id)) {
      return fail('campaign_exists', 'A campaign named ' + id + ' already exists; give this one another name.');
    }
    const now = new Date().toISOString();
    const channel = opts.channel || 'dashboard';
    const c = {
      id,
      // The session keeps its desk permission mode, unless the campaign was
      // proposed through the gateway and the host does not let gateway
      // callers inherit it: a campaign must not be a way around that.
      inheritPermissionMode: this._mayInherit(channel),
      cwd: file.root,
      file: path.relative(file.root, file.path),
      agentType: 'claude',
      status: 'awaiting_definition',
      statusReason: 'waiting for the campaign file to be approved',
      createdAt: now,
      updatedAt: now,
      sessionId,
      instanceId: null,
      definition: null,
      definitionHash: null,
      pinned: {},
      approvedAt: null,
      activeMilestone: read.definition.milestones[0].id,
      gateRuns: [],
      gateRunning: null,
      decisions: [],
    };
    this.campaigns.set(id, c);
    this._record(c, 'campaign_created', channel, {
      cwd: c.cwd, file: c.file, sessionId, hash: read.hash, inheritPermissionMode: c.inheritPermissionMode,
    });
    const d = this._raiseDefinition(c, read, []);
    return { ok: true, campaign: this.describe(c), decision: decisions.publicDecision(d) };
  }

  /** Whether a session taken from this channel may keep its desk permission mode. */
  _mayInherit(channel) {
    return String(channel || '').indexOf('gateway:') === 0 ? this.gatewayInheritPermissionMode === true : true;
  }

  /**
   * Take or start the campaign's session and hold it as campaign:<id>.
   * The desk permission mode carries over only if both the campaign and
   * whoever triggered this bind may have it: a gateway caller resuming a
   * campaign started at the desk is still a gateway caller. The desk's
   * settings files never do: their allow rules would let the agent run
   * commands polpo never sees (docs/campaigns.md, section 9).
   */
  async _bind(c, channel) {
    const heldBy = this._heldBy(c);
    const ctl = this.sessionController;
    const inheritPermissionMode = c.inheritPermissionMode === true && this._mayInherit(channel);
    if (c.instanceId) {
      const inst = this.instanceManager.get(c.instanceId);
      if (inst && inst.heldBy === heldBy && ctl.agentFor(inst)) return { ok: true, instanceId: inst.id };
    }
    this._binding.add(c.id);
    try {
      let out;
      if (c.sessionId) {
        const live = (this.instanceManager.getAll() || []).find((i) => i && i.sessionId === c.sessionId);
        out = live
          ? await ctl.takeover(live.id, { heldBy, inheritPermissionMode, isolateSettings: true })
          : await ctl.resume(c.sessionId, {
            agentType: 'claude', cwd: c.cwd, heldBy, inheritPermissionMode, isolateSettings: true, name: 'Campaign ' + c.id,
          });
      } else {
        out = await ctl.start({ agentType: 'claude', cwd: c.cwd, name: 'Campaign ' + c.id, heldBy, isolateSettings: true });
      }
      if (!out.ok) return out;
      if (out.droppedMode) {
        this._record(c, 'permission_mode_dropped', 'polpo', { mode: out.droppedMode, instanceId: out.instanceId });
      }
      c.instanceId = out.instanceId;
      const inst = this.instanceManager.get(out.instanceId);
      if (inst && inst.sessionId) c.sessionId = inst.sessionId;
      return { ok: true, instanceId: out.instanceId };
    } catch (err) {
      log.error('Campaign ' + c.id + ': cannot take the session:', err && err.message);
      return fail('bind_failed', 'polpo could not start or take the session.');
    } finally {
      this._binding.delete(c.id);
    }
  }

  /** Hold the session and tell the agent what the campaign is. */
  async _activate(c, why, channel) {
    const bound = await this._bind(c, channel);
    if (!bound.ok) {
      c.status = 'paused';
      c.statusReason = bound.message;
      this._record(c, 'pause', 'polpo', { reason: bound.error });
      this._save(c);
      return bound;
    }
    c.status = 'active';
    c.statusReason = null;
    c.briefing = why;
    c.loopPrompt = null; // the briefing restates where the work is
    if (!c.progress || c.progress.milestone !== c.activeMilestone) await this._beginProgress(c);
    this._save(c);
    this._sendBriefing(c);
    return { ok: true };
  }

  /** What the agent is told when the campaign starts, resumes or changes. */
  briefing(c, why) {
    const d = c.definition;
    const idx = d.milestones.findIndex((m) => m.id === c.activeMilestone);
    const m = d.milestones[idx];
    const lines = [];
    if (why === 'resume') lines.push('The polpo campaign "' + c.id + '" is resuming after a pause.');
    else if (why === 'changed') lines.push('The campaign file of "' + c.id + '" changed and was approved again.');
    else if (why === 'next') lines.push('The previous milestone of the polpo campaign "' + c.id + '" was accepted; this is the next one.');
    else lines.push('You are working on the polpo campaign "' + c.id + '".');
    lines.push('Objective: ' + d.objective);
    lines.push('Active milestone ' + m.id + ' (' + (idx + 1) + ' of ' + d.milestones.length + '): ' + m.goal);
    lines.push('It is accepted when: ' + m.accept);
    lines.push('Its gate is `' + def.formatArgv(m.gate.run) + '`. polpo runs the gate itself, outside this session; '
      + 'the milestone is not passed until that run passes and the user accepts it, whatever your own checks say.');
    lines.push('When a turn of yours ends with changes to the files, polpo runs the gate and sends you its result. '
      + 'If you are blocked or need a decision from the user, ask with your question tool, which reaches them '
      + 'wherever they are; a question asked only in your reply is not seen.');
    if (d.constraints && d.constraints.length) {
      lines.push('Constraints:');
      for (const x of d.constraints) lines.push('- ' + x);
    }
    if (d.read_first && d.read_first.length) {
      lines.push((why === 'start' ? 'Read these first: ' : 'Read these again: ') + d.read_first.join(', ') + '.');
    }
    lines.push('Do not edit ' + c.file + ' to change the milestones or gates: changing it pauses the campaign until the user approves it again.');
    lines.push(why === 'start' || why === 'next' ? 'Then work on this milestone.' : 'Then continue with this milestone.');
    return lines.join('\n');
  }

  _sendBriefing(c) {
    if (!c.briefing || c.status !== 'active' || !c.definition) return;
    const inst = this.instanceManager.get(c.instanceId);
    if (!inst || inst.status === 'busy' || inst.status === 'waiting') return; // sent when it goes idle
    const why = c.briefing;
    c.briefing = null;
    const out = this.sessionController.sendPrompt(inst.id, this.briefing(c, why), { source: 'polpo', requireDelivery: true });
    if (!out.ok) {
      c.briefing = why;
      log.warn('Campaign ' + c.id + ': briefing not delivered: ' + out.error);
    }
    this._save(c);
  }

  pause(id, meta) {
    const c = this.campaigns.get(id);
    if (!c) return fail('campaign_not_found', 'No such campaign.');
    if (ended(c)) return fail('campaign_stopped', 'The campaign has ended.', { status: c.status });
    if (c.status !== 'active' && c.status !== 'paused_desk') return { ok: true, campaign: this.describe(c) };
    const m = meta || {};
    c.status = 'paused';
    c.statusReason = 'paused from ' + (m.channel || 'dashboard');
    this._record(c, 'pause', m.channel || 'dashboard', {
      reason: m.text || null, decidedBy: m.decidedBy || 'user', userMessage: m.userMessage || null,
    });
    this._save(c);
    return { ok: true, campaign: this.describe(c) };
  }

  async resume(id, meta) {
    const c = this.campaigns.get(id);
    if (!c) return fail('campaign_not_found', 'No such campaign.');
    if (ended(c)) return fail('campaign_stopped', 'The campaign has ended.', { status: c.status });
    if (c.status === 'active') return { ok: true, campaign: this.describe(c) };
    if (this._checkDefinition(c) || c.status === 'awaiting_definition') {
      return fail('awaiting_definition', 'The campaign file must be approved first.', {
        decisions: this._pending(c, 'definition').map(decisions.publicDecision),
      });
    }
    const m = meta || {};
    const inst = c.instanceId ? this.instanceManager.get(c.instanceId) : null;
    if (inst && (inst.status === 'busy' || inst.status === 'waiting') && inst.heldBy !== this._heldBy(c)) {
      return fail('session_busy', 'The session is still working. Resume once it is idle.');
    }
    this._record(c, 'resume', m.channel || 'dashboard', {
      from: c.status, decidedBy: m.decidedBy || 'user', userMessage: m.userMessage || null,
    });
    const out = await this._activate(c, 'resume', m.channel || 'dashboard');
    if (!out.ok) return out;
    return { ok: true, campaign: this.describe(c) };
  }

  /** End the campaign. Only the user may: callers check attestation. */
  async stop(id, meta) {
    const c = this.campaigns.get(id);
    if (!c) return fail('campaign_not_found', 'No such campaign.');
    if (ended(c)) return { ok: true, campaign: this.describe(c) };
    const m = meta || {};
    const gate = this._gates.get(c.id);
    if (gate) gate.cancel();
    const inst = c.instanceId ? this.instanceManager.get(c.instanceId) : null;
    if (inst && this.approvals) this.approvals.reject(inst.id, 'The campaign was stopped', { via: 'stopped' });
    for (const d of this._pending(c)) this._supersede(c, d, 'stopped');
    c.status = 'stopped';
    c.statusReason = 'stopped from ' + (m.channel || 'dashboard');
    // The session stays open, driven from the dashboard as any other.
    if (inst && inst.heldBy === this._heldBy(c)) this.sessionController.handOver(inst.id, 'dashboard');
    this._record(c, 'stop', m.channel || 'dashboard', {
      reason: m.text || null, decidedBy: m.decidedBy || 'user', userMessage: m.userMessage || null,
    });
    this._save(c);
    return { ok: true, campaign: this.describe(c) };
  }

  /**
   * Send a prompt into the campaign's session: a correction or a new
   * priority. Refused while the agent is working, like any prompt.
   */
  prompt(id, text, meta) {
    const c = this.campaigns.get(id);
    if (!c) return fail('campaign_not_found', 'No such campaign.');
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_PROMPT_CHARS) {
      return fail('invalid_text', 'text must be 1 to ' + MAX_PROMPT_CHARS + ' characters.');
    }
    if (c.status !== 'active') return fail('not_active', 'The campaign is ' + c.status + '.', { status: c.status });
    const inst = this.instanceManager.get(c.instanceId);
    if (!inst || inst.heldBy !== this._heldBy(c)) {
      return fail('not_active', 'The campaign does not hold its session right now.');
    }
    if (this._checkDefinition(c)) {
      return fail('campaign_changed', 'The campaign file changed; it must be approved again first.');
    }
    if (inst.status === 'busy' || inst.status === 'waiting') {
      return fail('session_busy', 'The agent is still working. Send this once it is idle.', { status: inst.status });
    }
    if (this._gates.has(c.id) || c.gateRunning) {
      return fail('gate_running', 'polpo is running the gate on the current files. Send this once it has finished.');
    }
    let full = text;
    if (c.briefing) {
      full = this.briefing(c, c.briefing) + '\n\n' + text;
      c.briefing = null;
      this._save(c);
    } else if (c.loopPrompt) {
      full = c.loopPrompt + '\n\n' + text;
      c.loopPrompt = null;
      this._save(c);
    }
    const m = meta || {};
    return this.sessionController.sendPrompt(inst.id, full, { source: sourceOfChannel(m.channel), requireDelivery: true });
  }

  // ------------------------------------------------------------------
  // Gates
  // ------------------------------------------------------------------

  /**
   * Run a milestone's gate now (the active one unless named). Returns as
   * soon as it starts; the result arrives as a `gate` event, in the
   * ledger and on the campaign.
   */
  runGate(id, opts, meta) {
    const c = this.campaigns.get(id);
    if (!c) return fail('campaign_not_found', 'No such campaign.');
    if (ended(c)) return fail('campaign_stopped', 'The campaign has ended.', { status: c.status });
    if (!c.definition) return fail('awaiting_definition', 'The campaign file must be approved first.');
    if (this._checkDefinition(c)) return fail('campaign_changed', 'The campaign file changed; it must be approved again first.');
    if (this._gates.has(c.id) || c.gateRunning) return fail('gate_running', 'A gate is already running for this campaign.');
    const mid = (opts && opts.milestone) || c.activeMilestone;
    const m = c.definition.milestones.find((x) => x.id === mid);
    if (!m) return fail('unknown_milestone', 'No milestone ' + mid + ' in this campaign.');
    const inst = c.instanceId ? this.instanceManager.get(c.instanceId) : null;
    if (inst && (inst.status === 'busy' || inst.status === 'waiting')) {
      return fail('session_busy', 'The agent is changing the tree right now. Run the gate once it is idle.');
    }
    const channel = (meta && meta.channel) || 'dashboard';
    const started = this._startGate(c, m, channel, inst);
    started.done.then((run) => {
      if (run) this._afterGateRun(c, run, { loop: false });
    }).catch((err) => {
      log.error('Campaign ' + c.id + ': gate failed to run:', err && err.message);
    });
    return { ok: true, run: started.run };
  }

  /**
   * Start a gate run. The caller has checked the campaign may run one.
   * @returns {{run: object, done: Promise<?object>}} done resolves to the
   *   finished run, or null if it could not run
   */
  _startGate(c, m, channel, inst) {
    const runId = 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    c.gateRunning = { runId, milestone: m.id, startedAt: new Date().toISOString(), channel };
    this._gates.set(c.id, { cancel() {} });
    this._save(c);
    const run = c.gateRunning;
    const done = this._executeGate(c, m, runId, channel, inst).catch((err) => {
      log.error('Campaign ' + c.id + ': gate failed to run:', err && err.message);
      c.gateRunning = null;
      this._gates.delete(c.id);
      this._save(c);
      return null;
    });
    return { run, done };
  }

  async _executeGate(c, m, runId, channel, inst) {
    const startedAt = c.gateRunning.startedAt;
    let result;
    let git = { commit: null, dirty: false, treeHash: null };
    try {
      git = await this._gitState(c.cwd);
      const handle = this._runGate({
        cwd: c.cwd,
        argv: m.gate.run,
        timeoutMs: def.gateTimeoutS(m) * 1000,
        logPath: path.join(this.store.gateLogDir(c.id), runId + '-' + m.id + '.log'),
      });
      this._gates.set(c.id, handle);
      result = await handle.done;
    } catch (err) {
      result = { exit: null, signal: null, timedOut: false, durationMs: 0, logSha256: null, tail: '', error: err.message };
    } finally {
      this._gates.delete(c.id);
    }
    const run = {
      runId,
      milestone: m.id,
      gate: def.formatArgv(m.gate.run),
      startedAt,
      finishedAt: new Date().toISOString(),
      commit: git.commit,
      dirty: git.dirty,
      treeHash: git.treeHash,
      exit: result.exit,
      signal: result.signal || null,
      timedOut: !!result.timedOut,
      error: result.error || null,
      durationMs: result.durationMs,
      passed: result.exit === 0 && !result.timedOut,
      logSha256: result.logSha256,
      logFile: runId + '-' + m.id + '.log',
      tail: redact(result.tail || ''),
      pinnedChanged: def.changedPinnedPaths(c.cwd, c.pinned),
      agent: { type: c.agentType, model: modelOf(inst && this.instanceManager.get(inst.id)) },
      definitionHash: c.definitionHash,
    };
    c.gateRuns = (c.gateRuns || []).concat([run]).slice(-MAX_GATE_RUNS_KEPT);
    c.gateRunning = null;
    const ledgerTail = run.tail.split('\n').slice(-40).join('\n');
    this._record(c, 'gate_run', channel, Object.assign({}, run, { tail: ledgerTail }));
    this._save(c);
    this.emit('gate', { campaignId: c.id, run });
    return run;
  }

  // ------------------------------------------------------------------
  // Following the session
  // ------------------------------------------------------------------

  _onControl(e) {
    const c = this._byInstance(e.id);
    if (!c || this._binding.has(c.id)) return;
    if (e.heldBy === this._heldBy(c)) return;
    if (c.status !== 'active' && c.status !== 'paused') return;
    const by = e.heldBy || null;
    const channel = by === 'dashboard' ? 'dashboard' : (by && by.indexOf('gateway:') === 0 ? by : 'desk');
    if (this.approvals) this.approvals.reject(e.id, 'The session was handed back', { via: 'handback' });
    c.status = 'paused_desk';
    c.statusReason = by ? 'taken over by ' + by : 'picked up again outside polpo';
    this._record(c, 'handback', channel, { heldBy: by });
    this._save(c);
  }

  _onDisconnected(inst) {
    const c = this._byInstance(inst && inst.id);
    if (!c || this._binding.has(c.id)) return;
    c.instanceId = null;
    if (c.status === 'active') {
      c.status = 'paused';
      c.statusReason = 'the session ended';
      this._record(c, 'pause', 'polpo', { reason: 'session_ended' });
    }
    this._save(c);
  }

  _onSessionInfo(e) {
    const c = this._byInstance(e.id);
    if (!c || !e.sessionId || c.sessionId === e.sessionId) return;
    c.sessionId = e.sessionId;
    this._save(c);
  }

  /**
   * Every prompt into the campaign's session goes into the ledger, with
   * where it came from. One the transcript shows is polpo's own when
   * polpo holds the session; otherwise it was typed at the desk, and the
   * session is handed back if polpo still held it.
   */
  _onMessage(e) {
    const c = this._byInstance(e.id);
    if (!c || !e.message || e.message.role !== 'user') return;
    const msg = e.message;
    if (msg.contentType && msg.contentType !== 'text') return;
    let channel = channelOfSource(msg.source);
    if (msg.source === 'jsonl') {
      const inst = this.instanceManager.get(e.id);
      if (inst && inst.heldBy === this._heldBy(c)) {
        const foreign = this.sessionController.checkHandback(inst);
        if (!foreign) return; // polpo's own prompt, already recorded
        this.sessionController.release(inst.id, foreign.writer);
      }
      channel = 'desk';
    }
    if (!channel) return;
    this._record(c, 'prompt', channel, { text: typeof msg.content === 'string' ? msg.content : '' });
  }

  /**
   * The session's status drives the loop. A turn has ended when the
   * session goes idle after it was busy, with no background work left.
   */
  _onStatus(e) {
    const c = this._byInstance(e.id);
    if (!c) return;
    const t = this._turn(c);
    if (e.status === 'busy') {
      t.started = true;
      if (t.busySince === null && !t.waiting) t.busySince = this._now();
      return;
    }
    if (e.status !== 'idle') return;
    this._addWork(c, t);
    t.waiting = false;
    if (c.definition && this._checkDefinition(c)) return;
    if (e.backgroundTasks) return; // the agent goes on by itself when that work ends
    const turnEnded = t.started;
    const denied = t.denied;
    t.started = false;
    t.denied = false;
    if (c.briefing) {
      this._sendBriefing(c);
      return;
    }
    if (c.loopPrompt) {
      this._sendLoopPrompt(c);
      return;
    }
    if (!turnEnded) return;
    this._afterTurn(c, { stopReason: e.stopReason || null, denied }).catch((err) => {
      log.error('Campaign ' + c.id + ': the loop failed after a turn:', err && err.message);
    });
  }

  /** Time waiting on an approval is not work: stop the clock while it waits. */
  _onApprovalChange(e) {
    const c = this._byInstance(e.id);
    if (!c) return;
    const t = this._turn(c);
    if (e.approval) {
      this._addWork(c, t);
      t.waiting = true;
    } else {
      t.waiting = false;
      if (t.started && t.busySince === null) t.busySince = this._now();
    }
  }

  // ------------------------------------------------------------------
  // The loop (docs/campaigns.md, section 9)
  // ------------------------------------------------------------------

  _turn(c) {
    let t = this._turns.get(c.id);
    if (!t) {
      t = { started: false, busySince: null, waiting: false, denied: false };
      this._turns.set(c.id, t);
    }
    return t;
  }

  _addWork(c, t) {
    if (t.busySince === null) return;
    if (c.progress) c.progress.workMs += Math.max(0, this._now() - t.busySince);
    t.busySince = null;
  }

  _budgets(c) {
    return def.effectiveBudgets(c.definition, this.defaultBudgets);
  }

  _activeMilestoneOf(c) {
    const ms = c.definition ? c.definition.milestones : [];
    const idx = ms.findIndex((m) => m.id === c.activeMilestone);
    return { m: idx === -1 ? null : ms[idx], idx, count: ms.length };
  }

  /** Start counting a milestone: its budgets and the tree it starts from. */
  async _beginProgress(c) {
    let git = { commit: null, dirty: false, treeHash: null };
    try {
      git = await this._gitState(c.cwd);
    } catch { /* not readable: every later state counts as a change */ }
    c.progress = {
      milestone: c.activeMilestone,
      startedAt: new Date(this._now()).toISOString(),
      startCommit: git.commit,
      tree: { commit: git.commit, treeHash: git.treeHash },
      turns: 0,
      turnsBase: 0,
      workMs: 0,
      workBase: 0,
      noChange: 0,
      failure: null,
    };
  }

  /** The budget spent, if one is: 'turns' or 'hours'. */
  _spentBudget(c) {
    const p = c.progress;
    const b = this._budgets(c);
    if (b.turns_per_milestone && p.turns - p.turnsBase >= b.turns_per_milestone) return 'turns';
    if (b.hours_per_milestone && p.workMs - p.workBase >= b.hours_per_milestone * 3600 * 1000) return 'hours';
    return null;
  }

  /** The session, when the loop may act for the campaign now; else null. */
  _loopInstance(c) {
    if (c.status !== 'active' || !c.definition) return null;
    const inst = c.instanceId ? this.instanceManager.get(c.instanceId) : null;
    if (!inst || inst.heldBy !== this._heldBy(c)) return null;
    if (this._pending(c, 'verdict').length || this._pending(c, 'budget').length) return null;
    if (this._gates.has(c.id) || c.gateRunning) return null;
    return inst;
  }

  async _afterTurn(c, turn) {
    if (this._looping.has(c.id)) return;
    this._looping.add(c.id);
    try {
      await this._handleTurnEnd(c, turn);
    } finally {
      this._looping.delete(c.id);
    }
  }

  async _handleTurnEnd(c, turn) {
    if (!this._loopInstance(c)) return;
    if (!c.progress || c.progress.milestone !== c.activeMilestone) await this._beginProgress(c);
    const p = c.progress;
    p.turns += 1;
    if (c.writeBack) {
      await this._confirmWriteBack(c);
      return;
    }
    if (turn.stopReason === 'refusal') {
      this._raiseBudget(c, 'refusal');
      return;
    }
    let git;
    try {
      git = await this._gitState(c.cwd);
    } catch {
      git = { commit: null, dirty: false, treeHash: null };
    }
    if (!this._loopInstance(c)) {
      this._save(c);
      return;
    }
    const changed = git.commit !== p.tree.commit || git.treeHash !== p.tree.treeHash;
    p.tree = { commit: git.commit, treeHash: git.treeHash };
    if (!changed) {
      // You denied something in this turn: what comes next is your call.
      if (turn.denied) {
        this._save(c);
        return;
      }
      p.noChange += 1;
      if (p.noChange >= NO_CHANGE_LIMIT) {
        this._raiseBudget(c, 'no_change');
        return;
      }
      const spent = this._spentBudget(c);
      if (spent) {
        this._raiseBudget(c, spent);
        return;
      }
      this._sendLoopPrompt(c, this._reminder(c));
      return;
    }
    p.noChange = 0;
    await this._gateNow(c);
  }

  /** A session_busy failure while the campaign's agent is working or waiting, else null. */
  _sessionBusy(c) {
    const inst = c.instanceId ? this.instanceManager.get(c.instanceId) : null;
    if (inst && (inst.status === 'busy' || inst.status === 'waiting')) {
      return fail('session_busy', 'The agent is working right now. Answer once it is idle.', { status: inst.status });
    }
    return null;
  }

  /**
   * After the write-back turn of an accepted milestone. The verdict was on
   * the tree the gate passed; if the write-back changed it, the gate runs
   * again, and the milestone advances only if it still passes. If it fails,
   * the acceptance is withdrawn and the failure goes back to the agent: the
   * next pass asks for your verdict again.
   */
  async _confirmWriteBack(c) {
    const p = c.progress;
    let git;
    try {
      git = await this._gitState(c.cwd);
    } catch {
      git = { commit: null, dirty: false, treeHash: null };
    }
    const inst = this._loopInstance(c);
    if (!inst || !c.writeBack) {
      this._save(c);
      return;
    }
    if (git.commit === p.tree.commit && git.treeHash === p.tree.treeHash) {
      await this._advance(c);
      return;
    }
    const { m } = this._activeMilestoneOf(c);
    const run = await this._startGate(c, m, 'polpo', inst).done;
    // Could not run: the tree stays unconfirmed, and the next turn's end
    // tries again.
    if (!run) return;
    p.workMs += run.durationMs || 0;
    if (c.status !== 'active' || c.writeBack !== m.id) {
      this._save(c);
      return;
    }
    p.tree = { commit: run.commit, treeHash: run.treeHash };
    if (run.passed) {
      await this._advance(c);
      return;
    }
    c.writeBack = null;
    this._record(c, 'write_back_failed', 'polpo', { milestone: m.id, runId: run.runId, commit: run.commit });
    this._sendLoopPrompt(c, [
      'Your write-back broke the gate, so milestone ' + m.id + ' is not accepted yet.',
      this._feedback(c, run),
      'Once the gate passes again, the user is asked for the verdict again.',
    ].join('\n'));
  }

  /** Run the active milestone's gate for the loop, and act on the result. */
  async _gateNow(c) {
    const inst = this._loopInstance(c);
    if (!inst || inst.status === 'busy' || inst.status === 'waiting') return;
    const { m } = this._activeMilestoneOf(c);
    if (!m) return;
    const run = await this._startGate(c, m, 'polpo', inst).done;
    if (run) await this._afterGateRun(c, run, { loop: true });
  }

  /**
   * After any gate run of the active milestone: a pass asks for your
   * verdict; for the loop, a failure goes back to the agent, unless a
   * budget is spent.
   */
  async _afterGateRun(c, run, how) {
    const p = c.progress;
    if (p && run.milestone === p.milestone) p.workMs += run.durationMs || 0;
    if (c.status !== 'active' || run.milestone !== c.activeMilestone) {
      this._save(c);
      return;
    }
    if (run.passed) {
      if (!this._pending(c, 'verdict').length && !c.writeBack) await this._raiseVerdict(c, run);
      else this._save(c);
      return;
    }
    if (!how.loop || !p || !this._loopInstance(c)) {
      this._save(c);
      return;
    }
    const sig = failureSignature(run);
    p.failure = p.failure && p.failure.signature === sig
      ? { signature: sig, count: p.failure.count + 1, runId: run.runId }
      : { signature: sig, count: 1, runId: run.runId };
    const limit = this._budgets(c).same_failure_limit;
    if (limit && p.failure.count >= limit) {
      this._raiseBudget(c, 'same_failure', run);
      return;
    }
    const spent = this._spentBudget(c);
    if (spent) {
      this._raiseBudget(c, spent, run);
      return;
    }
    this._sendLoopPrompt(c, this._feedback(c, run));
  }

  /**
   * A prompt from the loop: sent now if the session can take it, else
   * kept and sent when it is next idle.
   */
  _sendLoopPrompt(c, text) {
    if (text !== undefined) c.loopPrompt = text;
    const inst = c.instanceId ? this.instanceManager.get(c.instanceId) : null;
    if (!c.loopPrompt || c.status !== 'active' || !inst || inst.heldBy !== this._heldBy(c)
      || inst.status === 'busy' || inst.status === 'waiting') {
      this._save(c);
      return;
    }
    const pending = c.loopPrompt;
    c.loopPrompt = null;
    const out = this.sessionController.sendPrompt(inst.id, pending, { source: 'polpo', requireDelivery: true });
    if (!out.ok) {
      c.loopPrompt = pending;
      log.warn('Campaign ' + c.id + ': prompt not delivered: ' + out.error);
    }
    this._save(c);
  }

  _exitText(run) {
    if (run.timedOut) return 'it timed out';
    if (run.error) return 'it could not run: ' + run.error;
    return 'exit code ' + run.exit + (run.signal ? ', signal ' + run.signal : '');
  }

  /** What the agent is sent when the gate fails. */
  _feedback(c, run) {
    const { m } = this._activeMilestoneOf(c);
    let tail = String(run.tail || '').split('\n').slice(-FEEDBACK_TAIL_LINES).join('\n');
    if (tail.length > MAX_PROMPT_CHARS - 2000) tail = tail.slice(-(MAX_PROMPT_CHARS - 2000));
    return [
      'polpo ran the gate of milestone ' + m.id + ', `' + run.gate + '`, on your changes. It failed: '
        + this._exitText(run) + '.',
      'Its last lines:',
      '```',
      tail,
      '```',
      'Find the cause, fix it and go on with the milestone: ' + m.goal,
    ].join('\n');
  }

  /** What the agent is sent after a turn that changed nothing. */
  _reminder(c) {
    const { m } = this._activeMilestoneOf(c);
    return [
      'Your last turn ended without changing any file. The active milestone is ' + m.id + ': ' + m.goal,
      'It is accepted when: ' + m.accept,
      'Continue with it. If you are blocked or need a decision from the user, ask with your question tool.',
    ].join('\n');
  }

  async _raiseVerdict(c, run) {
    const { m, idx, count } = this._activeMilestoneOf(c);
    const p = c.progress || {};
    let commits = [];
    try {
      commits = await this._commitsSince(c.cwd, p.startCommit);
    } catch { /* shown as none */ }
    const lines = [
      'Milestone ' + m.id + ' (' + (idx + 1) + ' of ' + count + ') of campaign ' + c.id + ' passed its gate. Is it done?',
      'Goal: ' + m.goal,
      'Accepted when: ' + m.accept,
      'Gate `' + run.gate + '` passed in ' + def.formatDuration(Math.max(1, Math.round((run.durationMs || 0) / 1000)))
        + ' on ' + (run.commit ? 'commit ' + run.commit.slice(0, 12) : 'no commit')
        + (run.dirty ? ', with uncommitted changes' : '') + '.',
    ];
    if (commits.length) {
      lines.push('Commits since the milestone started:');
      for (const x of commits) lines.push('- ' + x);
    } else {
      lines.push('No commits since the milestone started.');
    }
    if (run.pinnedChanged && run.pinnedChanged.length) {
      lines.push('Pinned paths changed since the campaign was approved: ' + run.pinnedChanged.join(', ') + '.');
    }
    lines.push('Accept it, reject it with what is wrong, redirect it, or stop the campaign.');
    return this._raise(c, 'verdict', {
      milestone: m.id,
      text: lines.join('\n'),
      options: VERDICT_OPTIONS.slice(),
      needsText: { reject: 'what is wrong', redirect: 'what to do instead' },
      details: {
        runId: run.runId,
        commit: run.commit,
        treeHash: run.treeHash,
        dirty: !!run.dirty,
        commits,
        pinnedChanged: run.pinnedChanged || [],
      },
    });
  }

  async _answerVerdict(c, d, how) {
    const relay = { decidedBy: how.decidedBy, userMessage: how.userMessage };
    if (how.answer === 'stop') {
      this._close(c, d, how);
      this._record(c, 'verdict', how.channel, Object.assign({
        decisionId: d.decisionId, milestone: d.milestone, verdict: 'stop', runId: d.details.runId, reason: how.text || null,
      }, relay));
      const out = await this.stop(c.id, Object.assign({ channel: how.channel, text: how.text }, relay));
      return out.ok ? { ok: true, decision: decisions.publicDecision(d), campaign: out.campaign } : out;
    }
    if (c.status !== 'active') {
      return fail('not_active', 'The campaign is ' + c.status + '; resume it first.', { status: c.status });
    }
    // A verdict is on the tree the gate passed: while the agent is working
    // that tree may be changing under the check below.
    const busy = this._sessionBusy(c);
    if (busy) return busy;
    let git = null;
    try {
      git = await this._gitState(c.cwd);
    } catch { /* compared only when readable */ }
    if (d.status !== 'pending') return decisions.checkAnswer(d, how, this.agentMay); // answered meanwhile
    const busyNow = this._sessionBusy(c);
    if (busyNow) return busyNow;
    if (git && (git.commit !== d.details.commit || git.treeHash !== d.details.treeHash)) {
      this._supersede(c, d, 'tree_changed');
      this._save(c);
      this._gateNow(c).catch((err) => log.error('Campaign ' + c.id + ': gate failed to run:', err && err.message));
      return fail('decision_superseded',
        'The files changed since this verdict was asked; polpo runs the gate again on what is there now.',
        { reason: 'tree_changed' });
    }
    this._close(c, d, how);
    this._record(c, 'verdict', how.channel, Object.assign({
      decisionId: d.decisionId, milestone: d.milestone, verdict: how.answer, runId: d.details.runId,
      commit: d.details.commit, reason: how.text || null,
    }, relay));
    const p = c.progress;
    const { m, idx, count } = this._activeMilestoneOf(c);
    if (how.answer === 'accept') {
      c.writeBack = m.id;
      // What the write-back is compared with: the tree you accepted.
      if (p) p.tree = { commit: d.details.commit, treeHash: d.details.treeHash };
      const last = idx === count - 1;
      this._sendLoopPrompt(c, [
        'The user accepted milestone ' + m.id + '.',
        'Before ' + (last ? 'the campaign ends' : 'the next milestone starts') + ', write the decisions and '
          + 'requirements this milestone settled back into the documents, the plan and the regression tests, '
          + 'and commit them.',
        'Say when you are done: polpo then ' + (last ? 'ends the campaign, as this was its last milestone.' : 'starts the next milestone.'),
      ].join('\n'));
    } else if (how.answer === 'reject') {
      if (p) {
        p.failure = null;
        p.noChange = 0;
      }
      this._sendLoopPrompt(c, [
        'The user rejected milestone ' + m.id + ' as not done, although its gate passed:',
        how.text,
        'Fix this. Add a check that fails on it to what the gate runs, so it cannot pass this way again, then go on.',
      ].join('\n'));
    } else {
      if (p) p.noChange = 0;
      this._sendLoopPrompt(c, 'The user redirects milestone ' + m.id + ':\n' + how.text);
    }
    return { ok: true, decision: decisions.publicDecision(d), campaign: this.describe(c) };
  }

  /** After the write-back turn of an accepted milestone: the next one, or the end. */
  async _advance(c) {
    const accepted = c.writeBack;
    c.writeBack = null;
    const ms = c.definition.milestones;
    const idx = ms.findIndex((x) => x.id === accepted);
    if (idx === ms.length - 1) {
      this._complete(c);
      return;
    }
    // A changed campaign file may have dropped the accepted milestone:
    // then the active one is what the approved file says.
    if (idx !== -1) c.activeMilestone = ms[idx + 1].id;
    await this._beginProgress(c);
    this._record(c, 'milestone_started', 'polpo', {
      milestone: c.activeMilestone, after: accepted, commit: c.progress.startCommit,
    });
    c.briefing = 'next';
    this._save(c);
    this._sendBriefing(c);
  }

  _complete(c) {
    for (const d of this._pending(c)) this._supersede(c, d, 'completed');
    c.status = 'completed';
    c.statusReason = 'every milestone accepted';
    c.loopPrompt = null;
    const inst = c.instanceId ? this.instanceManager.get(c.instanceId) : null;
    if (inst && inst.heldBy === this._heldBy(c)) this.sessionController.handOver(inst.id, 'dashboard');
    this._record(c, 'completed', 'polpo', { milestones: c.definition.milestones.length });
    this._save(c);
  }

  _raiseBudget(c, reason, run) {
    const p = c.progress;
    const b = this._budgets(c);
    const { m } = this._activeMilestoneOf(c);
    const why = {
      turns: 'used its ' + b.turns_per_milestone + ' turns for this milestone',
      hours: 'used its ' + b.hours_per_milestone + ' hours of work for this milestone',
      same_failure: 'failed its gate the same way ' + (p.failure ? p.failure.count : 0) + ' times in a row',
      no_change: 'ended ' + p.noChange + ' turns in a row without changing any file',
      refusal: 'ended its turn in a refusal',
    }[reason];
    const lines = ['Campaign ' + c.id + ', milestone ' + m.id + ': the agent ' + why + '. The loop is paused.'];
    if (run) {
      lines.push('Last gate run: `' + run.gate + '`, ' + this._exitText(run) + '. Its last lines:');
      lines.push(String(run.tail || '').split('\n').slice(-15).join('\n'));
    }
    lines.push('Continue (the budget is granted again), redirect the agent with what to do, or pause the campaign.');
    this._record(c, 'budget_pause', 'polpo', {
      reason,
      milestone: m.id,
      turns: p.turns - p.turnsBase,
      workMs: p.workMs - p.workBase,
      sameFailures: p.failure ? p.failure.count : 0,
      runId: run ? run.runId : null,
    });
    return this._raise(c, 'budget', {
      milestone: m.id,
      text: lines.join('\n'),
      options: BUDGET_OPTIONS.slice(),
      needsText: { redirect: 'what the agent should do' },
      details: { reason, runId: run ? run.runId : null },
    });
  }

  async _answerBudget(c, d, how) {
    const relay = { decidedBy: how.decidedBy, userMessage: how.userMessage };
    const record = () => this._record(c, 'answer', how.channel, Object.assign({
      decisionId: d.decisionId, kind: 'budget', reason: d.details.reason, answer: how.answer, text: how.text || null,
    }, relay));
    if (how.answer === 'pause') {
      this._close(c, d, how);
      record();
      const out = this.pause(c.id, Object.assign({ channel: how.channel, text: how.text }, relay));
      return out.ok ? { ok: true, decision: decisions.publicDecision(d), campaign: out.campaign } : out;
    }
    if (c.status !== 'active') {
      return fail('not_active', 'The campaign is ' + c.status + '; resume it first.', { status: c.status });
    }
    this._close(c, d, how);
    record();
    const p = c.progress;
    const { m } = this._activeMilestoneOf(c);
    const reason = d.details.reason;
    let text;
    if (how.answer === 'continue') {
      if (reason === 'turns') p.turnsBase = p.turns;
      if (reason === 'hours') p.workBase = p.workMs;
      if (reason === 'same_failure' && p.failure) p.failure = Object.assign({}, p.failure, { count: 0 });
      if (reason === 'no_change') p.noChange = 0;
      const run = d.details.runId ? (c.gateRuns || []).find((r) => r.runId === d.details.runId) : null;
      text = run && !run.passed ? this._feedback(c, run) : 'Continue with milestone ' + m.id + ': ' + m.goal;
    } else {
      p.turnsBase = p.turns;
      p.workBase = p.workMs;
      p.noChange = 0;
      p.failure = null;
      text = 'The user redirects milestone ' + m.id + ':\n' + how.text;
    }
    this._sendLoopPrompt(c, text);
    return { ok: true, decision: decisions.publicDecision(d), campaign: this.describe(c) };
  }

  /** The loop's state, as the dashboard and the gateway show it. */
  _describeLoop(c) {
    const p = c.progress;
    if (!p || ended(c)) return null;
    const b = this._budgets(c);
    return {
      milestone: p.milestone,
      startedAt: p.startedAt,
      turns: p.turns - p.turnsBase,
      turnsBudget: b.turns_per_milestone,
      workMinutes: Math.round((p.workMs - p.workBase) / 60000),
      hoursBudget: b.hours_per_milestone,
      sameFailures: p.failure ? p.failure.count : 0,
      sameFailureLimit: b.same_failure_limit,
      turnsWithoutChange: p.noChange,
      writingBack: c.writeBack || null,
    };
  }

  destroy() {
    for (const [ev, fn] of Object.entries(this._listeners)) this.instanceManager.removeListener(ev, fn);
    if (this.approvals) this.approvals.removeListener('settled', this._onSettled);
    for (const g of this._gates.values()) { try { g.cancel(); } catch {} }
    this._gates.clear();
  }
}

/** HTTP status for a campaign refusal, shared by the dashboard and the gateway. */
function campaignErrorStatus(code) {
  switch (code) {
    case 'campaign_not_found':
    case 'decision_not_found':
    case 'campaign_file_not_found':
    case 'session_not_found':
      return 404;
    case 'agent_may_not_decide':
      return 403;
    case 'campaign_exists':
    case 'decision_closed':
    case 'decision_superseded':
    case 'hash_mismatch':
    case 'campaign_stopped':
    case 'awaiting_definition':
    case 'campaign_changed':
    case 'not_active':
    case 'session_busy':
    case 'session_resumed_elsewhere':
    case 'gate_running':
      return 409;
    case 'bind_failed':
    case 'agent_not_connected':
      return 502;
    case 'not_supported':
      return 501;
    default:
      return 400;
  }
}

module.exports = { CampaignManager, channelOfSource, campaignErrorStatus };
