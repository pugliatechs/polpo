'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WrappedAgent, isolatedSettings } = require('../src/agent/wrapped');
const { browserCliArgs } = require('../src/server/browser-guard');

/**
 * A session that loads none of the operator's settings files (a
 * campaign's): their allow rules would let the agent run commands polpo
 * never sees.
 */
describe('WrappedAgent without the settings files', () => {
  let dir, fakeClaude, argvFile;
  const IDS = ['test-wrapped-isolated', 'test-wrapped-desk', 'test-wrapped-isolated-browser'];

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polpo-wrapped-settings-'));
    argvFile = path.join(dir, 'argv');
    fakeClaude = path.join(dir, 'claude');
    // Writes its arguments, one per line, then waits to be stopped.
    fs.writeFileSync(fakeClaude, '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done > "' + argvFile + '"\nexec sleep 30\n', { mode: 0o755 });
  });

  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    for (const id of IDS) fs.rmSync(path.join(os.tmpdir(), 'polpo-mcp-' + id + '.json'), { force: true });
  });

  function agent(opts, id) {
    const a = new WrappedAgent(Object.assign({ cwd: dir, claudeBinary: fakeClaude }, opts));
    a.instanceId = id;
    a.sent = [];
    a._sendToHub = (m) => a.sent.push(m);
    a._log = () => {};
    return a;
  }

  async function spawnAndReadArgs(a) {
    fs.rmSync(argvFile, { force: true });
    a.spawnClaude();
    for (let i = 0; i < 100 && !fs.existsSync(argvFile); i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 50));
    const args = fs.readFileSync(argvFile, 'utf8').split('\n');
    a.releaseProcess();
    return args;
  }

  const valueOf = (args, flag) => args[args.indexOf(flag) + 1];
  const count = (args, flag) => args.filter((x) => x === flag).length;

  it('loads no settings file, no MCP server but polpo\'s, and cannot bypass', async () => {
    const args = await spawnAndReadArgs(agent({ isolateSettings: true, claudePermissionMode: 'acceptEdits' }, 'test-wrapped-isolated'));
    assert.ok(args.includes('--setting-sources'));
    assert.equal(valueOf(args, '--setting-sources'), '', 'no source at all');
    assert.ok(args.includes('--strict-mcp-config'));
    const settings = JSON.parse(valueOf(args, '--settings'));
    assert.equal(settings.permissions.disableBypassPermissionsMode, 'disable');
    assert.deepEqual(settings.attribution, { commit: '', pr: '' }, 'no co-author line on the agent\'s commits');
    assert.equal(settings.crossSessionInbound, 'refuse', 'no message from another session reaches it');
    assert.equal(valueOf(args, '--permission-mode'), 'acceptEdits');
    assert.equal(valueOf(args, '--permission-prompt-tool'), 'mcp__polpo__polpo_approve');
  });

  it('never skips permissions, even when asked to bypass', async () => {
    const args = await spawnAndReadArgs(agent({ isolateSettings: true, permissionMode: 'bypass' }, 'test-wrapped-isolated'));
    assert.ok(!args.includes('--dangerously-skip-permissions'));
    assert.equal(valueOf(args, '--permission-prompt-tool'), 'mcp__polpo__polpo_approve');
  });

  it('leaves a session you drive yourself on your settings', async () => {
    const args = await spawnAndReadArgs(agent({}, 'test-wrapped-desk'));
    assert.ok(!args.includes('--setting-sources'));
    assert.ok(!args.includes('--strict-mcp-config'));
  });

  it('with the browser too: one set of settings, the browser\'s ask rules kept', async () => {
    const cli = browserCliArgs([]);
    const args = await spawnAndReadArgs(agent({ isolateSettings: true, browser: { sites: ['httpbin.org'], cli } }, 'test-wrapped-isolated-browser'));
    assert.equal(valueOf(args, '--setting-sources'), '');
    assert.equal(count(args, '--settings'), 1);
    assert.equal(count(args, '--strict-mcp-config'), 1);
    const settings = JSON.parse(valueOf(args, '--settings'));
    assert.deepEqual(settings.permissions.ask, cli.askTools);
    assert.deepEqual(settings.attribution, { commit: '', pr: '' });
    assert.equal(settings.crossSessionInbound, 'refuse');
  });

  it('keeps the CLI\'s attribution only when the host asks for it', async () => {
    assert.deepEqual(isolatedSettings({}), { crossSessionInbound: 'refuse', attribution: { commit: '', pr: '' } });
    assert.deepEqual(isolatedSettings({ POLPO_CAMPAIGN_ATTRIBUTION: '1' }), { crossSessionInbound: 'refuse' }, 'messages stay refused');
    assert.deepEqual(isolatedSettings({ POLPO_CAMPAIGN_ATTRIBUTION: 'yes' }), { crossSessionInbound: 'refuse', attribution: { commit: '', pr: '' } }, 'only 1 keeps it');
    const cli = browserCliArgs([]);
    const args = await spawnAndReadArgs(agent({ browser: { sites: ['httpbin.org'], cli } }, 'test-wrapped-isolated-browser'));
    const plain = JSON.parse(valueOf(args, '--settings'));
    assert.equal(plain.attribution, undefined, 'a session that is not isolated is left alone');
    assert.equal(plain.crossSessionInbound, undefined);
  });

  it('a change applies from the next process', () => {
    const a = agent({}, 'test-wrapped-desk');
    let released = 0;
    a.releaseProcess = () => { released++; };
    a.setIsolateSettings(true);
    assert.equal(a.isolateSettings, true);
    assert.equal(released, 1);
    a.setIsolateSettings(true);
    assert.equal(released, 1, 'no change, nothing released');
    a.setIsolateSettings(false);
    assert.equal(a.isolateSettings, false);
    assert.equal(released, 2);
  });
});
