#!/usr/bin/env node
// Kept for existing Claude Code configs that point to claude-hook.js.
process.argv.push('--agent', 'claude');
require('./agent-hook.js').main();
