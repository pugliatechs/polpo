'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { PushManager } = require('../src/server/push');

/**
 * A notification about a message waiting for you opens that message: the
 * push carries a path on this polpo, and the service worker opens nothing
 * else.
 */

// A PushManager without its constructor, which reads the real
// ~/.config/polpo; only sendToAll is under test.
function manager() {
  const sent = [];
  const pm = Object.create(PushManager.prototype);
  pm.webpush = { sendNotification: async (sub, payload) => { sent.push(JSON.parse(payload)); } };
  pm.subscriptions = [{ endpoint: 'https://push.example.com/x' }];
  pm.lastPushTimes = new Map();
  pm._persist = () => {};
  return { pm, sent };
}

describe('push payload', () => {
  it('carries the path to open', async () => {
    const { pm, sent } = manager();
    await pm.sendToAll('Message from avatar:assistant@example.com', 'update the report', 'message-msg_0123456789abcdef', '/#message=msg_0123456789abcdef');
    assert.equal(sent[0].url, '/#message=msg_0123456789abcdef');
  });

  it('drops anything but a path on this polpo', async () => {
    for (const bad of ['https://evil.example.com/', '//evil.example.com/x', 'javascript:alert(1)', '/x"><script>', '', 42, null]) {
      const { pm, sent } = manager();
      await pm.sendToAll('t', 'b', undefined, bad);
      assert.equal(sent[0].url, undefined, String(bad));
    }
  });
});

describe('service worker', () => {
  const sw = fs.readFileSync(path.join(__dirname, '..', 'src', 'web', 'sw.js'), 'utf8');
  const start = sw.indexOf('function safePath(');
  // eslint-disable-next-line no-new-func
  const safePath = new Function(sw.slice(start, sw.indexOf('\n}\n', start) + 2) + '\nreturn safePath;')();

  it('opens only a path on this polpo', () => {
    assert.equal(safePath('/#message=msg_0123456789abcdef'), '/#message=msg_0123456789abcdef');
    for (const bad of ['https://evil.example.com/', '//evil.example.com', 'javascript:x', undefined, {}, '/a b']) {
      assert.equal(safePath(bad), '/', String(bad));
    }
  });

  it('a tapped notification tells an open dashboard where to go', () => {
    assert.match(sw, /client\.postMessage\(\{ type: 'polpo:open', url \}\)/);
    assert.match(sw, /data: \{ url: safePath\(data\.url\) \}/);
  });
});

describe('dashboard', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'src', 'web', 'app.js'), 'utf8');

  it('opens the message a notification names, on load and when told', () => {
    assert.match(js, /e\.data\.type === 'polpo:open'\) openFromLocation\(e\.data\.url\)/);
    assert.match(js, /\n  openFromLocation\(location\.href\);\n/);
    assert.match(js, /\/\^message=\(msg_\[0-9a-f\]\{16\}\)\$\//);
  });
});
