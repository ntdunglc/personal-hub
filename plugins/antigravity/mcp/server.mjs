#!/usr/bin/env node
// Antigravity plugin MCP shim pointing to the single-source-of-truth MCP server at repo root.
process.env.PERSONAL_HUB_HOST = process.env.PERSONAL_HUB_HOST || 'antigravity';
await import('../../../mcp/server.mjs');
