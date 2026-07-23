import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';

import packageDocument from '../../package.json';

import {
  AtbBridgeClient,
  type HealthResult,
  type ListSessionsResult,
  type ProposeInputResult,
  type ReadOutputResult,
  type RequestStatusResult,
} from './bridgeClient';

export const ATB_MCP_VERSION = packageDocument.version;

const workspaceRootSchema = z.string().min(1).optional().describe(
  'Absolute workspace root. Defaults to ATB_WORKSPACE_ROOT, CLAUDE_PROJECT_DIR, or the server working directory.',
);
const captureStateSchema = z.enum([
  'disabled',
  'waiting',
  'armed',
  'capturing',
  'unavailable',
  'stale',
  'error',
]);
const sessionSchema = z.object({
  terminalId: z.string(),
  name: z.string(),
  terminalTitle: z.string(),
  captureEnabled: z.boolean(),
  state: captureStateSchema,
  createdAt: z.string(),
  lastOutputAt: z.string().nullable(),
});
const requestWatcherStatusSchema = {
  requestWatcherHealthy: z.boolean(),
  requestWatcherMessage: z.string().nullable(),
  lastHeartbeatAt: z.string(),
};

export function createAtbMcpServer(
  bridge: AtbBridgeClient = new AtbBridgeClient(),
): McpServer {
  const server = new McpServer({
    name: 'agent-terminal-bridge',
    version: ATB_MCP_VERSION,
  });

  server.registerTool(
    'atb_health',
    {
      title: 'Check Agent Terminal Bridge runtime',
      description:
        'Check whether the VS Code Extension-created .agent-terminal runtime is available for a workspace.',
      inputSchema: { workspaceRoot: workspaceRootSchema },
      outputSchema: {
        ok: z.boolean(),
        workspaceRoot: z.string(),
        bridgePath: z.string(),
        protocolVersion: z.literal(1).nullable(),
        sessionCount: z.number().int().nonnegative(),
        requestWatcherReady: z.boolean(),
        lastHeartbeatAt: z.string().nullable(),
        message: z.string(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workspaceRoot }) => success(await bridge.health({ workspaceRoot })),
  );

  server.registerTool(
    'atb_list_sessions',
    {
      title: 'List captured terminal sessions',
      description:
        'List terminal identities and capture states published by Agent Terminal Bridge. Use a live capture-enabled terminalId for later calls.',
      inputSchema: { workspaceRoot: workspaceRootSchema },
      outputSchema: {
        workspaceRoot: z.string(),
        ...requestWatcherStatusSchema,
        sessions: z.array(sessionSchema),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workspaceRoot }) => run(() => bridge.listSessions({ workspaceRoot })),
  );

  server.registerTool(
    'atb_read_output',
    {
      title: 'Read captured terminal output',
      description:
        'Read a bounded tail of the Extension-published terminal output snapshot. If sinceSequence differs, resyncRequired is true because protocol v1 has no per-line identity.',
      inputSchema: {
        workspaceRoot: workspaceRootSchema,
        terminalId: z.string().describe('terminalId returned by atb_list_sessions.'),
        sinceSequence: z.number().int().nonnegative().optional(),
        maxLines: z.number().int().min(1).max(2000).default(200),
      },
      outputSchema: {
        workspaceRoot: z.string(),
        ...requestWatcherStatusSchema,
        terminalId: z.string(),
        sequence: z.number().int().nonnegative(),
        capturedAt: z.string(),
        lines: z.array(z.string()),
        truncated: z.boolean(),
        resyncRequired: z.boolean(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workspaceRoot, terminalId, sinceSequence, maxLines }) =>
      run(() => bridge.readOutput({
        workspaceRoot,
        terminalId,
        sinceSequence,
        maxLines,
      })),
  );

  server.registerTool(
    'atb_propose_input',
    {
      title: 'Propose terminal input',
      description:
        'Publish a terminal input proposal for Extension-owned validation and policy evaluation. A user-configured readOnlyAutoApprove policy may resolve an allowlisted command without a modal. The initial pending result never proves approval; poll atb_get_request_status.',
      inputSchema: {
        workspaceRoot: workspaceRootSchema,
        idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u).describe(
          'Unique key for one logical proposal. Reuse it only when retrying that same proposal.',
        ),
        terminalId: z.string().describe('Live capture-enabled terminalId returned by atb_list_sessions.'),
        text: z.string().min(1).max(8192),
        suggestedMode: z.enum(['pasteOnly', 'run']),
        reason: z.string().min(1).max(1000),
        expireSeconds: z.number().int().min(1).max(300).default(300),
      },
      outputSchema: {
        workspaceRoot: z.string(),
        requestId: z.string(),
        terminalId: z.string(),
        status: z.literal('pending'),
        deduplicated: z.boolean(),
        createdAt: z.string(),
        expiresAt: z.string(),
        message: z.string(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({
      workspaceRoot,
      idempotencyKey,
      terminalId,
      text,
      suggestedMode,
      reason,
      expireSeconds,
    }) => run(() => bridge.proposeInput({
      workspaceRoot,
      idempotencyKey,
      terminalId,
      text,
      suggestedMode,
      reason,
      expireSeconds,
    })),
  );

  server.registerTool(
    'atb_get_request_status',
    {
      title: 'Get terminal input request status',
      description:
        'Read the authoritative Extension-owned response for a previously proposed request, even when the request watcher is stale. Pending never implies approval. A final pasteOnly or run may appear without a modal when the user configured readOnlyAutoApprove.',
      inputSchema: {
        workspaceRoot: workspaceRootSchema,
        requestId: z.string().min(1),
      },
      outputSchema: {
        workspaceRoot: z.string(),
        ...requestWatcherStatusSchema,
        requestId: z.string(),
        terminalId: z.string().nullable(),
        status: z.enum(['pending', 'pasteOnly', 'run', 'rejected', 'expired', 'invalid']),
        expiresAt: z.string().nullable(),
        isExpired: z.boolean(),
        completedAt: z.string().nullable(),
        message: z.string().nullable(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workspaceRoot, requestId }) =>
      run(() => bridge.getRequestStatus({ workspaceRoot, requestId })),
  );

  return server;
}

type ToolResult = HealthResult | ListSessionsResult | ReadOutputResult |
  ProposeInputResult | RequestStatusResult;

interface SuccessfulToolCall {
  readonly [key: string]: unknown;
  readonly content: { readonly type: 'text'; readonly text: string }[];
  readonly structuredContent: Record<string, unknown>;
}

interface FailedToolCall {
  readonly [key: string]: unknown;
  readonly content: { readonly type: 'text'; readonly text: string }[];
  readonly isError: true;
}

async function run<T extends ToolResult>(
  operation: () => Promise<T>,
): Promise<SuccessfulToolCall | FailedToolCall> {
  try {
    return success(await operation());
  } catch (error: unknown) {
    return failure(error);
  }
}

function success(value: ToolResult): SuccessfulToolCall {
  const structuredContent = { ...value };
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }],
    structuredContent,
  };
}

function failure(error: unknown): FailedToolCall {
  return {
    content: [{
      type: 'text' as const,
      text: error instanceof Error ? error.message : String(error),
    }],
    isError: true,
  };
}
