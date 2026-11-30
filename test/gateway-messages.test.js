'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const InstanceManager = require('../src/server/instances');
const { SessionController } = require('../src/server/session-control');
const { createGatewayRouter } = require('../src/server/gateway');
const { SessionMessages } = require('../src/server/session-messages');

/**
 * POST /v1/instances/:id/messages: a gateway caller tells a session
 * something without taking it over. It never decides on its own message.
 */

const KEY = 'messages-test-key';
const AUTH = { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json', 'X-Polpo-Client': 'openclaw' };
const SENDER = 'avatar:openclaw@example.com';

function stubTaskManager() {
  return {
    _activeTaskCount() { return 0; },
    createTask: async () => { throw new Error('not used'); },
    getTask: () => null,
    cancelTask: () => false,
    subscribe: () => function unsub() {},
    listArtifacts: () => [],
    openArtifact: () => { throw new Error('not used'); },
  };
}

function start(im, messages) {
  const app = express();
  app.use('/v1', createGatewayRouter({ taskManager: stubTaskManager(), getKey: () => KEY, instanceManager: im, messages }));
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve({ server, url: 'http://127.0.0.1:' + server.address().port }));
  });
}

async function call(h, method, path, body, headers) {
  const r = await fetch(h.url + path, {
    method,
    headers: headers === undefined ? AUTH : headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await r.json(); } catch {}
  return { status: r.status, body: json };
}

describe('Gateway /v1/instances/:id/messages', () => {
  let im, sm, h, sent;

  beforeEach(async () => {
    im = new InstanceManager();
    sm = new SessionMessages({ instanceManager: im, sessionController: new SessionController({ instanceManager: im }), sweep: false });
    im.register({ id: 'desk-1', name: 'Desk', cwd: '/home/u/app' });
    sent = [];
    im.setAgentSocket('desk-1', { readyState: 1, send: (raw) => sent.push(JSON.parse(raw)) });
    im.updateStatus('desk-1', 'idle');
    im.register({ id: 'vscode-1', canReceivePrompts: false });
    im.register({ id: 'gw-1', source: 'gateway:openclaw' });
    h = await start(im, sm);
  });

  afterEach(async () => {
    sm.stop();
    await new Promise((r) => h.server.close(r));
  });

  it('requires the bearer token', async () => {
    assert.equal((await call(h, 'POST', '/v1/instances/desk-1/messages', { from: SENDER, text: 'x' }, { 'Content-Type': 'application/json' })).status, 401);
  });

  it('holds the message and says so; the agent gets nothing until you answer', async () => {
    const out = await call(h, 'POST', '/v1/instances/desk-1/messages', { from: SENDER, for: 'role:ops@example.com', text: 'deploy finished' });
    assert.equal(out.status, 202);
    assert.equal(out.body.status, 'held');
    assert.equal(out.body.from, SENDER);
    assert.equal(out.body.for, 'role:ops@example.com');
    assert.equal(out.body.client, 'openclaw');
    assert.equal(sent.length, 0);

    const status = await call(h, 'GET', '/v1/instances/desk-1/messages/' + out.body.messageId);
    assert.equal(status.status, 200);
    assert.equal(status.body.status, 'held');
    assert.equal(status.body.text, undefined);

    sm.decide(out.body.messageId, 'accept', 'dashboard');
    assert.equal((await call(h, 'GET', '/v1/instances/desk-1/messages/' + out.body.messageId)).body.status, 'delivered');
    assert.equal(sent.filter((m) => m.type === 'prompt').length, 1);

    // The conversation a caller reads names the sender.
    const conv = await call(h, 'GET', '/v1/instances/desk-1/conversation?since=0');
    const delivered = conv.body.messages.filter((m) => m.source === 'message');
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].from, SENDER);
    assert.equal(delivered[0].content, 'deploy finished');
  });

  it('has no way for the caller to let its own message through', async () => {
    const out = await call(h, 'POST', '/v1/instances/desk-1/messages', { from: SENDER, text: 'x' });
    for (const path of ['/v1/instances/desk-1/messages/' + out.body.messageId, '/v1/instances/desk-1/messages/' + out.body.messageId + '/accept']) {
      const r = await call(h, 'POST', path, { answer: 'accept' });
      assert.ok(r.status === 404, path + ' -> ' + r.status);
    }
    assert.equal(sm.get(out.body.messageId).status, 'held');
  });

  it('refuses what it cannot deliver, with the reason', async () => {
    assert.equal((await call(h, 'POST', '/v1/instances/vscode-1/messages', { from: SENDER, text: 'x' })).body.error, 'not_driven_by_polpo');
    assert.equal((await call(h, 'POST', '/v1/instances/vscode-1/messages', { from: SENDER, text: 'x' })).status, 409);
    const task = await call(h, 'POST', '/v1/instances/gw-1/messages', { from: SENDER, text: 'x' });
    assert.equal(task.status, 400);
    assert.equal(task.body.error, 'not_a_coding_session');
    assert.equal((await call(h, 'POST', '/v1/instances/nope-1/messages', { from: SENDER, text: 'x' })).status, 404);
    assert.equal((await call(h, 'POST', '/v1/instances/desk-1/messages', { from: 'openclaw', text: 'x' })).body.error, 'invalid_from');
    assert.equal((await call(h, 'POST', '/v1/instances/desk-1/messages', { from: SENDER })).body.error, 'invalid_text');
  });

  it('a message of one session is not found under another', async () => {
    im.register({ id: 'desk-2' });
    const out = await call(h, 'POST', '/v1/instances/desk-1/messages', { from: SENDER, text: 'x' });
    assert.equal((await call(h, 'GET', '/v1/instances/desk-2/messages/' + out.body.messageId)).status, 404);
    assert.equal((await call(h, 'GET', '/v1/instances/desk-1/messages/not-an-id')).status, 404);
  });

  it('health says messages are on, never which senders skip the hold', async () => {
    const out = await call(h, 'GET', '/v1/health');
    assert.equal(out.body.messages.enabled, true);
    assert.equal(out.body.messages.ttlMinutes, 60);
    assert.equal(JSON.stringify(out.body).indexOf('openclaw@'), -1);
  });
});

describe('Gateway messages, off', () => {
  it('503 unless the host turns them on', async () => {
    const im = new InstanceManager();
    im.register({ id: 'desk-1' });
    const h = await start(im, null);
    try {
      const out = await call(h, 'POST', '/v1/instances/desk-1/messages', { from: SENDER, text: 'x' });
      assert.equal(out.status, 503);
      assert.equal(out.body.error, 'messages_not_enabled');
      assert.equal((await call(h, 'GET', '/v1/health')).body.messages.enabled, false);
    } finally {
      await new Promise((r) => h.server.close(r));
    }
  });
});
