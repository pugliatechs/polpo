'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { agentEnv, PARENT_SESSION_VARS } = require('../src/util/agent-env');
const { WrappedAgent } = require('../src/agent/wrapped');
const { runGate } = require('../src/campaign/gate-runner');

/**
 * A polpo started from inside a Claude Code session must not hand that
 * session's inbox (socket and token) or its identity to the agents and
 * gates it starts.
 */

const PARENT = {
  CLAUDECODE: '1',
  CLAUDE_CODE_ENTRYPOINT: 'claude-vscode',
  CLAUDE_CODE_MESSAGING_SOCKET: '/run/user/0/cc-socks/1.sock',
  CLAUDE_CODE_MESSAGING_TOKEN: 'parent-inbox-token',
  CLAUDE_CODE_SESSION_ID: '00000000-0000-0000-0000-000000000000',
  CLAUDE_PID: '1',
};

describe('agentEnv', () => {
  it('drops the parent session\'s variables and keeps the rest', () => {
    const env = agentEnv(Object.assign({ PATH: '/usr/bin', CLAUDE_CONFIG_DIR: '/c', ANTHROPIC_MODEL: 'm', CLAUDE_CODE_USE_BEDROCK: '1' }, PARENT));
    for (const k of Object.keys(PARENT)) assert.equal(env[k], undefined, k);
    assert.equal(env.PATH, '/usr/bin');
    assert.equal(env.CLAUDE_CONFIG_DIR, '/c', 'the operator\'s own settings stay');
    assert.equal(env.ANTHROPIC_MODEL, 'm');
    assert.equal(env.CLAUDE_CODE_USE_BEDROCK, '1');
    for (const k of ['CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_ENTRYPOINT']) {
      assert.ok(PARENT_SESSION_VARS.includes(k), k);
    }
  });

  it('copies, never changes what it was given', () => {
    const base = Object.assign({}, PARENT);
    agentEnv(base);
    assert.equal(base.CLAUDE_CODE_MESSAGING_TOKEN, 'parent-inbox-token');
  });
});

describe('every agent polpo starts', () => {
  it('passes agentEnv() to its process, never process.env as it is', () => {
    for (const f of ['wrapped', 'codex-agent', 'gemini-agent', 'goose-agent', 'opencode-agent', 'pi-agent']) {
      const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'agent', f + '.js'), 'utf8');
      assert.match(src, /agentEnv\(\)/, f);
      assert.ok(!/\{ \.\.\.process\.env \}/.test(src), f + ' copies process.env as it is');
      const spawns = (src.match(/\bspawn\(/g) || []).length;
      assert.equal(spawns, 1, f + ': a new spawn needs its env checked here');
    }
  });
});

describe('processes polpo starts', () => {
  let dir;
  const saved = {};

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polpo-agent-env-'));
    for (const [k, v] of Object.entries(PARENT)) { saved[k] = process.env[k]; process.env[k] = v; }
  });

  after(() => {
    for (const k of Object.keys(PARENT)) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(path.join(os.tmpdir(), 'polpo-mcp-test-agent-env.json'), { force: true });
  });

  it('a Claude agent gets none of them', async () => {
    const envFile = path.join(dir, 'env');
    const fake = path.join(dir, 'claude');
    fs.writeFileSync(fake, '#!/bin/sh\nenv > "' + envFile + '"\nexec sleep 30\n', { mode: 0o755 });
    const a = new WrappedAgent({ cwd: dir, claudeBinary: fake });
    a.instanceId = 'test-agent-env';
    a._sendToHub = () => {};
    a._log = () => {};
    a.spawnClaude();
    for (let i = 0; i < 100 && !fs.existsSync(envFile); i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 50));
    a.releaseProcess();
    const env = fs.readFileSync(envFile, 'utf8');
    for (const k of Object.keys(PARENT)) assert.ok(!new RegExp('^' + k + '=', 'm').test(env), k);
    assert.match(env, /^PATH=/m);
  });

  it('a campaign gate gets none of them', async () => {
    const run = runGate({ cwd: dir, argv: ['/usr/bin/env'], timeoutMs: 10_000, logPath: path.join(dir, 'gate.log') });
    const out = await run.done;
    assert.equal(out.exit, 0);
    const log = fs.readFileSync(path.join(dir, 'gate.log'), 'utf8');
    for (const k of Object.keys(PARENT)) assert.ok(!new RegExp('^' + k + '=', 'm').test(log), k);
    assert.match(log, /^PATH=/m);
  });
});
