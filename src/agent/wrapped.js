/**
 * WrappedAgent — Spawns and controls a claude CLI process.
 *
 * This is the core of the "work from your phone" workflow:
 *   Phone → Polpo Hub → WrappedAgent → claude CLI → codebase
 *
 * The agent spawns `claude` with --input-format stream-json --output-format stream-json,
 * giving full bidirectional control over the conversation. Prompts from the phone
 * are written to claude's stdin; claude's responses stream back to the phone in real-time.
 *
 * Supports:
 *   - Starting new sessions in any project directory
 *   - Resuming existing sessions (--resume <session-id>)
 *   - Multi-turn conversations (process stays alive between prompts)
 *   - Real-time streaming of text, tool calls, and tool results
 *   - Abort (kill the claude process)
 */

const { spawn } = require('child_process');
const WebSocket = require('ws');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { logPrefix } = require('./log-prefix');
const { parseTabContext } = require('./tab-context');
const { agentEnv } = require('../util/agent-env');

const DEFAULT_SERVER = 'ws://127.0.0.1:7890';
const CHROME_TOOL_PREFIX = 'mcp__claude-in-chrome__';
const UPLOAD_DIR = path.join(os.tmpdir(), 'polpo-uploads');
const APPROVAL_CALL_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * What a browser session's agent is told about polpo's guard. The sites
 * are host names polpo has already checked.
 */
function browserInstructions(sites) {
  return [
    'Browser rules set by polpo, the tool that runs this session for the user:',
    '- Use the browser only on these sites: ' + sites.join(', ') + '. polpo refuses to navigate anywhere else, and refuses to read a tab that is on another site.',
    '- Reading, scrolling, screenshots and filling form fields are free on these sites. A click, a key press, or text typed with a newline commits something: polpo puts it to the user unless a grant covers the site.',
    '- To commit a form: fill it, take a screenshot with computer {"action": "screenshot", "save_to_disk": true}, then call polpo_request_browser_grant with the site, the purpose, the steps you will take, the minutes you need and the screenshot path. Wait for the answer, and follow it.',
    '- Send each action that follows a navigation or a click on a tab as a separate call, not in the same browser_batch: until the result says where the tab is, polpo does not know the page and refuses the batch.',
    '- Never type passwords, one-time codes or other credentials. If a site shows a login page or logs you out, stop and report it.',
  ].join('\n');
}

/**
 * Settings polpo adds to an isolated session (a campaign's).
 *
 * Any other CLI session of the same OS user can message a session on this
 * machine (cross-session messaging), and polpo would neither see nor record
 * it; an isolated
 * session takes text only from polpo, so it refuses those messages.
 *
 * The CLI adds a co-author line to the agent's commits by default; a
 * campaign's commits are yours, judged by your verdicts, so polpo turns it
 * off unless POLPO_CAMPAIGN_ATTRIBUTION=1 keeps the CLI's default.
 */
function isolatedSettings(env) {
  const out = { crossSessionInbound: 'refuse' };
  if ((env || {}).POLPO_CAMPAIGN_ATTRIBUTION !== '1') out.attribution = { commit: '', pr: '' };
  return out;
}

class WrappedAgent {
  constructor(options = {}) {
    this.serverUrl = options.serverUrl || process.env.POLPO_SERVER || DEFAULT_SERVER;
    this.token = options.token || process.env.POLPO_TOKEN || null;
    this.name = options.name || `Session (${path.basename(options.cwd || process.cwd())})`;
    this.type = options.type || 'terminal';
    this.project = options.project || path.basename(options.cwd || process.cwd());
    // Origin tag ('mind:<goal>', 'gateway:<client>', 'mind-reasoner').
    // Sent at registration rather than patched on afterwards: the
    // instance:registered event fires inside register(), so a source
    // applied later is invisible to anything listening for that event,
    // which is how the mind's own reasoner ended up as a card in the
    // dashboard sidebar despite being filtered everywhere else.
    this.source = options.source || null;
    // How the most recent assistant message ended ('end_turn',
    // 'tool_use', 'refusal', ...). Reported with the idle status.
    this._lastStopReason = null;
    this.cwd = options.cwd || process.cwd();
    this.resumeSessionId = options.resumeSessionId || null;
    this.model = options.model || null;
    this.permissionMode = options.permissionMode || 'default';
    // Claude's own permission mode (--permission-mode), carried over from
    // the session when polpo takes one over, so the session keeps the mode
    // it had at the desk. Whatever that mode still asks about goes to
    // polpo's approval prompt as usual.
    this.claudePermissionMode = options.claudePermissionMode || null;
    this.claudeBinary = options.claudeBinary || 'claude';
    // A browser session: { sites, cli: { allowedTools, askTools,
    // disallowedTools } }, built by polpo's browser guard. Only a session
    // the gateway opened with browser.sites has one; nothing else gets
    // --chrome.
    this.browser = options.browser || null;
    // A session that must not load the operator's settings files (a
    // campaign's): see _isolatedArgs().
    this.isolateSettings = options.isolateSettings === true;
    // Ids of the browser tool calls whose results are still to come.
    this._browserToolUses = new Set();

    // Hub connection state
    this.instanceId = null;
    this.ws = null;
    this.reconnectTimer = null;
    this.stopping = false;

    // Claude process state
    this.claude = null;
    // Processes stopped by releaseProcess(); their late output and exit
    // are ignored.
    this._released = new WeakSet();
    this.claudeSessionId = null;
    this.busy = false;
    this.outputBuffer = '';
    // Background work (a backgrounded Bash command, a background agent)
    // the CLI reports as still running, from its background_tasks_changed
    // messages. When it finishes, the CLI starts a turn on its own to
    // report on it, so a caller that ends the run at the first idle loses
    // that report. Watchers (ambient) and tasks a tool call waits for
    // (awaited) never produce such a turn, so they are left out.
    this._backgroundTasks = new Set();
    // Every task id ever counted above for the current process. A
    // finishing task can leave the set before or after its notification,
    // and foreground commands get notifications too, so this is what
    // tells a notification that will start a turn from one that will not.
    this._followUpTaskIds = new Set();

    // Permission server path for MCP-based approval
    this.permissionServerPath = path.join(__dirname, 'permission-server.js');
  }

  // --- Hub registration ---

  async register() {
    const apiBase = this.serverUrl
      .replace('ws://', 'http://')
      .replace('wss://', 'https://');
    const body = JSON.stringify({
      name: this.name,
      type: this.type,
      project: this.project,
      cwd: this.cwd,
      source: this.source,
    });

    return new Promise((resolve, reject) => {
      const reqUrl = new URL('/api/instances', apiBase);
      const headers = {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      };
      if (this.token) {
        headers['Authorization'] = `Bearer ${this.token}`;
      }
      const req = http.request(
        reqUrl,
        {
          method: 'POST',
          headers,
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () => {
            if (res.statusCode < 200 || res.statusCode >= 300) {
              reject(new Error(`Registration failed (${res.statusCode}): ${data}`));
              return;
            }
            try {
              const result = JSON.parse(data);
              if (!result.id) {
                reject(new Error('Registration response missing instance id'));
                return;
              }
              this.instanceId = result.id;
              resolve(result);
            } catch (e) {
              reject(new Error('Failed to parse registration response'));
            }
          });
        }
      );
      req.on('error', reject);
      req.write(body);
      req.end();
    });
  }

  // --- WebSocket connection to hub ---

  connectToHub() {
    if (!this.instanceId) throw new Error('Must register before connecting');

    let wsUrl = `${this.serverUrl}?role=agent&instanceId=${this.instanceId}`;
    // The token goes in a header: a URL ends up in logs.
    this.ws = new WebSocket(wsUrl, this.token ? { headers: { Authorization: `Bearer ${this.token}` } } : undefined);

    this.ws.on('open', () => {
      this._log('Connected to hub');
      this._sendToHub({
        type: 'status',
        status: this.busy ? 'busy' : 'idle',
        backgroundTasks: this._backgroundTasks.size,
      });
    });

    this.ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw);
        this._handleHubMessage(msg);
      } catch (e) {}
    });

    this.ws.on('close', () => {
      if (this.stopping) return;
      this._log('Disconnected from hub, reconnecting...');
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => this.connectToHub(), 3000);
    });

    this.ws.on('error', () => {});
  }

  _sendToHub(msg) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  // --- Handle messages from phone (via hub) ---

  _handleHubMessage(msg) {
    switch (msg.type) {
      case 'prompt':
        this.sendPrompt(msg.text, msg.attachments);
        break;
      case 'abort':
        this.abort();
        break;
      case 'approve':
        // Permissions are now handled by the MCP permission server
        // via the hub's /api/permission-request endpoint. No action needed here.
        break;
      case 'reject':
        break;
    }
  }

  // --- Claude CLI process management ---

  /**
   * CLI arguments of a browser session. The `ask` rules (the whole
   * browser server and each tool) are what make every browser call reach
   * polpo's guard: without them the CLI lets these tools through in auto
   * mode without asking. They hold in every
   * permission mode, and a project's settings cannot override them.
   * --strict-mcp-config keeps the operator's own MCP servers out of a
   * session driven from outside; the explicit --permission-mode keeps a
   * project's defaultMode from changing it.
   */
  _browserArgs() {
    const cli = this.browser.cli || {};
    const args = ['--chrome', '--strict-mcp-config', '--permission-mode', this.claudePermissionMode || 'default'];
    if (Array.isArray(cli.allowedTools) && cli.allowedTools.length) args.push('--allowedTools', ...cli.allowedTools);
    if (Array.isArray(cli.disallowedTools) && cli.disallowedTools.length) args.push('--disallowedTools', ...cli.disallowedTools);
    args.push('--settings', JSON.stringify(Object.assign({
      permissions: { ask: Array.isArray(cli.askTools) ? cli.askTools : [], disableBypassPermissionsMode: 'disable' },
    }, this.isolateSettings ? isolatedSettings(process.env) : {})));
    args.push('--append-system-prompt', browserInstructions(this.browser.sites || []));
    return args;
  }

  /**
   * CLI arguments of a session that loads none of the settings files
   * (user, project, local). Their `allow` rules are the operator's at the
   * desk, and the CLI applies them before it asks polpo, so a campaign
   * would run `git push` or `ssh` to a server without anyone seeing it. With
   * none loaded, everything the permission mode does not allow comes to
   * polpo. --strict-mcp-config keeps the operator's MCP servers out as well;
   * --settings, which still applies, turns bypass mode off and sets what
   * isolatedSettings() adds. A browser session already has both flags.
   */
  _isolatedArgs() {
    const args = ['--setting-sources', ''];
    if (!this.browser) {
      args.push('--strict-mcp-config');
      args.push('--settings', JSON.stringify(Object.assign({
        permissions: { disableBypassPermissionsMode: 'disable' },
      }, isolatedSettings(process.env))));
    }
    return args;
  }

  /**
   * Load the settings files or not, for the next process. Like a change of
   * permission mode, it releases the running one.
   */
  setIsolateSettings(on) {
    const next = on === true;
    if (next === this.isolateSettings) return;
    this.isolateSettings = next;
    this.releaseProcess();
  }

  spawnClaude() {
    const args = [
      '--output-format', 'stream-json',
      '--input-format', 'stream-json',
      '--verbose',
    ];

    if (this.resumeSessionId) {
      args.push('--resume', this.resumeSessionId);
    }

    if (this.model) {
      args.push('--model', this.model);
    }

    if (this.permissionMode === 'bypass' && !this.browser && !this.isolateSettings) {
      args.push('--dangerously-skip-permissions');
    } else {
      // Use the MCP permission server for interactive approval from the phone.
      // Write config to a temp file so there are no inline-JSON parsing issues.
      const permissionServerPath = path.join(__dirname, 'permission-server.js');
      const mcpConfigObj = {
        mcpServers: {
          polpo: {
            command: process.execPath,
            args: [permissionServerPath],
            // claude aborts an MCP call that is silent for 30 minutes
            // unless the server sets its own timeout. An approval in a
            // campaign waits for you as long as it takes; the hub still
            // denies an ordinary one after five minutes.
            timeout: APPROVAL_CALL_TIMEOUT_MS,
            env: {
              POLPO_INSTANCE_ID: this.instanceId,
              POLPO_HUB_URL: this.serverUrl
                .replace('ws://', 'http://')
                .replace('wss://', 'https://'),
              ...(this.token ? { POLPO_AUTH_TOKEN: this.token } : {}),
              // Offers polpo_request_browser_grant next to polpo_approve.
              ...(this.browser ? { POLPO_BROWSER: '1' } : {}),
            },
          },
        },
      };
      const mcpConfigPath = path.join(os.tmpdir(), `polpo-mcp-${this.instanceId}.json`);
      fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpConfigObj, null, 2), { mode: 0o600 });
      this._log(`MCP config written to ${mcpConfigPath}`);
      if (this.browser) {
        args.push(...this._browserArgs());
      } else if (this.claudePermissionMode) {
        args.push('--permission-mode', this.claudePermissionMode);
      }
      if (this.isolateSettings) args.push(...this._isolatedArgs());
      args.push('--permission-prompt-tool', 'mcp__polpo__polpo_approve');
      args.push('--mcp-config', mcpConfigPath);
    }

    this._log(`Spawning: ${this.claudeBinary} ${args.join(' ')}`);

    // Ensure claude uses the same node version as the server process
    // to avoid compatibility issues with newer system node versions.
    const nodeDir = path.dirname(process.execPath);
    const env = agentEnv();
    if (!env.PATH || !env.PATH.startsWith(nodeDir)) {
      env.PATH = nodeDir + ':' + (env.PATH || '');
    }

    const proc = spawn(this.claudeBinary, args, {
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    });
    this.claude = proc;
    // The CLI reports background tasks per process and sends nothing at
    // startup, so a new process starts from an empty set.
    this._resetBackgroundTasks();

    // Parse stdout as newline-delimited JSON
    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      if (this._released.has(proc)) return;
      try {
        const msg = JSON.parse(line);
        this._handleClaudeMessage(msg);
      } catch (e) {
        // Not JSON — forward as raw output
        this._sendToHub({
          type: 'output',
          content: line,
          contentType: 'text',
        });
      }
    });

    // Capture stderr for debugging
    const stderrRl = readline.createInterface({ input: proc.stderr });
    stderrRl.on('line', (line) => {
      if (line.trim()) {
        this._log(`[claude stderr] ${line}`);
      }
    });

    proc.on('exit', (code) => {
      this._log(`Claude process exited (code ${code})`);
      // Released on purpose: already detached, and a newer process may be
      // running by now. No "[session ended]" line.
      if (this._released.has(proc)) return;
      this.claude = null;
      this.busy = false;
      this._resetBackgroundTasks();
      this._sendToHub({ type: 'status', status: 'idle' });
      this._sendToHub({
        type: 'output',
        content: `[session ended — code ${code}]`,
        contentType: 'text',
      });

      // Clean exit with no active prompts — stop the agent entirely
      if (code === 0 && !this.busy) {
        this._log('Claude exited cleanly, shutting down agent');
        this.stop();
      }
    });

    proc.on('error', (err) => {
      this._log(`Claude process error: ${err.message}`);
      this._sendToHub({
        type: 'output',
        content: `[error: ${err.message}]`,
        contentType: 'text',
      });
    });
  }

  // --- Handle messages from claude CLI ---

  _handleClaudeMessage(msg) {
    switch (msg.type) {
      case 'system': {
        if (msg.subtype === 'init') {
          this.claudeSessionId = msg.session_id;
          this._log(`Session: ${msg.session_id} (instance ${this.instanceId}, model: ${msg.model})`);

          // Bridge session_info to the hub so the dashboard can dedup
          this._sendToHub({
            type: 'session_info',
            sessionId: msg.session_id,
          });

          this._sendToHub({
            type: 'message',
            message: {
              role: 'system',
              content: JSON.stringify({
                subtype: 'init',
                session_id: msg.session_id,
                model: msg.model,
                tools: msg.tools,
              }),
              contentType: 'json',
            },
          });
        } else if (msg.subtype === 'background_tasks_changed') {
          // The full live set after each change: replace, never merge.
          const next = new Set();
          for (const t of Array.isArray(msg.tasks) ? msg.tasks : []) {
            if (!t || typeof t.task_id !== 'string' || !t.task_id) continue;
            if (t.ambient === true || t.awaited === true) continue;
            next.add(t.task_id);
            this._followUpTaskIds.add(t.task_id);
          }
          this._backgroundTasks = next;
        } else if (msg.subtype === 'task_notification') {
          // A background task finished. If the agent is idle, the CLI now
          // starts a turn of its own to report on it; mark it busy so the
          // hub, and a runner waiting on that turn, see it begin. One that
          // finishes mid-turn is folded into that turn, nothing to do.
          if (!this.busy && this.claude
              && typeof msg.task_id === 'string' && this._followUpTaskIds.has(msg.task_id)) {
            this.busy = true;
            this._sendToHub({ type: 'status', status: 'busy' });
          }
        }
        break;
      }

      case 'assistant': {
        // Remember how the latest assistant message ended. 'refusal'
        // means a guardrail stopped it; the turn still ends with an
        // ordinary 'result', so without this the hub cannot tell a
        // blocked agent from a finished one.
        if (msg.message && typeof msg.message.stop_reason === 'string') {
          this._lastStopReason = msg.message.stop_reason;
        }
        const content = msg.message && msg.message.content;
        if (!Array.isArray(content)) break;

        for (const block of content) {
          if (block.type === 'text') {
            this._sendToHub({
              type: 'message',
              message: {
                role: 'assistant',
                content: block.text,
                contentType: 'text',
              },
            });
          } else if (block.type === 'tool_use') {
            // Only these calls' results carry a Tab Context polpo trusts.
            if (this.browser && typeof block.name === 'string' && block.name.indexOf(CHROME_TOOL_PREFIX) === 0 && block.id) {
              this._browserToolUses.add(block.id);
            }
            this.busy = true;
            this._sendToHub({ type: 'status', status: 'busy' });
            this._sendToHub({
              type: 'message',
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  type: 'tool_use',
                  name: block.name,
                  input: block.input,
                  id: block.id,
                }),
                contentType: 'tool_use',
              },
            });
          }
        }
        break;
      }

      case 'user': {
        // Tool results from claude's internal tool execution
        const content = msg.message && msg.message.content;
        if (!Array.isArray(content)) break;

        for (const block of content) {
          if (block.type === 'tool_result') {
            // Where each browser tab is now, from the full result: the
            // copy below is cut, and the Tab Context block comes last.
            // Only from a Claude in Chrome call's result: any other tool's
            // result (a fetched page, a file) could carry a forged block.
            // A successful result without a readable block leaves polpo not
            // knowing any page: it says so rather than keep a stale one.
            if (this.browser && this._browserToolUses.delete(block.tool_use_id)) {
              const tabs = parseTabContext(block.content);
              if (tabs) this._sendToHub({ type: 'browser_tabs', tabs });
              else if (!block.is_error) this._sendToHub({ type: 'browser_tabs', tabs: null });
            }
            const resultText = typeof block.content === 'string'
              ? block.content
              : JSON.stringify(block.content);
            // Truncate long tool results for the phone
            const truncated = resultText.length > 2000
              ? resultText.slice(0, 2000) + `\n... (${resultText.length} chars)`
              : resultText;
            this._sendToHub({
              type: 'message',
              message: {
                role: 'tool',
                content: truncated,
                contentType: 'tool_result',
                toolUseId: block.tool_use_id,
                isError: block.is_error || false,
              },
            });
          }
        }
        break;
      }

      case 'result': {
        this.busy = false;
        const stopReason = (typeof msg.stop_reason === 'string' && msg.stop_reason)
          || this._lastStopReason
          || null;
        this._lastStopReason = null;
        // A non-zero count means this turn is not the agent's last word:
        // it will continue on its own when that work finishes.
        this._sendToHub({
          type: 'status',
          status: 'idle',
          stopReason: stopReason,
          backgroundTasks: this._backgroundTasks.size,
        });
        if (msg.result) {
          this._sendToHub({
            type: 'message',
            message: {
              role: 'system',
              content: JSON.stringify({
                type: 'turn_complete',
                result: msg.result,
                num_turns: msg.num_turns,
                session_id: msg.session_id,
              }),
              contentType: 'turn_complete',
            },
          });
        }
        break;
      }

    }
  }

  // --- Public API ---

  /**
   * Send a prompt to the claude process.
   * If no process is running, spawns one (resuming if a session ID is available).
   */
  sendPrompt(text, attachments) {
    if (!this.claude) {
      // Auto-resume if we have a session ID from a previous turn
      if (this.claudeSessionId && !this.resumeSessionId) {
        this.resumeSessionId = this.claudeSessionId;
      }
      this.spawnClaude();
    }

    this.busy = true;
    this._sendToHub({ type: 'status', status: 'busy' });

    // Build content: plain string or multimodal content array
    const content = this._buildContent(text, attachments);

    // Write to claude's stdin
    const input = JSON.stringify({
      type: 'user',
      message: { role: 'user', content },
    }) + '\n';

    if (this.claude && this.claude.stdin.writable) {
      this.claude.stdin.write(input);
    }
  }

  _buildContent(text, attachments) {
    if (!attachments || attachments.length === 0) return text;

    const blocks = [];
    const TEXT_INLINE_LIMIT = 100 * 1024; // inline text files up to 100KB

    for (const att of attachments) {
      // Validate attachment path is within the upload directory
      const resolvedPath = path.resolve(att.path || '');
      if (!resolvedPath.startsWith(UPLOAD_DIR + path.sep)) {
        this._log(`Rejected attachment with path outside upload dir: ${att.path}`);
        blocks.push({ type: 'text', text: `[Rejected attachment: invalid path]` });
        continue;
      }

      const isImage = att.mediaType && att.mediaType.startsWith('image/');
      const isPdf = att.mediaType === 'application/pdf'
        || (att.filename || '').toLowerCase().endsWith('.pdf');
      const isText = this._isTextFile(att.filename, att.mediaType);

      if (isImage) {
        try {
          const data = fs.readFileSync(att.path).toString('base64');
          blocks.push({
            type: 'image',
            source: {
              type: 'base64',
              media_type: att.mediaType,
              data,
            },
          });
        } catch (err) {
          this._log(`Failed to read attachment ${att.path}: ${err.message}`);
          blocks.push({ type: 'text', text: `[Failed to attach image: ${att.filename}]` });
        }
      } else if (isPdf) {
        try {
          const data = fs.readFileSync(att.path).toString('base64');
          blocks.push({
            type: 'document',
            source: {
              type: 'base64',
              media_type: 'application/pdf',
              data,
            },
          });
        } catch (err) {
          this._log(`Failed to read PDF ${att.path}: ${err.message}`);
          blocks.push({ type: 'text', text: `[Failed to attach PDF: ${att.filename}]` });
        }
      } else if (isText) {
        // Inline small text files so Claude sees them without a tool call
        try {
          const stat = fs.statSync(att.path);
          if (stat.size <= TEXT_INLINE_LIMIT) {
            const content = fs.readFileSync(att.path, 'utf8');
            blocks.push({
              type: 'text',
              text: `--- ${att.filename} ---\n${content}\n--- end ${att.filename} ---`,
            });
          } else {
            blocks.push({
              type: 'text',
              text: `[Attached file: ${att.path} (${(stat.size / 1024).toFixed(0)}KB)] — use the Read tool to view its contents`,
            });
          }
        } catch (err) {
          this._log(`Failed to read attachment ${att.path}: ${err.message}`);
          blocks.push({ type: 'text', text: `[Failed to read file: ${att.filename}]` });
        }
      } else {
        // Binary / large files: reference by path
        blocks.push({
          type: 'text',
          text: `[Attached file: ${att.path}] — use the Read tool to view its contents`,
        });
      }
    }

    // Add the user's text prompt
    if (text) {
      blocks.push({ type: 'text', text });
    }

    return blocks;
  }

  _isTextFile(filename, mediaType) {
    if (mediaType && mediaType.startsWith('text/')) return true;
    if (mediaType === 'application/json' || mediaType === 'application/xml') return true;
    const ext = (filename || '').split('.').pop().toLowerCase();
    const textExts = new Set([
      'txt', 'md', 'markdown', 'rst', 'csv', 'tsv', 'log',
      'json', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env',
      'xml', 'html', 'htm', 'css', 'svg',
      'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx',
      'py', 'rb', 'go', 'rs', 'java', 'kt', 'scala', 'clj',
      'c', 'h', 'cpp', 'hpp', 'cc', 'cs', 'swift', 'm',
      'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd',
      'sql', 'graphql', 'gql', 'proto',
      'dockerfile', 'makefile', 'cmake',
      'gitignore', 'dockerignore', 'editorconfig',
      'lock', 'sum', 'mod',
    ]);
    return textExts.has(ext);
  }

  /**
   * Abort the current task by killing the claude process.
   */
  abort() {
    if (this.claude) {
      this._log('Aborting...');
      this.claude.kill('SIGINT');
      // If still alive after 3s, force kill
      setTimeout(() => {
        if (this.claude) {
          this.claude.kill('SIGKILL');
        }
      }, 3000);
    }
  }

  /**
   * Start the agent: register with hub, connect WebSocket, spawn claude.
   */
  async start() {
    await this.register();
    this.connectToHub();
    this._log(`Registered as "${this.name}" (${this.instanceId})`);
    this._log('Waiting for prompts...');
    // Don't spawn claude yet — wait for the first prompt from the phone
  }

  /**
   * Stop the agent.
   */
  /**
   * Stop the claude process but keep this agent connected.
   *
   * Used when the session was picked up again elsewhere (VSCode after a
   * window reload): the running process holds a stale copy of the
   * conversation in memory. The next prompt spawns claude with --resume,
   * which reads the transcript as it is now.
   */
  releaseProcess() {
    const proc = this.claude;
    if (!proc) return;
    // Detach first, so a prompt arriving before the process has exited
    // starts a new one instead of writing into the old one.
    this._released.add(proc);
    this.claude = null;
    this.busy = false;
    this._resetBackgroundTasks();
    this._sendToHub({ type: 'status', status: 'idle' });
    proc.kill('SIGTERM');
  }

  /**
   * Change Claude's permission mode for the next process. A running
   * process keeps the mode it was started with, so it is released and
   * the next prompt starts one in the new mode.
   */
  setClaudePermissionMode(mode) {
    const next = mode || null;
    if (next === this.claudePermissionMode) return;
    this.claudePermissionMode = next;
    this.releaseProcess();
  }

  stop() {
    if (this.stopping) return;
    this.stopping = true;
    clearTimeout(this.reconnectTimer);
    if (this.claude) this.claude.kill('SIGTERM');
    if (this.ws) this.ws.close();
  }

  _resetBackgroundTasks() {
    this._backgroundTasks = new Set();
    this._followUpTaskIds = new Set();
  }

  _log(msg) {
    console.error(`${logPrefix('wrapped-agent')} ${msg}`);
  }
}

/**
 * Run a wrapped agent from the CLI.
 */
async function runWrapped(options = {}) {
  const agent = new WrappedAgent(options);
  await agent.start();

  // Also allow local stdin for testing
  if (process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      if (line.trim()) {
        agent.sendPrompt(line.trim());
      }
    });
    console.error(`${logPrefix('wrapped-agent')} Local stdin active — type prompts here or use phone`);
  }

  let shuttingDown = false;
  function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`${logPrefix('wrapped-agent')} Shutting down...`);
    agent.stop();
    process.exit(0);
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return agent;
}

module.exports = { WrappedAgent, runWrapped, browserInstructions, isolatedSettings };
