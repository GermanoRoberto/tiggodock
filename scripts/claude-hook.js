#!/usr/bin/env node
/**
 * Claude Code / AI Agent Hook for Tiggo (PreToolUse)
 * Sends tool permission requests to the local Tiggo HTTP server
 * (and automatically syncs across LAN to your paired Hackintosh / Windows PC).
 *
 * Allow  -> prints permissionDecision "allow" (Claude Code skips its own prompt)
 * Deny   -> prints permissionDecision "deny" (tool call is blocked)
 * Timeout / Tiggo off -> prints nothing, Claude Code asks in the terminal as usual
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = Number(process.env.TIGGO_PORT || 3847);
const HOST = '127.0.0.1';
const TOKEN_FILE = path.join(os.homedir(), '.tiggo', 'hook-token');

function decide(decision, reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: decision,
        permissionDecisionReason: reason
      }
    })
  );
  process.exit(0);
}

let token = '';
try {
  token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
} catch {
  process.exit(0); // Tiggo never ran: do not interfere
}

let stdinData = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (stdinData += chunk));
process.stdin.on('end', () => {
  let parsed = {};
  try {
    parsed = stdinData ? JSON.parse(stdinData) : {};
  } catch {
    parsed = {};
  }

  const toolName = parsed.tool_name || parsed.tool || 'Bash';
  const command =
    parsed.tool_input?.command ||
    parsed.tool_input?.cmd ||
    JSON.stringify(parsed.tool_input || {}).slice(0, 140) ||
    toolName;

  const payload = JSON.stringify({
    agent: 'Claude Code',
    project: path.basename(parsed.cwd || process.cwd()),
    command,
    detail: `Tool: ${toolName}`
  });

  const req = http.request(
    {
      hostname: HOST,
      port: PORT,
      path: '/api/agent/permission',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'X-Tiggo-Token': token
      },
      timeout: 125000
    },
    (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          const out = JSON.parse(body);
          if (out.decision === 'allow') decide('allow', 'Aprovado via Tiggo');
          if (out.decision === 'deny') decide('deny', 'Negado via Tiggo');
        } catch {}
        process.exit(0);
      });
    }
  );

  // If Tiggo is not running or times out, fall back to Claude Code's normal prompt
  req.on('timeout', () => {
    req.destroy();
    process.exit(0);
  });
  req.on('error', () => process.exit(0));
  req.write(payload);
  req.end();
});
