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
const { getSocketPath, bridgeDir } = require('../src/hooks/client');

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

  let savedBridgeDir;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polpo-hook-config-'));
    savedBridgeDir = process.env.POLPO_BRIDGE_DIR;
    process.env.POLPO_BRIDGE_DIR = path.join(dir, 'bridges');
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
    if (savedBridgeDir === undefined) delete process.env.POLPO_BRIDGE_DIR;
    else process.env.POLPO_BRIDGE_DIR = savedBridgeDir;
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

describe('bridge directory', () => {
  let root;
  const saved = {};
  const KEYS = ['POLPO_BRIDGE_DIR', 'XDG_RUNTIME_DIR', 'HOME'];

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'polpo-bridge-dir-'));
    for (const k of KEYS) saved[k] = process.env[k];
  });

  after(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  function env(vars) {
    for (const k of KEYS) delete process.env[k];
    Object.assign(process.env, vars);
  }

  const mode = (p) => fs.statSync(p).mode & 0o777;

  it('uses $XDG_RUNTIME_DIR/polpo and makes it private', () => {
    const runtime = path.join(root, 'run');
    fs.mkdirSync(runtime);
    env({ XDG_RUNTIME_DIR: runtime, HOME: path.join(root, 'home') });
    assert.equal(bridgeDir(), path.join(runtime, 'polpo'));
    assert.equal(mode(path.join(runtime, 'polpo')), 0o700);
    assert.equal(path.dirname(getSocketPath('/some/project')), path.join(runtime, 'polpo'));
    assert.match(path.basename(getSocketPath('/some/project')), /^polpo-[0-9a-f]{12}\.sock$/);
  });

  it('falls back to ~/.config/polpo/bridges without a usable runtime directory', () => {
    const home = path.join(root, 'home2');
    env({ XDG_RUNTIME_DIR: path.join(root, 'missing'), HOME: home });
    assert.equal(bridgeDir(), path.join(home, '.config', 'polpo', 'bridges'));
    assert.ok(!fs.existsSync(path.join(root, 'missing')), 'a missing runtime directory is not created');
    env({ HOME: home });
    assert.equal(bridgeDir(), path.join(home, '.config', 'polpo', 'bridges'));
  });

  it('honours POLPO_BRIDGE_DIR and closes it to other accounts', () => {
    const own = path.join(root, 'own');
    fs.mkdirSync(own, { mode: 0o755 });
    fs.chmodSync(own, 0o777);
    env({ POLPO_BRIDGE_DIR: own, XDG_RUNTIME_DIR: root });
    assert.equal(bridgeDir(), own);
    assert.equal(mode(own), 0o700);
  });

  it('refuses a symlink in place of the directory', () => {
    const real = path.join(root, 'real');
    const link = path.join(root, 'link');
    fs.mkdirSync(real);
    fs.symlinkSync(real, link);
    env({ POLPO_BRIDGE_DIR: link });
    assert.throws(() => bridgeDir(), /not a directory/);
    assert.throws(() => getSocketPath('/x'), /not a directory/);
  });

  it('refuses a directory another account owns', { skip: typeof process.getuid !== 'function' || process.getuid() === 0 }, () => {
    // / is root's: a non-root test run cannot own it.
    env({ POLPO_BRIDGE_DIR: '/' });
    assert.throws(() => bridgeDir(), /belongs to another account/);
  });

  it('refuses a socket path too long for a Unix socket, naming the fix', () => {
    const deep = path.join(root, 'd'.repeat(110 - root.length > 0 ? 110 - root.length : 1));
    env({ POLPO_BRIDGE_DIR: deep });
    assert.throws(() => getSocketPath('/x'), /longer than 103 bytes; set POLPO_BRIDGE_DIR/);
  });

  it('keeps no hook file in a shared temporary directory', () => {
    for (const f of fs.readdirSync(HOOKS_DIR).filter((n) => n.endsWith('.js'))) {
      const src = fs.readFileSync(path.join(HOOKS_DIR, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      assert.ok(!src.includes("'/tmp"), `${f} names /tmp`);
      assert.ok(!src.includes('`/tmp'), `${f} names /tmp`);
    }
  });
});
