import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { ATB_MCP_VERSION, createAtbMcpServer } from './server';

async function main(): Promise<void> {
  const server = createAtbMcpServer();
  await server.connect(new StdioServerTransport());
}

if (process.argv.includes('--version')) {
  process.stdout.write(`agent-terminal-bridge-mcp ${ATB_MCP_VERSION}\n`);
} else {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
