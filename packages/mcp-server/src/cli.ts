#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createWorkbenchMcpServer } from './server.js';
import { resolveRpcBaseUrl } from './rpcClient.js';

async function main(): Promise<void> {
  const server = createWorkbenchMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stdout is reserved for the MCP protocol; log to stderr only.
  console.error(`[visual-workbench-mcp] ready (Workbench RPC: ${resolveRpcBaseUrl()})`);
}

main().catch((error) => {
  console.error('[visual-workbench-mcp] fatal:', error instanceof Error ? error.message : error);
  process.exit(1);
});
