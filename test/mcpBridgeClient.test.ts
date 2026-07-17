import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { AtbBridgeClient } from '../src/mcp/bridgeClient';
import { parseRequestDocument } from '../src/requestProtocol';
import type { SessionMetadata } from '../src/types';
import { WorkspaceBridge } from '../src/workspaceBridge';

const terminalId = 'terminal-123e4567-e89b-42d3-a456-426614174000';

describe('MCP bridge client', () => {
  it('fails health closed when the Extension runtime is missing', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'atb-mcp-missing-'));
    try {
      const result = await new AtbBridgeClient().health({ workspaceRoot: root });
      assert.equal(result.ok, false);
      assert.match(result.message, /was not created by the Extension/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('resolves the workspace from the environment and lists immutable session data', async () => {
    await withRuntime(async ({ root, session }) => {
      const client = new AtbBridgeClient({ ATB_WORKSPACE_ROOT: root });
      const health = await client.health();
      const result = await client.listSessions();
      assert.equal(health.ok, true);
      assert.equal(health.sessionCount, 1);
      assert.deepEqual(result.sessions, [session]);
    });
  });

  it('keeps read-only session access available when the Extension watcher is not ready', async () => {
    await withRuntime(async ({ root, bridge, session }) => {
      await bridge.writeRuntimeStatus(false);
      const client = new AtbBridgeClient();
      const health = await client.health({ workspaceRoot: root });
      assert.equal(health.ok, false);
      assert.equal(health.requestWatcherReady, false);
      assert.match(health.message, /watcher is not ready/u);
      const listed = await client.listSessions({ workspaceRoot: root });
      assert.equal(listed.requestWatcherHealthy, false);
      assert.match(listed.requestWatcherMessage ?? '', /input is blocked/u);
      assert.deepEqual(listed.sessions, [session]);
      await assert.rejects(
        client.proposeInput({
          workspaceRoot: root,
          idempotencyKey: 'watcher-not-ready',
          terminalId,
          text: 'pwd',
          suggestedMode: 'run',
          reason: 'Verify that new input remains fail-closed.',
        }),
        /watcher is not ready/u,
      );
    });
  });

  it('reads captured output while a stale watcher blocks new input', async () => {
    await withRuntime(async ({ root, bridge }) => {
      bridge.scheduleOutput({
        terminalId,
        capturedAt: '2026-07-16T01:00:00.000Z',
        lines: ['long build still running'],
        truncated: false,
      });
      await bridge.flush();
      const runtimePath = path.join(root, '.agent-terminal', 'runtime.json');
      const runtime = JSON.parse(await readFile(runtimePath, 'utf8')) as Record<string, unknown>;
      runtime.lastHeartbeatAt = '2020-01-01T00:00:00.000Z';
      await writeFile(runtimePath, `${JSON.stringify(runtime, null, 2)}\n`, 'utf8');

      const client = new AtbBridgeClient();
      const health = await client.health({ workspaceRoot: root });
      assert.equal(health.ok, false);
      assert.match(health.message, /heartbeat is stale/u);

      const output = await client.readOutput({ workspaceRoot: root, terminalId });
      assert.equal(output.requestWatcherHealthy, false);
      assert.match(output.requestWatcherMessage ?? '', /stale snapshot/u);
      assert.deepEqual(output.lines, ['long build still running']);

      await assert.rejects(
        client.proposeInput({
          workspaceRoot: root,
          idempotencyKey: 'stale-watcher-rejection',
          terminalId,
          text: 'pwd',
          suggestedMode: 'run',
          reason: 'Verify that stale watcher input remains fail-closed.',
        }),
        /heartbeat is stale/u,
      );
    });
  });

  it('reads an authoritative final request status while the watcher is stale', async () => {
    await withRuntime(async ({ root, bridge }) => {
      const client = new AtbBridgeClient();
      const proposed = await client.proposeInput({
        workspaceRoot: root,
        idempotencyKey: 'stale-final-status',
        terminalId,
        text: 'git status --short',
        suggestedMode: 'run',
        reason: 'Verify that a recorded final status remains readable.',
        expireSeconds: 60,
      });
      await bridge.writeResponse({
        version: 1,
        requestId: proposed.requestId,
        terminalId,
        decision: 'run',
        completedAt: '2026-07-16T01:02:00.000Z',
        message: 'Executed through the Extension.',
      });
      const runtimePath = path.join(root, '.agent-terminal', 'runtime.json');
      const runtime = JSON.parse(await readFile(runtimePath, 'utf8')) as Record<string, unknown>;
      runtime.lastHeartbeatAt = '2020-01-01T00:00:00.000Z';
      await writeFile(runtimePath, `${JSON.stringify(runtime, null, 2)}\n`, 'utf8');

      const completed = await client.getRequestStatus({
        workspaceRoot: root,
        requestId: proposed.requestId,
      });
      assert.equal(completed.requestWatcherHealthy, false);
      assert.match(completed.requestWatcherMessage ?? '', /stale snapshot/u);
      assert.equal(completed.status, 'run');
      assert.equal(completed.message, 'Executed through the Extension.');
    });
  });

  it('returns a bounded snapshot and requires resync for an unknown sequence', async () => {
    await withRuntime(async ({ root, bridge }) => {
      bridge.scheduleOutput({
        terminalId,
        capturedAt: '2026-07-16T01:00:00.000Z',
        lines: ['one', 'two', 'three'],
        truncated: false,
      });
      await bridge.flush();
      const client = new AtbBridgeClient();
      const first = await client.readOutput({ workspaceRoot: root, terminalId, maxLines: 2 });
      assert.deepEqual(first.lines, ['two', 'three']);
      assert.equal(first.truncated, true);
      assert.equal(first.resyncRequired, false);

      const unchanged = await client.readOutput({
        workspaceRoot: root,
        terminalId,
        sinceSequence: first.sequence,
      });
      assert.deepEqual(unchanged.lines, []);
      assert.equal(unchanged.resyncRequired, false);

      const missed = await client.readOutput({
        workspaceRoot: root,
        terminalId,
        sinceSequence: 0,
      });
      assert.deepEqual(missed.lines, ['one', 'two', 'three']);
      assert.equal(missed.resyncRequired, true);
    });
  });

  it('atomically publishes a validated proposal and reads the Extension response', async () => {
    await withRuntime(async ({ root, bridge }) => {
      const client = new AtbBridgeClient();
      const proposed = await client.proposeInput({
        workspaceRoot: root,
        idempotencyKey: 'publish-and-status',
        terminalId,
        text: 'git status --short',
        suggestedMode: 'pasteOnly',
        reason: 'Inspect the current working tree.',
        expireSeconds: 60,
      });
      assert.equal(proposed.status, 'pending');
      const requestContent = await readFile(
        path.join(root, '.agent-terminal', 'requests', `${proposed.requestId}.json`),
        'utf8',
      );
      const parsed = parseRequestDocument(proposed.requestId, requestContent, {
        maxCharacters: 8192,
        maxLines: 50,
        maxExpirySeconds: 300,
        rejectSecretLikeInput: true,
      });
      assert.equal(parsed.kind, 'valid');

      const pending = await client.getRequestStatus({
        workspaceRoot: root,
        requestId: proposed.requestId,
      });
      assert.equal(pending.status, 'pending');
      assert.equal(pending.completedAt, null);

      await bridge.writeResponse({
        version: 1,
        requestId: proposed.requestId,
        terminalId,
        decision: 'pasteOnly',
        completedAt: '2026-07-16T01:02:00.000Z',
        message: 'Pasted after user approval.',
      });
      const completed = await client.getRequestStatus({
        workspaceRoot: root,
        requestId: proposed.requestId,
      });
      assert.equal(completed.status, 'pasteOnly');
      assert.equal(completed.message, 'Pasted after user approval.');
    });
  });

  it('deduplicates a client retry by idempotency key', async () => {
    await withRuntime(async ({ root }) => {
      const client = new AtbBridgeClient();
      const input = {
        workspaceRoot: root,
        idempotencyKey: 'retry-one-logical-operation',
        terminalId,
        text: 'git status',
        suggestedMode: 'pasteOnly' as const,
        reason: 'Inspect repository status.',
        expireSeconds: 60,
      };
      const first = await client.proposeInput(input);
      const retry = await client.proposeInput(input);
      assert.equal(first.deduplicated, false);
      assert.equal(retry.deduplicated, true);
      assert.equal(retry.requestId, first.requestId);
      const entries = await readdir(path.join(root, '.agent-terminal', 'requests'));
      assert.deepEqual(entries, [`${first.requestId}.json`]);
      await assert.rejects(
        client.proposeInput({ ...input, text: 'git diff' }),
        /already bound to a different/u,
      );
    });
  });

  it('rejects secret-like, control-character, and unsafe multiline proposals', async () => {
    await withRuntime(async ({ root }) => {
      const client = new AtbBridgeClient();
      await assert.rejects(
        client.proposeInput({
          workspaceRoot: root,
          idempotencyKey: 'secret-rejection',
          terminalId,
          text: 'export API_KEY=secret-value-123456',
          suggestedMode: 'run',
          reason: 'Set a credential.',
        }),
        /secret/u,
      );
      await assert.rejects(
        client.proposeInput({
          workspaceRoot: root,
          idempotencyKey: 'multiline-rejection',
          terminalId,
          text: 'echo one\necho two',
          suggestedMode: 'pasteOnly',
          reason: 'Paste two lines.',
        }),
        /Multiline/u,
      );
      await assert.rejects(
        client.proposeInput({
          workspaceRoot: root,
          idempotencyKey: 'control-rejection',
          terminalId,
          text: 'echo ok\u0007',
          suggestedMode: 'run',
          reason: 'Contains a control character.',
        }),
        /control character/u,
      );
    });
  });

  it('rejects stale terminal identities before publishing', async () => {
    await withRuntime(async ({ root, bridge, session }) => {
      await bridge.upsertSession({ ...session, captureEnabled: false, state: 'stale' });
      const client = new AtbBridgeClient();
      await assert.rejects(
        client.proposeInput({
          workspaceRoot: root,
          idempotencyKey: 'stale-rejection',
          terminalId,
          text: 'pwd',
          suggestedMode: 'run',
          reason: 'Check the current directory.',
        }),
        /not live/u,
      );
    });
  });

  it('allows a terminal rename when identity remains stable', async () => {
    await withRuntime(async ({ root, bridge, session }) => {
      const client = new AtbBridgeClient(
        process.env,
        () => process.cwd(),
        async () => bridge.upsertSession({ ...session, name: 'renamed-bmc' }),
      );
      const result = await client.proposeInput({
        workspaceRoot: root,
        idempotencyKey: 'rename-race',
        terminalId,
        text: 'pwd',
        suggestedMode: 'run',
        reason: 'Check the current directory after rename.',
      });
      assert.equal(result.status, 'pending');
    });
  });

  it('rejects an Extension reload identity race without publishing a request', async () => {
    await withRuntime(async ({ root, bridge, session }) => {
      const client = new AtbBridgeClient(
        process.env,
        () => process.cwd(),
        async () => bridge.upsertSession({
          ...session,
          createdAt: '2026-07-16T02:00:00.000Z',
        }),
      );
      await assert.rejects(
        client.proposeInput({
          workspaceRoot: root,
          idempotencyKey: 'reload-race',
          terminalId,
          text: 'pwd',
          suggestedMode: 'run',
          reason: 'Check the current directory during reload.',
        }),
        /identity changed/u,
      );
      const entries = await readdir(path.join(root, '.agent-terminal', 'requests'));
      assert.deepEqual(entries, []);
    });
  });
});

interface RuntimeFixture {
  readonly root: string;
  readonly bridge: WorkspaceBridge;
  readonly session: SessionMetadata;
}

async function withRuntime(operation: (fixture: RuntimeFixture) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), 'atb-mcp-'));
  const bridge = new WorkspaceBridge(root, 0);
  const session: SessionMetadata = {
    terminalId,
    name: 'bmc',
    terminalTitle: 'PowerShell',
    captureEnabled: true,
    state: 'capturing',
    createdAt: '2026-07-16T01:00:00.000Z',
    lastOutputAt: null,
  };
  try {
    await bridge.initialize();
    await bridge.upsertSession(session);
    await bridge.writeRuntimeStatus(true);
    await operation({ root, bridge, session });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
