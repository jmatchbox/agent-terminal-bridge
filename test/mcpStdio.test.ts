import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';

import { WorkspaceBridge } from '../src/workspaceBridge';

const terminalId = 'terminal-123e4567-e89b-42d3-a456-426614174000';

it('serves all ATB tools over a real stdio child process without stdout noise', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'atb-mcp-stdio-'));
  const bridge = new WorkspaceBridge(root, 0);
  await bridge.initialize();
  await bridge.upsertSession({
    terminalId,
    name: 'stdio-terminal',
    terminalTitle: 'PowerShell',
    captureEnabled: true,
    state: 'capturing',
    createdAt: '2026-07-16T01:00:00.000Z',
    lastOutputAt: '2026-07-16T01:00:01.000Z',
  });
  bridge.scheduleOutput({
    terminalId,
    capturedAt: '2026-07-16T01:00:01.000Z',
    lines: ['stdio output'],
    truncated: false,
  });
  await bridge.flush();
  await bridge.writeRuntimeStatus(true);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve(__dirname, '../src/mcp/main.js')],
    cwd: process.cwd(),
    stderr: 'pipe',
  });
  const client = new Client({ name: 'atb-stdio-test', version: '1.0.0' });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    assert.equal(tools.tools.length, 5);

    const health = structured(await client.callTool({
      name: 'atb_health',
      arguments: { workspaceRoot: root },
    }));
    assert.equal(health.ok, true);

    const sessions = structured(await client.callTool({
      name: 'atb_list_sessions',
      arguments: { workspaceRoot: root },
    }));
    assert.equal((sessions.sessions as unknown[]).length, 1);

    const output = structured(await client.callTool({
      name: 'atb_read_output',
      arguments: { workspaceRoot: root, terminalId, maxLines: 10 },
    }));
    assert.deepEqual(output.lines, ['stdio output']);

    const proposed = structured(await client.callTool({
      name: 'atb_propose_input',
      arguments: {
        workspaceRoot: root,
        idempotencyKey: 'stdio-e2e-proposal',
        terminalId,
        text: 'git status',
        suggestedMode: 'pasteOnly',
        reason: 'Exercise the stdio MCP proposal path.',
        expireSeconds: 60,
      },
    }));
    assert.equal(proposed.status, 'pending');
    const requestId = proposed.requestId as string;
    await bridge.writeResponse({
      version: 1,
      requestId,
      terminalId,
      decision: 'pasteOnly',
      completedAt: new Date().toISOString(),
    });

    const status = structured(await client.callTool({
      name: 'atb_get_request_status',
      arguments: { workspaceRoot: root, requestId },
    }));
    assert.equal(status.status, 'pasteOnly');
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});

function structured(result: unknown): Record<string, unknown> {
  assert.ok(typeof result === 'object' && result !== null);
  const structuredContent = (result as Record<string, unknown>).structuredContent;
  assert.ok(typeof structuredContent === 'object' && structuredContent !== null);
  return structuredContent as Record<string, unknown>;
}
