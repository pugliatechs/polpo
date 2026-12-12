'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const { monitorHooks, deskInboxHook } = require('../src/hooks/config');
const { denyDecision, toolResultText } = require('../src/hooks/protocol');
const { getSocketPath } = require('../src/hooks/client');

const HOOKS_DIR = path.join(__dirname, '..', 'src', 'hooks');
const NO_MATCHER = new Set(['UserPromptSubmit', 'Stop']);

// Claude Code's settings shape: event -> [ { matcher?, hooks: [ {type, command, ...} ] } ].
function assertSettingsShape(config) {
  assert.deepEqual(Object.keys(config), ['hooks']);
  for (const [event, groups] of Object.entries(config.hooks)) {
    assert.ok(Array.isArray(groups) && groups.length > 0, `${event} has matcher groups`);
    for (const g of groups) {
      assert.ok(Array.isArray(g.hooks) && g.hooks.length > 0, `${event} group has a hooks list`);
      assert.equal(g.command, undefined, `${event}: command belongs in a handler, not the group`);
      if (NO_MATCHER.has(event)) assert.equal(g.matcher, undefined, `${event} takes no matcher`);
      for (const h of g.hooks) {
        assert.equal(h.type, 'command');
        assert.equal(typeof h.command, 'string');
      }
    }
  }
}

describe('polpo hooks settings', () => {
  it('prints the monitoring hooks in the settings shape Claude Code reads', () => {
    const config = monitorHooks(HOOKS_DIR);
    assertSettingsShape(config);
    assert.deepEqual(Object.keys(config.hooks), ['PreToolUse', 'PostToolUse', 'Notification', 'UserPromptSubmit']);
    const commands = Object.values(config.hooks).map((g) => g[0].hooks[0].command);
    assert.deepEqual(commands, [
      `node ${path.join(HOOKS_DIR, 'pre-tool-use.js')}`,
      `node ${path.join(HOOKS_DIR, 'post-tool-use.js')}`,
      `node ${path.join(HOOKS_DIR, 'notification.js')}`,
      `node ${path.join(HOOKS_DIR, 'user-prompt-submit.js')}`,
    ]);
    for (const c of commands) assert.ok(fs.existsSync(c.replace(/^node /, '')), `${c} exists`);
  });

  it('runs the PreToolUse hook in approval mode only when asked', () => {
    const plain = monitorHooks(HOOKS_DIR).hooks.PreToolUse[0].hooks[0].command;
    const approve = monitorHooks(HOOKS_DIR, { approve: true }).hooks.PreToolUse[0].hooks[0].command;
    assert.ok(!plain.includes('POLPO_APPROVE'));
    assert.equal(approve, `POLPO_APPROVE=1 ${plain}`);
  });

  it('prints the desk inbox hook for SessionStart and Stop in the same shape', () => {
    const config = deskInboxHook(HOOKS_DIR);
    assertSettingsShape(config);
    for (const event of ['SessionStart', 'Stop']) {
      assert.deepEqual(config.hooks[event], [{
        hooks: [{
          type: 'command',
          command: path.join(HOOKS_DIR, 'desk-inbox.sh'),
          asyncRewake: true,
          timeout: 3600,
        }],
      }]);
    }
  });
});

describe('hook protocol', () => {
  it('denies a tool with the PreToolUse decision fields', () => {
    assert.deepEqual(denyDecision('no'), {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no' },
    });
  });

  it('reads the tool result from tool_response', () => {
    assert.equal(toolResultText({ tool_response: { stdout: 'out', stderr: '', interrupted: false } }), 'out');
    assert.equal(toolResultText({ tool_response: { stdout: 'out', stderr: 'err' } }), 'out\nerr');
    assert.equal(toolResultText({ tool_response: 'Error: failed' }), 'Error: failed');
    assert.equal(toolResultText({ tool_response: { filePath: '/x', type: 'create' } }), '');
    assert.equal(toolResultText({ tool_response: { stdout: 42 } }), '');
    assert.equal(toolResultText({ tool_output: 'old field' }), '');
    assert.equal(toolResultText({}), '');
    assert.equal(toolResultText(null), '');
  });
});

// The real scripts, against a stand-in bridge on the socket they look for.
describe('hook scripts', () => {
  let dir;
  let server;
  let received;
  let answer;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polpo-hook-config-'));
    received = [];
    server = net.createServer((sock) => {
      let buf = '';
      sock.on('data', (chunk) => {
        buf += chunk.toString();
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const msg = JSON.parse(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          if (msg.type === 'ping') { sock.write('{"type":"pong"}\n'); continue; }
          received.push(msg);
          if (msg.type === 'approval_request') sock.write(JSON.stringify(answer) + '\n');
        }
      });
      sock.on('error', () => {});
    });
    const sockPath = getSocketPath(dir);
    try { fs.unlinkSync(sockPath); } catch {}
    await new Promise((resolve) => server.listen(sockPath, resolve));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    try { fs.unlinkSync(getSocketPath(dir)); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function run(script, input, env = {}) {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(HOOKS_DIR, script)], {
        cwd: dir,
        env: { ...process.env, ...env },
      });
      let stdout = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.on('exit', (code) => resolve({ code, stdout }));
      child.stdin.end(JSON.stringify(input));
    });
  }

  it('PostToolUse reports the first lines of Bash output', async () => {
    received.length = 0;
    const { code } = await run('post-tool-use.js', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'printf lines' },
      tool_response: { stdout: 'one\ntwo\nthree\nfour', stderr: '', interrupted: false },
    });
    assert.equal(code, 0);
    const result = received.find((m) => m.type === 'tool_result');
    assert.ok(result, 'the bridge got a tool_result');
    assert.equal(result.content, '$ printf lines\none\ntwo\nthree\n... (4 lines)');
  });

  it('PreToolUse in approval mode denies a rejected tool with the current fields', async () => {
    received.length = 0;
    answer = { type: 'approval_response', decision: 'block' };
    const { code, stdout } = await run('pre-tool-use.js', {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf build' },
    }, { POLPO_APPROVE: '1' });
    assert.equal(code, 0);
    assert.equal(received[0].type, 'approval_request');
    assert.deepEqual(JSON.parse(stdout), denyDecision('Rejected via Polpo'));
  });

  it('PreToolUse in approval mode prints nothing when the tool is allowed', async () => {
    answer = { type: 'approval_response', decision: 'allow' };
    const { code, stdout } = await run('pre-tool-use.js', {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'ls' },
    }, { POLPO_APPROVE: '1' });
    assert.equal(code, 0);
    assert.equal(stdout, '');
  });
});
