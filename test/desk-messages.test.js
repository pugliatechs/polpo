'use strict';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const InstanceManager = require('../src/server/instances');
const { SessionController, deskPermissionModeIn } = require('../src/server/session-control');
const { createApiRouter } = require('../src/server/api');
const { createGatewayRouter } = require('../src/server/gateway');
const {
  SessionMessages, parseAutoDeliverSenders, MAX_INBOXES, HOOK_ALIVE_MS,
} = require('../src/server/session-messages');

/**
 * Messages to Claude sessions open in VSCode or a terminal (desk sessions):
 * polpo only watches them, so a Stop hook running in the background after
 * each turn waits for messages and wakes the session with them.
 */

const SENDER = 'avatar:openclaw@example.com';
const SID = '4240edf8-58da-4e08-a336-3940c168cb03';
const SID2 = '0f23c79e-6ec2-4660-8f9f-69a176870fa8';

// Desk sessions' transcripts: the permission mode polpo reads comes from
// their last prompt at the desk.
let TRANSCRIPTS;
let transcriptCount = 0;
before(() => { TRANSCRIPTS = fs.mkdtempSync(path.join(os.tmpdir(), 'polpo-desk-transcripts-')); });
after(() => fs.rmSync(TRANSCRIPTS, { recursive: true, force: true }));

const deskPrompt = (mode) => JSON.stringify({ type: 'user', entrypoint: 'claude-vscode', permissionMode: mode, message: { role: 'user', content: 'x' } }) + '\n';

/** A transcript whose last desk prompt ran in `mode`. */
function transcriptWith(mode) {
  const p = path.join(TRANSCRIPTS, 'session-' + (++transcriptCount) + '.jsonl');
  fs.writeFileSync(p, mode ? deskPrompt(mode) : '');
  return p;
}

function setup(opts) {
  const im = new InstanceManager();
  const ctl = new SessionController({ instanceManager: im });
  const clock = { t: 1_000_000 };
  const sm = new SessionMessages(Object.assign({
    instanceManager: im, sessionController: ctl, sweep: false, now: () => clock.t, desk: true,
  }, opts || {}));
  // A Claude session open in VSCode: polpo only watches it.
  im.register({ id: 'vs-1', name: 'Desk', type: 'vscode', cwd: '/home/u/app', sessionId: SID, canReceivePrompts: false, agentType: 'claude' });
  im.get('vs-1').transcriptPath = transcriptWith('default');
  im.updateStatus('vs-1', 'idle');
  return { im, ctl, sm, clock };
}

/** An inbox hook that records what it was handed. */
function hook() {
  const h = { got: [], closed: [], alive: true };
  h.send = (text) => { if (!h.alive) return false; h.got.push(text); return true; };
  h.close = (why) => h.closed.push(why);
  return h;
}

describe('desk sessions: messages through the inbox hook', () => {
  let t;
  beforeEach(() => { t = setup(); });
  afterEach(() => t.sm.stop());

  it('refuses a desk session until its hook has checked in', () => {
    const out = t.sm.submit('vs-1', { from: SENDER, text: 'x', client: 'c' });
    assert.equal(out.error, 'no_inbox_hook');
    const h = hook();
    assert.equal(t.sm.openInbox(SID, h.send, h.close).ok, true);
    assert.equal(t.sm.submit('vs-1', { from: SENDER, text: 'x', client: 'c' }).ok, true);
  });

  it('without the host setting, a desk session takes nothing and no hook may wait', () => {
    t.sm.stop();
    t = setup({ desk: false });
    const h = hook();
    assert.equal(t.sm.openInbox(SID, h.send, h.close).error, 'desk_messages_not_enabled');
    assert.equal(t.sm.submit('vs-1', { from: SENDER, text: 'x', client: 'c' }).error, 'not_driven_by_polpo');
  });

  it('a hook waits only for a Claude session polpo watches, by its id', () => {
    const h = hook();
    assert.equal(t.sm.openInbox('nope', h.send, h.close).error, 'invalid_session_id');
    assert.equal(t.sm.openInbox(SID2, h.send, h.close).error, 'not_a_desk_session');
    // A session polpo drives gets its messages as prompts, not through a hook.
    t.im.register({ id: 'driven-1', sessionId: SID2 });
    assert.equal(t.sm.openInbox(SID2, h.send, h.close).error, 'not_a_desk_session');
    // Nor a codex session open in a terminal.
    t.sm.stop();
    t = setup();
    t.im.register({ id: 'cx-1', type: 'terminal', sessionId: SID2, canReceivePrompts: false, agentType: 'codex' });
    assert.equal(t.sm.openInbox(SID2, h.send, h.close).error, 'not_a_desk_session');
    assert.equal(t.sm.submit('cx-1', { from: SENDER, text: 'x', client: 'c' }).error, 'not_driven_by_polpo');
  });

  it('let through, the waiting hook gets it framed, and the reply is followed', () => {
    const h = hook();
    t.sm.openInbox(SID, h.send, h.close);
    const { message } = t.sm.submit('vs-1', { from: SENDER, for: 'person:alice@example.com', text: 'The backup finished.', client: 'openclaw' });
    assert.equal(message.status, 'held');
    assert.equal(h.got.length, 0, 'nothing before you let it through');
    const out = t.sm.decide(message.messageId, 'accept', 'dashboard');
    assert.equal(out.message.status, 'delivered');
    assert.equal(h.got.length, 1);
    assert.match(h.got[0], /It is not from the operator/);
    assert.match(h.got[0], /from="avatar:openclaw@example.com"/);
    assert.match(h.got[0], /let through by the operator/);
    assert.match(h.got[0], /The backup finished\./);
    const m = t.sm.get(message.messageId, { withReply: true });
    const logged = t.im.get('vs-1').conversation.find((e) => e.messageId === message.messageId);
    assert.equal(logged.source, 'message');
    assert.equal(m.deliveredSeq, logged.seq);
    assert.equal(m.reply.status, 'waiting');
    // The transcript watcher reports the woken turn.
    t.im.updateStatus('vs-1', 'busy');
    t.im.addMessage('vs-1', { role: 'assistant', content: 'Noted.', contentType: 'text', source: 'jsonl' });
    t.im.updateStatus('vs-1', 'idle');
    const done = t.sm.get(message.messageId, { withReply: true });
    assert.equal(done.reply.status, 'complete');
    assert.equal(done.reply.text, 'Noted.');
    // The dashboard trusts the block's marker.
    assert.equal(t.sm.deliveredFrames()[0].from, SENDER);
  });

  it('waits for a hook, and for the turn to end, before it hands anything over', () => {
    const h0 = hook();
    t.sm.openInbox(SID, h0.send, h0.close);
    h0.alive = false; // that hook is gone (its wait ended)
    t.sm.inboxes.clear();
    const { message } = t.sm.submit('vs-1', { from: SENDER, text: 'x', client: 'c' });
    t.sm.decide(message.messageId, 'accept');
    assert.equal(t.sm.get(message.messageId).status, 'queued');
    t.im.updateStatus('vs-1', 'busy');
    const h = hook();
    t.sm.openInbox(SID, h.send, h.close);
    assert.equal(h.got.length, 0, 'not while a turn runs');
    t.im.updateStatus('vs-1', 'idle');
    assert.equal(h.got.length, 1);
    assert.equal(t.sm.get(message.messageId).status, 'delivered');
  });

  it('a hook that is gone does not swallow the message', () => {
    const h = hook();
    t.sm.openInbox(SID, h.send, h.close);
    h.alive = false;
    const { message } = t.sm.submit('vs-1', { from: SENDER, text: 'x', client: 'c' });
    t.sm.decide(message.messageId, 'accept');
    assert.equal(t.sm.get(message.messageId).status, 'queued');
    assert.equal(t.sm.deliveredFrames().length, 0);
    const h2 = hook();
    t.sm.openInbox(SID, h2.send, h2.close);
    assert.equal(h2.got.length, 1);
    assert.equal(t.sm.get(message.messageId).status, 'delivered');
  });

  it('a newer hook of the same session takes over from the older one', () => {
    const a = hook();
    const b = hook();
    t.sm.openInbox(SID, a.send, a.close);
    t.sm.openInbox(SID, b.send, b.close);
    assert.deepEqual(a.closed, ['superseded']);
    const { message } = t.sm.submit('vs-1', { from: SENDER, text: 'x', client: 'c' });
    t.sm.decide(message.messageId, 'accept');
    assert.equal(a.got.length, 0);
    assert.equal(b.got.length, 1);
  });

  it('stopping polpo ends every wait, so its shutdown is not held up', () => {
    const h = hook();
    t.sm.openInbox(SID, h.send, h.close);
    t.sm.stop();
    assert.deepEqual(h.closed, ['shutting_down']);
    assert.equal(t.sm.inboxes.size, 0);
  });

  it('never delivers into a session last used with every permission bypassed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polpo-desk-mode-'));
    try {
      const transcript = path.join(dir, SID + '.jsonl');
      const prompt = deskPrompt;
      fs.writeFileSync(transcript, prompt('auto'));
      t.im.get('vs-1').transcriptPath = transcript;
      const h = hook();
      t.sm.openInbox(SID, h.send, h.close);
      const { message } = t.sm.submit('vs-1', { from: SENDER, text: 'x', client: 'c' });
      assert.equal(message.status, 'held', 'auto is the operator\'s choice; it is taken');
      fs.appendFileSync(transcript, prompt('bypassPermissions'));
      assert.equal(t.sm.submit('vs-1', { from: SENDER, text: 'y', client: 'c' }).error, 'bypass_session');
      // One already waiting fails when it would be delivered.
      assert.equal(t.sm.decide(message.messageId, 'accept').error, 'bypass_session');
      assert.equal(t.sm.get(message.messageId).status, 'failed');
      assert.equal(h.got.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when it cannot tell the permission mode', () => {
    const h = hook();
    t.sm.openInbox(SID, h.send, h.close);
    const inst = t.im.get('vs-1');
    // No prompt at the desk yet, no transcript at all, or a mode polpo does
    // not know: refused alike.
    for (const p of [transcriptWith(null), path.join(TRANSCRIPTS, 'missing.jsonl'), transcriptWith('yolo')]) {
      inst.transcriptPath = p;
      assert.equal(t.sm.submit('vs-1', { from: SENDER, text: 'x', client: 'c' }).error, 'unknown_permission_mode', p);
    }
    // Every mode the operator may pick is taken.
    for (const mode of ['default', 'acceptEdits', 'auto', 'plan', 'dontAsk']) {
      inst.transcriptPath = transcriptWith(mode);
      assert.equal(t.sm.refusal(inst), null, mode);
    }
    // Without a session controller to read the transcript, nothing goes in.
    const bare = new SessionMessages({ instanceManager: t.im, sweep: false, desk: true });
    try {
      bare.openInbox(SID, () => true, () => {});
      assert.equal(bare.refusal(inst).error, 'unknown_permission_mode');
    } finally {
      bare.stop();
    }
    assert.equal(h.got.length, 0);
  });

  it('finds the last desk prompt behind a long turn, and reads only what was appended', () => {
    // Only prompts carry the mode; tool output after the last one can run
    // far past the tail polpo reads for everything else.
    const p = transcriptWith('auto');
    const toolResult = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'x'.repeat(64 * 1024) }] } }) + '\n';
    fs.appendFileSync(p, toolResult.repeat(12));
    assert.ok(fs.statSync(p).size > 768 * 1024);
    const records = new Map();
    assert.equal(deskPermissionModeIn(p, records), 'auto');
    // A prompt half written is not read until its line is complete.
    const line = deskPrompt('bypassPermissions');
    fs.appendFileSync(p, line.slice(0, 40));
    assert.equal(deskPermissionModeIn(p, records), 'auto');
    fs.appendFileSync(p, line.slice(40));
    assert.equal(deskPermissionModeIn(p, records), 'bypassPermissions');
    fs.appendFileSync(p, toolResult);
    assert.equal(deskPermissionModeIn(p, records), 'bypassPermissions', 'kept across later tool output');
    // A transcript that shrank is read again from its end.
    fs.writeFileSync(p, deskPrompt('plan'));
    assert.equal(deskPermissionModeIn(p, records), 'plan');
    // Gone: nothing, and nothing kept.
    fs.rmSync(p);
    assert.equal(deskPermissionModeIn(p, records), null);
    assert.equal(records.has(p), false);
    // The session controller goes through the same record.
    const inst = t.im.get('vs-1');
    inst.transcriptPath = transcriptWith('acceptEdits');
    fs.appendFileSync(inst.transcriptPath, toolResult.repeat(12));
    assert.equal(t.ctl.deskPermissionMode(inst), 'acceptEdits');
    t.sm.openInbox(SID, () => true, () => {});
    assert.equal(t.sm.refusal(inst), null);
    fs.appendFileSync(inst.transcriptPath, deskPrompt('bypassPermissions'));
    assert.equal(t.sm.refusal(inst).error, 'bypass_session');
  });

  it('says whether a hook waits now, and keeps a session whose hook runs', () => {
    const inst = t.im.get('vs-1');
    assert.equal(t.sm.inboxWaiting(inst), false);
    assert.equal(t.sm.hookAlive(SID), false);
    const h = hook();
    const { release } = t.sm.openInbox(SID, h.send, h.close);
    assert.equal(t.sm.inboxWaiting(inst), true);
    assert.equal(t.sm.hookAlive(SID), true);
    // Between two waits the hook is still running, counted from when the
    // last wait ended.
    t.clock.t += 50_000;
    release();
    assert.equal(t.sm.inboxWaiting(inst), false);
    t.clock.t += HOOK_ALIVE_MS;
    assert.equal(t.sm.hookAlive(SID), true);
    t.clock.t += 1;
    assert.equal(t.sm.hookAlive(SID), false, 'gone once it has not asked for a while');
    // Not a desk session: no answer.
    t.im.register({ id: 'driven-1', name: 'Driven', cwd: '/home/u/app' });
    assert.equal(t.sm.inboxWaiting(t.im.get('driven-1')), null);
    assert.equal(t.sm.inboxWaiting(null), null);
    const off = new SessionMessages({ instanceManager: t.im, sweep: false });
    try { assert.equal(off.inboxWaiting(inst), null); } finally { off.stop(); }
  });

  it('forgets hooks long gone, and never one that is waiting', () => {
    const waiting = '00000000-0000-0000-0000-000000000001';
    t.im.register({ id: 'vs-w', type: 'vscode', sessionId: waiting, canReceivePrompts: false });
    t.sm.openInbox(waiting, () => true, () => {});
    for (let i = 0; i < 5; i++) {
      const sid = '00000000-0000-0000-0001-' + String(i).padStart(12, '0');
      t.im.register({ id: 'vs-g' + i, type: 'vscode', sessionId: sid, canReceivePrompts: false });
      t.sm.openInbox(sid, () => true, () => {}).release();
    }
    t.clock.t += HOOK_ALIVE_MS + 1;
    t.sm.openInbox(SID, () => true, () => {});
    assert.deepEqual([...t.sm.hookHeard.keys()].sort(), [waiting, SID].sort());
    assert.equal(t.sm.hookAlive(waiting), true);
  });

  it('looks for a session it has not discovered when its hook asks', () => {
    const found = [];
    t.sm.discover = (sid) => {
      found.push(sid);
      if (sid === SID2) {
        t.im.register({ id: 'vs-2', type: 'vscode', sessionId: SID2, canReceivePrompts: false, agentType: 'claude' });
        t.im.get('vs-2').transcriptPath = transcriptWith('default');
        t.im.updateStatus('vs-2', 'idle');
      }
      return sid === SID2;
    };
    // Known already: no search.
    const h = hook();
    assert.equal(t.sm.openInbox(SID, h.send, h.close).ok, true);
    assert.deepEqual(found, []);
    // A resumed session polpo has not seen: found, and takes messages.
    const h2 = hook();
    assert.equal(t.sm.openInbox(SID2, h2.send, h2.close).ok, true);
    assert.deepEqual(found, [SID2]);
    const { message } = t.sm.submit('vs-2', { from: SENDER, text: 'after the reload', client: 'c' });
    t.sm.decide(message.messageId, 'accept');
    assert.match(h2.got[0], /after the reload/);
    // Nowhere to be found, or the search fails: refused as before.
    const nowhere = '9c1e7a52-0000-4000-8000-000000000000';
    assert.equal(t.sm.openInbox(nowhere, h.send, h.close).error, 'not_a_desk_session');
    t.sm.discover = () => { throw new Error('boom'); };
    assert.equal(t.sm.openInbox(nowhere, h.send, h.close).error, 'not_a_desk_session');
    // A bad id is never searched for.
    t.sm.discover = (sid) => { found.push(sid); };
    assert.equal(t.sm.openInbox('../../etc', h.send, h.close).error, 'invalid_session_id');
    assert.deepEqual(found, [SID2, nowhere]);
  });

  it('caps the hooks waiting at once', () => {
    for (let i = 0; i < MAX_INBOXES; i++) {
      const sid = '00000000-0000-0000-0000-' + String(i).padStart(12, '0');
      t.im.register({ id: 'vs-n' + i, type: 'vscode', sessionId: sid, canReceivePrompts: false });
      assert.equal(t.sm.openInbox(sid, () => true, () => {}).ok, true);
    }
    const h = hook();
    assert.equal(t.sm.openInbox(SID, h.send, h.close).error, 'too_many_inboxes');
  });
});

describe('senders that skip the hold', () => {
  it('* alone lets every sender through, and says so to the agent', () => {
    assert.deepEqual([...parseAutoDeliverSenders('*')], ['*']);
    assert.deepEqual([...parseAutoDeliverSenders(' * ')], ['*']);
    assert.throws(() => parseAutoDeliverSenders('*, avatar:x@example.com'), /stands alone/);
    const t = setup({ autoDeliverSenders: parseAutoDeliverSenders('*') });
    const h = hook();
    t.sm.openInbox(SID, h.send, h.close);
    const out = t.sm.submit('vs-1', { from: 'service:ci@example.com', text: 'build red', client: 'ci' });
    assert.equal(out.message.decidedBy, 'sender_list');
    assert.equal(t.sm.get(out.message.messageId).status, 'delivered');
    assert.match(h.got[0], /delivered without the operator's review/);
    t.sm.stop();
  });
});

describe('/api/messages/inbox/:sessionId (the hook\'s endpoint)', () => {
  let t, server, url;

  beforeEach(async () => {
    t = setup();
    const app = express();
    app.use(express.json());
    app.use('/api', createApiRouter(t.im, () => ({ enabled: false }), null, null, () => null, t.ctl, { sessionMessages: t.sm }));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    url = 'http://127.0.0.1:' + server.address().port + '/api';
  });

  afterEach(async () => {
    t.sm.stop();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  const inbox = (sid, wait) => fetch(url + '/messages/inbox/' + sid + '?wait=' + wait);

  it('answers 204 when nothing came within the wait', async () => {
    const r = await inbox(SID, 0);
    assert.equal(r.status, 204);
    assert.equal(t.sm.inboxes.size, 0, 'the wait is over, nobody is listed');
  });

  it('hands over the framed text as soon as a message is let through', async () => {
    const pending = inbox(SID, 30);
    for (let i = 0; i < 50 && !t.sm.inboxes.has(SID); i++) await new Promise((r) => setTimeout(r, 10));
    const { message } = t.sm.submit('vs-1', { from: SENDER, text: 'deploy done', client: 'c' });
    t.sm.decide(message.messageId, 'accept');
    const r = await pending;
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/plain/);
    const text = await r.text();
    assert.match(text, /deploy done/);
    assert.match(text, /<<polpo-message [0-9a-f]{16} from="avatar:openclaw@example.com"/);
  });

  it('a newer hook ends the older one with 409, and a dropped one leaves the list', async () => {
    const first = inbox(SID, 30);
    for (let i = 0; i < 50 && !t.sm.inboxes.has(SID); i++) await new Promise((r) => setTimeout(r, 10));
    const ctl = new AbortController();
    const second = fetch(url + '/messages/inbox/' + SID + '?wait=30', { signal: ctl.signal }).catch(() => null);
    const r = await first;
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error, 'superseded');
    ctl.abort();
    await second;
    for (let i = 0; i < 50 && t.sm.inboxes.size; i++) await new Promise((r2) => setTimeout(r2, 10));
    assert.equal(t.sm.inboxes.size, 0);
  });

  it('drops the connection when polpo stops, so the hook tries again', async () => {
    const pending = inbox(SID, 30).then(() => 'answered', () => 'dropped');
    for (let i = 0; i < 50 && !t.sm.inboxes.has(SID); i++) await new Promise((r) => setTimeout(r, 10));
    t.sm.stop();
    assert.equal(await pending, 'dropped');
  });

  it('tells the hook to stop when this session takes nothing', async () => {
    assert.equal((await inbox('not-a-uuid', 0)).status, 400);
    assert.equal((await inbox(SID2, 0)).status, 404);
  });
});

describe('the gateway shows which sessions take messages', () => {
  it('takesMessages per instance, and deskSessions in health', async () => {
    const t = setup();
    t.im.register({ id: 'driven-1', name: 'Driven', cwd: '/home/u/app' });
    t.im.updateStatus('driven-1', 'idle');
    const KEY = 'desk-test-key';
    const app = express();
    app.use('/v1', createGatewayRouter({
      taskManager: { _activeTaskCount: () => 0, getTask: () => null, subscribe: () => () => {}, listArtifacts: () => [] },
      getKey: () => KEY, instanceManager: t.im, messages: t.sm,
    }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = 'http://127.0.0.1:' + server.address().port + '/v1';
    const get = (p) => fetch(base + p, { headers: { Authorization: 'Bearer ' + KEY } }).then((r) => r.json());
    try {
      assert.equal((await get('/health')).messages.deskSessions, true);
      let list = (await get('/instances')).instances;
      assert.equal(list.find((i) => i.instanceId === 'driven-1').takesMessages, true);
      assert.equal(list.find((i) => i.instanceId === 'vs-1').takesMessages, false, 'no hook yet');
      assert.equal(list.find((i) => i.instanceId === 'vs-1').inboxWaiting, false);
      assert.equal('inboxWaiting' in list.find((i) => i.instanceId === 'driven-1'), false, 'only for desk sessions');
      t.sm.openInbox(SID, () => true, () => {});
      list = (await get('/instances')).instances;
      assert.equal(list.find((i) => i.instanceId === 'vs-1').takesMessages, true);
      assert.equal((await get('/instances/vs-1')).takesMessages, true);
      assert.equal((await get('/instances/vs-1')).inboxWaiting, true);
      const r = await fetch(base + '/instances/vs-1/messages', {
        method: 'POST', headers: { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: SENDER, text: 'hi' }),
      });
      assert.equal(r.status, 202);
      t.im.get('vs-1').transcriptPath = transcriptWith(null);
      const unknown = await fetch(base + '/instances/vs-1/messages', {
        method: 'POST', headers: { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: SENDER, text: 'hi' }),
      });
      assert.equal(unknown.status, 409);
      assert.equal((await unknown.json()).error, 'unknown_permission_mode');
      assert.equal((await get('/instances/vs-1')).takesMessages, false);
    } finally {
      t.sm.stop();
      await new Promise((r) => server.close(r));
    }
  });
});

describe('the inbox hook script (src/hooks/desk-inbox.sh)', () => {
  const SCRIPT = path.join(__dirname, '..', 'src', 'hooks', 'desk-inbox.sh');
  let dir, server, seen, replies;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polpo-desk-inbox-'));
    seen = [];
    replies = [];
    server = http.createServer((req, res) => {
      seen.push({ url: req.url, auth: req.headers.authorization || null });
      const next = replies.shift() || { status: 404, body: '{"error":"not_a_desk_session"}' };
      res.writeHead(next.status, { 'Content-Type': next.type || 'application/json' });
      res.end(next.body || '');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({ pid: process.pid, port: server.address().port, token: 'agent-token-xyz', url: 'ws://127.0.0.1:' + server.address().port }));
  });

  afterEach(async () => {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function run(stdin, env) {
    return new Promise((resolve) => {
      const child = spawn('sh', [SCRIPT], { env: Object.assign({ PATH: process.env.PATH, HOME: dir, POLPO_SERVER_INFO: path.join(dir, 'server.json') }, env || {}) });
      let stderr = '';
      let stdout = '';
      child.stderr.on('data', (d) => { stderr += d; });
      child.stdout.on('data', (d) => { stdout += d; });
      child.on('close', (code) => resolve({ code, stderr, stdout }));
      child.stdin.end(stdin);
    });
  }

  const STOP_INPUT = JSON.stringify({ session_id: SID, transcript_path: '/x.jsonl', cwd: '/home/u/app', hook_event_name: 'Stop' });

  it('wakes the session with what polpo hands it: stderr and exit 2', async () => {
    replies.push({ status: 204 }, { status: 200, type: 'text/plain', body: 'polpo relays a message\n<<polpo-message abc>>\nhi\n<<end polpo-message abc>>' });
    const out = await run(STOP_INPUT);
    assert.equal(out.code, 2);
    assert.match(out.stderr, /polpo relays a message/);
    assert.equal(out.stdout, '');
    assert.equal(seen.length, 2, 'asked again after a 204');
    assert.match(seen[0].url, new RegExp('^/api/messages/inbox/' + SID + '\\?wait=50$'));
    assert.equal(seen[0].auth, 'Bearer agent-token-xyz');
  });

  it('keeps trying while polpo is unreachable, then delivers', async () => {
    let dropped = 0;
    server.removeAllListeners('request');
    server.on('request', (req, res) => {
      seen.push({ url: req.url, auth: req.headers.authorization || null });
      if (dropped++ === 0) return req.socket.destroy();
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('polpo relays a message after a restart');
    });
    const out = await run(STOP_INPUT, { POLPO_INBOX_RETRY_SECONDS: '0' });
    assert.equal(out.code, 2);
    assert.match(out.stderr, /after a restart/);
    assert.equal(seen.length, 2);
  });

  it('sends nothing while the polpo its server file names is gone, then picks up the new one', async () => {
    // polpo crashed: its file is left behind and its port is free for any
    // local program to take. The hook neither sends the token there nor
    // takes text from it, and carries on once a new polpo has written its
    // file (with a new token).
    const info = path.join(dir, 'server.json');
    const deadPid = spawnSync('true').pid;
    const port = server.address().port;
    fs.writeFileSync(info, JSON.stringify({ pid: deadPid, port, token: 'old-token' }));
    replies.push({ status: 200, type: 'text/plain', body: 'polpo relays a message from the new polpo' });
    const pending = run(STOP_INPUT, { POLPO_INBOX_RETRY_SECONDS: '0' });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(seen.length, 0, 'nothing sent to a port no live polpo holds');
    fs.rmSync(info);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(seen.length, 0, 'nor while polpo restarts without a file');
    fs.writeFileSync(info, JSON.stringify({ pid: process.pid, port, token: 'new-token' }));
    const out = await pending;
    assert.equal(out.code, 2);
    assert.match(out.stderr, /from the new polpo/);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].auth, 'Bearer new-token');
  });

  it('stops once the session that started it is gone, and takes none of its messages', async () => {
    // Its Claude process killed: the hook runs on under another parent and
    // must not keep the session's inbox.
    server.removeAllListeners('request');
    server.on('request', (req, res) => {
      seen.push({ url: req.url, auth: req.headers.authorization || null });
      res.writeHead(204);
      res.end();
    });
    const input = path.join(dir, 'stop-input.json');
    const pidFile = path.join(dir, 'hook.pid');
    fs.writeFileSync(input, STOP_INPUT);
    const parent = spawn('sh', ['-c', '"$0" < "$1" & echo $! > "$2"; sleep 0.5', SCRIPT, input, pidFile], {
      env: { PATH: process.env.PATH, HOME: dir, POLPO_SERVER_INFO: path.join(dir, 'server.json') },
      stdio: 'ignore',
    });
    await new Promise((resolve) => parent.on('exit', resolve));
    const hookPid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(seen.length > 0, 'it waited while the session was there');
    const alive = () => { try { process.kill(hookPid, 0); return true; } catch { return false; } };
    try {
      for (let i = 0; i < 100 && alive(); i++) await new Promise((r) => setTimeout(r, 20));
      assert.equal(alive(), false, 'the hook ended with its session');
      const asked = seen.length;
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(seen.length, asked, 'and asks polpo nothing more');
    } finally {
      if (alive()) process.kill(hookPid, 'SIGKILL');
    }
  });

  it('stays out of a one-shot print run, which never takes a message', async () => {
    // claude -p waits for its hooks before it exits: the hook must end at
    // once. The parent here is a shell whose arguments carry the flags.
    const input = path.join(dir, 'stop-input.json');
    fs.writeFileSync(input, STOP_INPUT);
    const runUnder = (flags) => new Promise((resolve) => {
      const child = spawn('sh', ['-c', '"$0" < "$1"; echo "rc=$?"', SCRIPT, input, ...flags], {
        env: { PATH: process.env.PATH, HOME: dir, POLPO_SERVER_INFO: path.join(dir, 'server.json') },
      });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.on('close', () => resolve(out.trim()));
    });
    for (const flags of [['-p', 'hi'], ['--print', 'hi'], ['-p', '--output-format', 'stream-json'], ['-p', '--input-format', 'text']]) {
      assert.equal(await runUnder(flags), 'rc=0', flags.join(' '));
    }
    assert.equal(seen.length, 0, 'never asked polpo');
    // Fed stream-json (an SDK app), or not printing at all: it waits.
    for (const flags of [['-p', '--input-format', 'stream-json'], ['--print', '--input-format=stream-json'], ['--resume', 'x'], ['--input-format', 'stream-json', '--output-format', 'stream-json']]) {
      replies.push({ status: 200, type: 'text/plain', body: 'polpo relays a message' });
      assert.equal(await runUnder(flags), 'rc=2', flags.join(' '));
    }
    assert.equal(seen.length, 4);
  });

  it('stops quietly when the session takes nothing, or polpo says no', async () => {
    for (const status of [404, 409, 503, 401]) {
      replies.push({ status, body: '{}' });
      const out = await run(STOP_INPUT);
      assert.equal(out.code, 0, String(status));
      assert.equal(out.stderr, '');
    }
  });

  it('stops quietly without a session id, polpo\'s server file or time left', async () => {
    assert.equal((await run('{}')).code, 0);
    assert.equal((await run('not json')).code, 0);
    assert.equal((await run(STOP_INPUT, { POLPO_SERVER_INFO: path.join(dir, 'missing.json') })).code, 0);
    assert.equal((await run(STOP_INPUT, { POLPO_INBOX_WAIT_SECONDS: '0' })).code, 0);
    assert.equal(seen.length, 0, 'never asked polpo');
  });

  it('never puts the token on its command line', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    for (const line of src.split('\n').filter((l) => /\bcurl\b/.test(l) && !/^\s*#/.test(l))) {
      if (/\$token/.test(line)) assert.match(line, /printf .*\| curl -s -K -/, line);
    }
    assert.ok(!/-H "Authorization/.test(src));
  });
});
