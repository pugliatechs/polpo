'use strict';

/**
 * Who may approve a relayed message as the operator's own instruction
 * (docs/gateway.md, "Messages"). The answer turns another agent's words
 * into yours, so it takes more than reaching /api: the agent token opens
 * /api, --trust-localhost lets every local program in, and a browser
 * session acts in your Chrome, where your dashboard login lives. Each
 * endorsement needs a fresh code from your authenticator app, which none
 * of them have, and is refused outright when the request carries a
 * Bearer token (an agent's or a gateway caller's credential).
 */

const crypto = require('crypto');
const { computeTotp, extractToken, validateSession } = require('./auth');

const CODE_RE = /^\d{6}$/;
// Codes from the step before and after this one count (30 s each), to
// allow for clock drift and typing; the login allows more.
const WINDOW_STEPS = 1;
// Wrong codes allowed in a stretch of time before the guard refuses all.
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 10 * 60_000;

class EndorseGuard {
  /**
   * @param {object} opts
   * @param {function(): object} opts.getAuthState
   * @param {function(): number} [opts.now]
   */
  constructor(opts) {
    this.getAuthState = opts.getAuthState;
    this.now = opts.now || Date.now;
    // The newest code step used, by an approval or by the dashboard login:
    // an older or the same code never counts again, so a code seen once
    // cannot endorse a second message, nor one typed to log in.
    this.lastStep = -1;
    // Codes that were right but whose approval did not go through (the text
    // changed, the message was already answered), each tied to the message
    // it was typed for: it can be used again for that message, never another.
    this.typedFor = new Map();
    // Wrong codes, counted apart for requests with a dashboard login (the
    // phone, through the tunnel) and without one (this machine, through
    // --trust-localhost): a local program that types wrong codes can hold
    // up approvals from this machine, never the phone's.
    this.failures = { login: [], local: [] };
  }

  /**
   * Checks the code without using it up: `consume(step)` does that, once
   * the approval it was typed for went through. Both run in one
   * synchronous request handler, so nothing can come in between.
   *
   * @param {object} req - the HTTP request
   * @param {*} code - the authenticator code the operator typed
   * @param {string} messageId - the message it was typed for
   * @returns {{ok: true, channel: string, step: number} | {ok: false, status: number, error: string, message: string}}
   */
  verify(req, code, messageId) {
    if (req.headers && (req.headers.authorization || extractToken(req))) {
      return deny(403, 'endorse_needs_operator', 'Only the operator approves a message as their instruction, from the dashboard: a request with a token cannot.');
    }
    const state = typeof this.getAuthState === 'function' ? this.getAuthState() : null;
    if (!state || !state.enabled || !state.totpSecret) {
      return deny(409, 'endorse_needs_totp', 'Approving a message as your instruction needs an authenticator code: start polpo with --auth paranoid.');
    }
    const now = this.now();
    const bucket = validateSession(state, req) ? 'login' : 'local';
    const failures = this.failures[bucket] = this.failures[bucket].filter((t) => now - t < FAILURE_WINDOW_MS);
    if (failures.length >= MAX_FAILURES) {
      return deny(429, 'too_many_attempts', 'Too many wrong codes. Wait a few minutes and try again.');
    }
    const typed = typeof code === 'string' ? code.trim() : '';
    const step = CODE_RE.test(typed) ? this._matchStep(state.totpSecret, typed, now) : null;
    if (step === null) {
      failures.push(now);
      return deny(401, 'invalid_code', 'That code is not valid. Type the current one from your authenticator app.');
    }
    this._forgetOld(now);
    const boundTo = this.typedFor.get(step);
    if (step <= this.lastStep || (boundTo !== undefined && boundTo !== messageId)) {
      return deny(409, 'code_already_used', 'That code was already used. Wait for the next one in your authenticator app.');
    }
    return { ok: true, channel: channelOf(req), step };
  }

  /** The code of `step` counted: it, and every older one, never again. */
  consume(step) {
    if (Number.isInteger(step) && step > this.lastStep) this.lastStep = step;
    for (const s of this.typedFor.keys()) if (s <= this.lastStep) this.typedFor.delete(s);
  }

  /**
   * A right code whose approval did not go through: it stays good for
   * `messageId` only, so a retry needs no new code and the code cannot
   * be turned to another message.
   */
  bind(step, messageId) {
    if (!Number.isInteger(step) || step <= this.lastStep || typeof messageId !== 'string') return;
    if (!this.typedFor.has(step)) this.typedFor.set(step, messageId);
  }

  /** Steps outside every window can never match again. */
  _forgetOld(now) {
    const oldest = Math.floor(now / 30_000) - WINDOW_STEPS;
    for (const s of this.typedFor.keys()) if (s < oldest) this.typedFor.delete(s);
  }

  _matchStep(secret, code, now) {
    const current = Math.floor(now / 30_000);
    for (let i = -WINDOW_STEPS; i <= WINDOW_STEPS; i++) {
      const expected = computeTotp(secret, current + i);
      if (expected.length === code.length && timingSafe(expected, code)) return current + i;
    }
    return null;
  }
}

function timingSafe(a, b) {
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function deny(status, error, message) {
  return { ok: false, status, error, message };
}

/** Where the operator answered, as the agent will be told. */
function channelOf(req) {
  if (req.socket && req.socket.polpoTunnel) return 'the dashboard, through the tunnel';
  return 'the dashboard';
}

module.exports = { EndorseGuard, MAX_FAILURES, FAILURE_WINDOW_MS };
