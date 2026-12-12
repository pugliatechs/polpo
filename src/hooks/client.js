/**
 * Polpo Hook Client
 *
 * Shared library used by hook scripts to communicate with the bridge daemon.
 * Auto-starts the bridge if it's not running.
 */

const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const BRIDGE_PATH = path.join(__dirname, 'bridge.js');
const BRIDGE_START_TIMEOUT = 5000; // 5s to start
const BRIDGE_START_POLL = 200; // poll interval
// A Unix socket path fits in 104 bytes on macOS and 108 on Linux, NUL included.
const MAX_SOCKET_PATH = 103;

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/**
 * The directory that holds the bridges' sockets, state and logs: only this
 * account may use it. POLPO_BRIDGE_DIR, else $XDG_RUNTIME_DIR/polpo, else
 * ~/.config/polpo/bridges. A shared directory such as /tmp would let another
 * account create a bridge's socket first and get what the hooks send.
 * Throws when the directory is not this account's private directory.
 */
function bridgeDir() {
  const runtime = process.env.XDG_RUNTIME_DIR;
  const dir = process.env.POLPO_BRIDGE_DIR
    || (runtime && isDir(runtime) ? path.join(runtime, 'polpo') : null)
    || path.join(os.homedir(), '.config', 'polpo', 'bridges');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`bridge directory ${dir} is not a directory`);
  if (typeof process.getuid === 'function') {
    if (st.uid !== process.getuid()) throw new Error(`bridge directory ${dir} belongs to another account`);
    if (st.mode & 0o077) fs.chmodSync(dir, 0o700);
  }
  return dir;
}

/**
 * Compute the Unix socket path for a given working directory.
 */
function getSocketPath(cwd) {
  const hash = crypto.createHash('md5').update(cwd).digest('hex').slice(0, 12);
  const socketPath = path.join(bridgeDir(), `polpo-${hash}.sock`);
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH) {
    throw new Error(`bridge socket path ${socketPath} is longer than ${MAX_SOCKET_PATH} bytes; set POLPO_BRIDGE_DIR to a shorter private directory`);
  }
  return socketPath;
}

/**
 * Check if the bridge is running by attempting a ping on the Unix socket.
 */
function isBridgeRunning(socketPath) {
  return new Promise((resolve) => {
    const client = net.connect(socketPath);
    const timeout = setTimeout(() => {
      client.destroy();
      resolve(false);
    }, 1000);

    client.on('connect', () => {
      client.write(JSON.stringify({ type: 'ping' }) + '\n');
      let buf = '';
      client.on('data', (chunk) => {
        buf += chunk.toString();
        if (buf.includes('\n')) {
          clearTimeout(timeout);
          client.end();
          resolve(true);
        }
      });
    });

    client.on('error', () => {
      clearTimeout(timeout);
      resolve(false);
    });
  });
}

/**
 * Start the bridge daemon in the background.
 */
function startBridge(options = {}) {
  const args = [BRIDGE_PATH];
  if (options.name) args.push('--name', options.name);
  if (options.type) args.push('--type', options.type);
  if (options.project) args.push('--project', options.project);
  if (options.cwd) args.push('--cwd', options.cwd);
  if (options.serverUrl) args.push('--server', options.serverUrl);
  if (options.socketPath) args.push('--socket', options.socketPath);
  if (options.token) args.push('--token', options.token);

  const logFile = (options.socketPath || path.join(bridgeDir(), 'bridge.sock')).replace(/\.sock$/, '.log');
  const out = fs.openSync(logFile, 'a', 0o600);

  const env = { ...process.env };
  if (options.token) {
    env.POLPO_TOKEN = options.token;
  }

  const child = spawn('node', args, {
    detached: true,
    stdio: ['ignore', out, out],
    env,
  });
  child.unref();
  return child.pid;
}

/**
 * Ensure the bridge is running, starting it if needed.
 * Returns the Unix socket path.
 */
async function ensureBridge(options = {}) {
  const cwd = options.cwd || process.cwd();
  const socketPath = options.socketPath || getSocketPath(cwd);

  if (await isBridgeRunning(socketPath)) {
    return socketPath;
  }

  // Start bridge
  startBridge({
    ...options,
    cwd,
    socketPath,
    serverUrl: options.serverUrl || process.env.POLPO_SERVER,
  });

  // Wait for it to come up
  const deadline = Date.now() + BRIDGE_START_TIMEOUT;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, BRIDGE_START_POLL));
    if (await isBridgeRunning(socketPath)) {
      return socketPath;
    }
  }

  throw new Error('Bridge failed to start within timeout');
}

/**
 * Connect to the bridge Unix socket.
 */
function connect(socketPath) {
  return new Promise((resolve, reject) => {
    const client = net.connect(socketPath);
    client.on('connect', () => resolve(client));
    client.on('error', reject);
  });
}

/**
 * Send a fire-and-forget message to the bridge.
 */
async function send(socketPath, msg) {
  const client = await connect(socketPath);
  client.write(JSON.stringify(msg) + '\n');
  // Give the socket a moment to flush before closing
  await new Promise((r) => setTimeout(r, 50));
  client.end();
}

/**
 * Send a message and wait for a response (used for approval flow).
 */
async function request(socketPath, msg, timeoutMs = 5 * 60 * 1000) {
  const client = await connect(socketPath);

  return new Promise((resolve, reject) => {
    let buffer = '';

    const timer = setTimeout(() => {
      client.end();
      // On timeout, allow the tool to proceed
      resolve({ type: 'approval_response', decision: 'allow', reason: 'timeout' });
    }, timeoutMs);

    client.write(JSON.stringify(msg) + '\n');

    client.on('data', (chunk) => {
      buffer += chunk.toString();
      const newline = buffer.indexOf('\n');
      if (newline !== -1) {
        clearTimeout(timer);
        try {
          const response = JSON.parse(buffer.slice(0, newline));
          client.end();
          resolve(response);
        } catch (e) {
          client.end();
          resolve({ type: 'approval_response', decision: 'allow', reason: 'parse_error' });
        }
      }
    });

    client.on('error', () => {
      clearTimeout(timer);
      resolve({ type: 'approval_response', decision: 'allow', reason: 'error' });
    });

    client.on('close', () => {
      clearTimeout(timer);
      // If we haven't resolved yet, allow
      resolve({ type: 'approval_response', decision: 'allow', reason: 'closed' });
    });
  });
}

/**
 * Read all of stdin and parse as JSON.
 * Returns the parsed object, or null if stdin is empty/invalid.
 */
function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => (data += chunk));
    process.stdin.on('end', () => {
      try {
        resolve(data.trim() ? JSON.parse(data) : null);
      } catch (e) {
        resolve(null);
      }
    });
    // If stdin is already closed or a TTY, resolve quickly
    if (process.stdin.isTTY) {
      resolve(null);
    }
  });
}

module.exports = {
  bridgeDir,
  getSocketPath,
  isBridgeRunning,
  startBridge,
  ensureBridge,
  connect,
  send,
  request,
  readStdin,
};
