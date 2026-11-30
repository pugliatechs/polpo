'use strict';

/**
 * The environment of a process polpo starts: an agent, or a campaign
 * gate that runs the repository's own scripts.
 *
 * A polpo started from inside a Claude Code session (its Bash tool, an
 * SDK app) inherits that session's variables. Passed on, they would let
 * every agent and gate post into that session's inbox, whose socket and
 * token they name, and make a Claude agent's transcript claim the parent's
 * entrypoint ('claude-vscode'), which polpo reads as the session being
 * picked up again in VSCode. Only variables that tie a process to that one
 * session go; the operator's own settings (CLAUDE_CONFIG_DIR, providers,
 * models) stay.
 */
const PARENT_SESSION_VARS = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_CHILD_NOTES_DIR',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_AGENT_SDK_VERSION',
  'CLAUDE_PID',
];

/**
 * A copy of `base` (process.env by default) without the parent session's
 * variables.
 * @param {object} [base]
 * @returns {object}
 */
function agentEnv(base) {
  const env = { ...(base || process.env) };
  for (const name of PARENT_SESSION_VARS) delete env[name];
  return env;
}

module.exports = { agentEnv, PARENT_SESSION_VARS };
