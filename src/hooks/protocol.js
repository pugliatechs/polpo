'use strict';

/**
 * What polpo's hook scripts read from and write to Claude Code.
 */

/** The PreToolUse output that stops a tool call. */
function denyDecision(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

/**
 * The text of a tool's result from PostToolUse input. Claude Code sends it
 * as `tool_response`: a string for a failed call, an object otherwise (Bash
 * gives {stdout, stderr, ...}). Returns '' when there is no text to show.
 */
function toolResultText(hookData) {
  const res = hookData && hookData.tool_response;
  if (typeof res === 'string') return res;
  if (!res || typeof res !== 'object') return '';
  return [res.stdout, res.stderr]
    .filter((part) => typeof part === 'string' && part.length > 0)
    .join('\n');
}

module.exports = { denyDecision, toolResultText };
