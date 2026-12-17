#!/usr/bin/env node
/**
 * Tiggo approval hook for AI coding agents.
 *   node agent-hook.js --agent claude       (Claude Code, PreToolUse)
 *   node agent-hook.js --agent codex        (OpenAI Codex CLI, PreToolUse)
 *   node agent-hook.js --agent gemini       (Gemini CLI, BeforeTool)
 *   node agent-hook.js --agent antigravity  (Google Antigravity app/IDE/CLI, PreToolUse)
 *
 * Sends the command to the local Tiggo (and to the paired PC over LAN) and waits
 * for "Permitir" / "Negar". If Tiggo is closed or nobody answers in 120 s it prints
 * nothing, so the agent falls back to its normal permission prompt.
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = Number(process.env.TIGGO_PORT || 3847);
const TOKEN_FILE = path.join(os.homedir(), '.tiggo', 'hook-token');

function argAgent(argv) {
  const i = argv.indexOf('--agent');
  const val = i !== -1 ? argv[i + 1] : process.env.TIGGO_AGENT;
  return ['claude', 'codex', 'gemini', 'antigravity'].includes(val) ? val : 'claude';
}

const AGENTS = {
  claude: { label: 'Claude Code' },
  codex: { label: 'Codex' },
  gemini: { label: 'Gemini CLI' },
  antigravity: { label: 'Antigravity' }
};

/** Pull tool name, command and folder out of each agent's stdin format. */
function parseInput(agent, input) {
  if (agent === 'antigravity') {
    const call = input.toolCall || {};
    const args = call.args || {};
    return {
      tool: call.name || 'run_command',
      command: args.CommandLine || JSON.stringify(args).slice(0, 300),
      cwd: input.cwd || (input.workspacePaths || [])[0] || process.cwd()
    };
  }
  const toolInput = input.tool_input || {};
  return {
    tool: input.tool_name || 'Bash',
    command: toolInput.command || toolInput.cmd || JSON.stringify(toolInput).slice(0, 300),
    cwd: input.cwd || process.cwd()
  };
}

/** Build each agent's "approve" / "deny" answer. null = say nothing (normal flow). */
function formatDecision(agent, decision) {
  const allow = decision === 'allow';
  const reason = allow ? 'Aprovado via Tiggo' : 'Negado via Tiggo';
  if (decision !== 'allow' && decision !== 'deny') return null;
  switch (agent) {
    case 'claude':
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } };
    case 'codex':
      // Codex documents only the deny form; on allow we stay silent and Codex continues.
      return allow ? null : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
    case 'gemini':
      return allow ? { decision: 'allow' } : { decision: 'deny', reason };
    case 'antigravity':
      // auto_approve skips Antigravity's own prompt (explicit user rules still apply)
      return allow ? { decision: 'auto_approve', reason } : { decision: 'deny', reason };
    default:
      return null;
  }
}

function main() {
  const agent = argAgent(process.argv);
  let token = '';
  try {
    token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  } catch {
    process.exit(0); // Tiggo never ran on this machine
  }

  let stdinData = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => (stdinData += chunk));
  process.stdin.on('end', () => {
    let input = {};
    try {
      input = stdinData ? JSON.parse(stdinData) : {};
    } catch {}
    const { tool, command, cwd } = parseInput(agent, input);

    const payload = JSON.stringify({
      agent: AGENTS[agent].label,
      project: path.basename(cwd),
      command,
      detail: `Tool: ${tool}`
    });

    const req = http.request(
      {
        hostname: '127.0.0.1',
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
            const out = formatDecision(agent, JSON.parse(body).decision);
            if (out) process.stdout.write(JSON.stringify(out));
          } catch {}
          process.exit(0);
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      process.exit(0);
    });
    req.on('error', () => process.exit(0));
    req.write(payload);
    req.end();
  });
}

if (require.main === module) main();

module.exports = { parseInput, formatDecision, main };
