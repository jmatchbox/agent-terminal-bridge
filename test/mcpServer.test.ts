import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { createAtbMcpServer } from '../src/mcp/server';

describe('MCP server contract', () => {
  it('exposes exactly the five ATB tools with safety annotations', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createAtbMcpServer();
    const client = new Client({ name: 'atb-test-client', version: '1.0.0' });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const result = await client.listTools();
      assert.deepEqual(
        result.tools.map((tool) => tool.name).sort(),
        [
          'atb_get_request_status',
          'atb_health',
          'atb_list_sessions',
          'atb_propose_input',
          'atb_read_output',
        ],
      );
      const propose = result.tools.find((tool) => tool.name === 'atb_propose_input');
      assert.equal(propose?.annotations?.readOnlyHint, false);
      assert.equal(propose?.annotations?.destructiveHint, true);
      assert.equal(propose?.annotations?.openWorldHint, false);
      assert.match(propose?.description ?? '', /readOnlyAutoApprove/u);
      assert.match(propose?.description ?? '', /without a modal/u);
      const status = result.tools.find((tool) => tool.name === 'atb_get_request_status');
      assert.match(status?.description ?? '', /authoritative/u);
      assert.match(status?.description ?? '', /without a modal/u);
      assert.match(status?.description ?? '', /watcher is stale/u);
      const statusOutput = status?.outputSchema as {
        properties?: Record<string, unknown>;
      } | undefined;
      assert.ok(statusOutput?.properties?.requestWatcherHealthy);
      assert.ok(statusOutput?.properties?.requestWatcherMessage);
      assert.ok(statusOutput?.properties?.lastHeartbeatAt);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('returns structured health output without throwing on a missing runtime', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createAtbMcpServer();
    const client = new Client({ name: 'atb-test-client', version: '1.0.0' });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const result = await client.callTool({
        name: 'atb_health',
        arguments: {
          workspaceRoot: path.join(tmpdir(), `atb-missing-${process.pid}-${Date.now()}`),
        },
      });
      const structured = result.structuredContent as Record<string, unknown> | undefined;
      assert.equal(result.isError, undefined);
      assert.equal(structured?.ok, false);
      assert.equal(typeof structured?.message, 'string');
    } finally {
      await client.close();
      await server.close();
    }
  });
});
