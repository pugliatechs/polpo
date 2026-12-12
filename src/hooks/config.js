'use strict';

/**
 * The Claude Code hook settings `polpo hooks` prints.
 *
 * Claude Code reads hooks as event name -> list of matcher groups, each with
 * its own `hooks` list of handlers ({type, command, ...}). A group without a
 * `matcher` runs for every tool, notification type or session source;
 * UserPromptSubmit and Stop take no matcher at all.
 */

const path = require('path');

const HOOKS_DIR = __dirname;

function commandHandler(command, extra = {}) {
  return { type: 'command', command, ...extra };
}

function group(handler) {
  return [{ hooks: [handler] }];
}

function nodeScript(hooksDir, name, env = '') {
  return `${env}node ${path.join(hooksDir, name)}`;
}

/**
 * The hooks that report what a desk session does to polpo. With
 * `approve` the PreToolUse hook waits for an answer from the phone
 * (POLPO_APPROVE=1) instead of only reporting.
 */
function monitorHooks(hooksDir = HOOKS_DIR, { approve = false } = {}) {
  return {
    hooks: {
      PreToolUse: group(commandHandler(
        nodeScript(hooksDir, 'pre-tool-use.js', approve ? 'POLPO_APPROVE=1 ' : ''))),
      PostToolUse: group(commandHandler(nodeScript(hooksDir, 'post-tool-use.js'))),
      Notification: group(commandHandler(nodeScript(hooksDir, 'notification.js'))),
      UserPromptSubmit: group(commandHandler(nodeScript(hooksDir, 'user-prompt-submit.js'))),
    },
  };
}

/** The hooks that deliver messages to desk sessions (desk-inbox.sh). */
function deskInboxHook(hooksDir = HOOKS_DIR) {
  const entry = () => group(commandHandler(path.join(hooksDir, 'desk-inbox.sh'), {
    asyncRewake: true,
    // The script stops waiting at 3500 s, under this limit.
    timeout: 3600,
  }));
  // Stop: after each turn. SessionStart: as soon as a session opens or is
  // resumed, so a reloaded VSCode window takes messages before its next
  // turn.
  return { hooks: { SessionStart: entry(), Stop: entry() } };
}

module.exports = { monitorHooks, deskInboxHook };
