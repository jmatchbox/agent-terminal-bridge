import { createHash, randomUUID } from 'node:crypto';
import {
  access,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import {
  countLines,
  isSafeRequestId,
  parseRequestDocument,
  type RequestDecision,
  type SuggestedMode,
  type TerminalInputRequest,
  type TerminalInputResponse,
} from '../requestProtocol';
import { isTerminalId } from '../terminalId';
import type {
  CaptureState,
  OutputDocument,
  RuntimeDocument,
  SessionMetadata,
  SessionsDocument,
} from '../types';

const DEFAULT_MAX_CHARACTERS = 8192;
const DEFAULT_MAX_LINES = 50;
const DEFAULT_EXPIRE_SECONDS = 300;
const MAX_OUTPUT_LINES = 2000;
const MAX_HEARTBEAT_AGE_MS = 15000;
const FINAL_DECISIONS = new Set<RequestDecision>([
  'pasteOnly',
  'run',
  'rejected',
  'expired',
  'invalid',
]);
const CAPTURE_STATES = new Set<CaptureState>([
  'disabled',
  'waiting',
  'armed',
  'capturing',
  'unavailable',
  'stale',
  'error',
]);

export interface WorkspaceArgument {
  readonly workspaceRoot?: string;
}

export interface HealthResult {
  readonly ok: boolean;
  readonly workspaceRoot: string;
  readonly bridgePath: string;
  readonly protocolVersion: 1 | null;
  readonly sessionCount: number;
  readonly requestWatcherReady: boolean;
  readonly lastHeartbeatAt: string | null;
  readonly message: string;
}

export interface RequestWatcherStatusFields {
  readonly requestWatcherHealthy: boolean;
  readonly requestWatcherMessage: string | null;
  readonly lastHeartbeatAt: string;
}

export interface ListSessionsResult extends RequestWatcherStatusFields {
  readonly workspaceRoot: string;
  readonly sessions: readonly SessionMetadata[];
}

export interface ReadOutputInput extends WorkspaceArgument {
  readonly terminalId: string;
  readonly sinceSequence?: number;
  readonly maxLines?: number;
}

export interface ReadOutputResult extends RequestWatcherStatusFields {
  readonly workspaceRoot: string;
  readonly terminalId: string;
  readonly sequence: number;
  readonly capturedAt: string;
  readonly lines: readonly string[];
  readonly truncated: boolean;
  readonly resyncRequired: boolean;
}

export interface ProposeInputInput extends WorkspaceArgument {
  readonly idempotencyKey: string;
  readonly terminalId: string;
  readonly text: string;
  readonly suggestedMode: SuggestedMode;
  readonly reason: string;
  readonly expireSeconds?: number;
}

export interface ProposeInputResult {
  readonly workspaceRoot: string;
  readonly requestId: string;
  readonly terminalId: string;
  readonly status: 'pending';
  readonly deduplicated: boolean;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly message: string;
}

export interface RequestStatusInput extends WorkspaceArgument {
  readonly requestId: string;
}

export interface RequestStatusResult extends RequestWatcherStatusFields {
  readonly workspaceRoot: string;
  readonly requestId: string;
  readonly terminalId: string | null;
  readonly status: 'pending' | RequestDecision;
  readonly expiresAt: string | null;
  readonly isExpired: boolean;
  readonly completedAt: string | null;
  readonly message: string | null;
}

interface RuntimePaths {
  readonly workspaceRoot: string;
  readonly bridgePath: string;
  readonly sessionsPath: string;
  readonly runtimePath: string;
  readonly outputPath: string;
  readonly requestsPath: string;
  readonly responsesPath: string;
}

interface RequestWatcherObservation {
  readonly healthy: boolean;
  readonly ready: boolean;
  readonly lastHeartbeatAt: string;
  readonly message: string | null;
}

function requestWatcherStatus(
  watcher: RequestWatcherObservation,
): RequestWatcherStatusFields {
  return {
    requestWatcherHealthy: watcher.healthy,
    requestWatcherMessage: watcher.message,
    lastHeartbeatAt: watcher.lastHeartbeatAt,
  };
}

export class AtbBridgeClient {
  public constructor(
    private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly currentDirectory: () => string = () => process.cwd(),
    private readonly beforeRequestPublish: () => Promise<void> = () => Promise.resolve(),
  ) {}

  public async health(input: WorkspaceArgument = {}): Promise<HealthResult> {
    const workspaceRoot = this.selectWorkspaceRoot(input.workspaceRoot);
    try {
      const runtime = await this.resolveRuntime(input.workspaceRoot);
      const [sessions, watcher] = await Promise.all([
        this.readSessions(runtime),
        this.observeRequestWatcher(runtime),
      ]);
      return {
        ok: watcher.healthy,
        workspaceRoot: runtime.workspaceRoot,
        bridgePath: runtime.bridgePath,
        protocolVersion: 1,
        sessionCount: sessions.sessions.length,
        requestWatcherReady: watcher.ready,
        lastHeartbeatAt: watcher.lastHeartbeatAt,
        message: watcher.message ?? 'Agent Terminal Bridge runtime is available.',
      };
    } catch (error: unknown) {
      return {
        ok: false,
        workspaceRoot: path.resolve(workspaceRoot),
        bridgePath: path.join(path.resolve(workspaceRoot), '.agent-terminal'),
        protocolVersion: null,
        sessionCount: 0,
        requestWatcherReady: false,
        lastHeartbeatAt: null,
        message: errorMessage(error),
      };
    }
  }

  public async listSessions(input: WorkspaceArgument = {}): Promise<ListSessionsResult> {
    const runtime = await this.resolveRuntime(input.workspaceRoot);
    const [document, watcher] = await Promise.all([
      this.readSessions(runtime),
      this.observeRequestWatcher(runtime),
    ]);
    return {
      workspaceRoot: runtime.workspaceRoot,
      ...requestWatcherStatus(watcher),
      sessions: document.sessions,
    };
  }

  public async readOutput(input: ReadOutputInput): Promise<ReadOutputResult> {
    if (!isTerminalId(input.terminalId)) {
      throw new Error('terminalId is invalid.');
    }
    const maxLines = normalizeInteger(input.maxLines ?? 200, 1, MAX_OUTPUT_LINES, 'maxLines');
    if (input.sinceSequence !== undefined) {
      normalizeInteger(input.sinceSequence, 0, Number.MAX_SAFE_INTEGER, 'sinceSequence');
    }
    const runtime = await this.resolveRuntime(input.workspaceRoot);
    const [sessions, watcher] = await Promise.all([
      this.readSessions(runtime),
      this.observeRequestWatcher(runtime),
    ]);
    this.requireLiveSession(sessions, input.terminalId);
    const outputFile = path.join(runtime.outputPath, `${input.terminalId}.json`);
    const document = parseOutputDocument(await readUtf8(outputFile, 'Terminal output is unavailable.'));
    if (document.terminalId !== input.terminalId) {
      throw new Error('Output terminalId does not match the requested terminal.');
    }
    const unchanged = input.sinceSequence === document.sequence;
    const sourceLines = unchanged ? [] : document.lines;
    const lines = sourceLines.slice(Math.max(0, sourceLines.length - maxLines));
    return {
      workspaceRoot: runtime.workspaceRoot,
      ...requestWatcherStatus(watcher),
      terminalId: document.terminalId,
      sequence: document.sequence,
      capturedAt: document.capturedAt,
      lines,
      truncated: document.truncated || lines.length < sourceLines.length,
      resyncRequired:
        input.sinceSequence !== undefined && input.sinceSequence !== document.sequence,
    };
  }

  public async proposeInput(input: ProposeInputInput): Promise<ProposeInputResult> {
    if (!isTerminalId(input.terminalId)) {
      throw new Error('terminalId is invalid.');
    }
    if (countLines(input.text) > 1 && input.suggestedMode === 'pasteOnly') {
      throw new Error('Multiline terminal input must use suggestedMode run.');
    }
    if (!/^[A-Za-z0-9_-]{1,64}$/u.test(input.idempotencyKey)) {
      throw new Error('idempotencyKey must contain 1-64 letters, digits, underscores, or hyphens.');
    }
    const expireSeconds = normalizeInteger(
      input.expireSeconds ?? DEFAULT_EXPIRE_SECONDS,
      1,
      DEFAULT_EXPIRE_SECONDS,
      'expireSeconds',
    );
    const runtime = await this.resolveRuntime(input.workspaceRoot);
    const [, initialSessions] = await Promise.all([
      this.requireLiveRequestWatcher(runtime),
      this.readSessions(runtime),
    ]);
    this.requireLiveSession(initialSessions, input.terminalId);

    const requestId = createMcpRequestId(
      runtime.workspaceRoot,
      input.terminalId,
      input.idempotencyKey,
    );
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + expireSeconds * 1000);
    const request: TerminalInputRequest = {
      version: 1,
      requestId,
      terminalId: input.terminalId,
      operation: 'sendText',
      text: input.text,
      suggestedMode: input.suggestedMode,
      reason: input.reason,
      createdAt: createdAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
    };
    const candidate = parseRequestDocument(
      requestId,
      JSON.stringify(request),
      {
        maxCharacters: DEFAULT_MAX_CHARACTERS,
        maxLines: DEFAULT_MAX_LINES,
        maxExpirySeconds: DEFAULT_EXPIRE_SECONDS,
        rejectSecretLikeInput: true,
      },
    );
    if (candidate.kind === 'invalid') {
      throw new Error(candidate.message);
    }

    const requestPath = path.join(runtime.requestsPath, `${requestId}.json`);
    const responsePath = path.join(runtime.responsesPath, `${requestId}.json`);
    const existingRequest = await this.readRequestIfPresent(requestPath, requestId);
    if (existingRequest !== undefined) {
      assertSameProposal(existingRequest, input);
      return {
        workspaceRoot: runtime.workspaceRoot,
        requestId,
        terminalId: existingRequest.terminalId,
        status: 'pending',
        deduplicated: true,
        createdAt: existingRequest.createdAt,
        expiresAt: existingRequest.expiresAt,
        message: 'The proposal already exists. Query its Extension-owned status with this requestId.',
      };
    }
    await this.requireAbsent(requestPath, 'Request already exists.');
    await this.requireAbsent(responsePath, 'Response already exists.');
    await this.beforeRequestPublish();
    const currentSessions = await this.readSessions(runtime);
    this.requireSameLiveSession(initialSessions, currentSessions, input.terminalId);
    await this.atomicPublish(requestPath, candidate.request);
    await access(requestPath);
    return {
      workspaceRoot: runtime.workspaceRoot,
      requestId,
      terminalId: input.terminalId,
      status: 'pending',
      deduplicated: false,
      createdAt: candidate.request.createdAt,
      expiresAt: candidate.request.expiresAt,
      message: 'Request published. Extension approval is still required unless a local read-only policy applies.',
    };
  }

  public async getRequestStatus(input: RequestStatusInput): Promise<RequestStatusResult> {
    if (!isSafeRequestId(input.requestId)) {
      throw new Error('requestId is invalid.');
    }
    const runtime = await this.resolveRuntime(input.workspaceRoot);
    const requestPath = path.join(runtime.requestsPath, `${input.requestId}.json`);
    const responsePath = path.join(runtime.responsesPath, `${input.requestId}.json`);
    const [watcher, request, response] = await Promise.all([
      this.observeRequestWatcher(runtime),
      this.readRequestIfPresent(requestPath, input.requestId),
      this.readResponseIfPresent(responsePath, input.requestId),
    ]);
    const watcherStatus = requestWatcherStatus(watcher);
    if (request === undefined && response === undefined) {
      throw new Error('Request was not found.');
    }
    if (response !== undefined) {
      if (request !== undefined && response.terminalId !== request.terminalId) {
        throw new Error('Response terminalId does not match the request.');
      }
      return {
        workspaceRoot: runtime.workspaceRoot,
        ...watcherStatus,
        requestId: input.requestId,
        terminalId: response.terminalId,
        status: response.decision,
        expiresAt: request?.expiresAt ?? null,
        isExpired: response.decision === 'expired',
        completedAt: response.completedAt,
        message: response.message ?? null,
      };
    }
    const expiresAt = request?.expiresAt ?? null;
    return {
      workspaceRoot: runtime.workspaceRoot,
      ...watcherStatus,
      requestId: input.requestId,
      terminalId: request?.terminalId ?? null,
      status: 'pending',
      expiresAt,
      isExpired: expiresAt !== null && Date.parse(expiresAt) <= Date.now(),
      completedAt: null,
      message: null,
    };
  }

  private selectWorkspaceRoot(explicitRoot?: string): string {
    return explicitRoot ??
      this.environment.ATB_WORKSPACE_ROOT ??
      this.environment.CLAUDE_PROJECT_DIR ??
      this.currentDirectory();
  }

  private async resolveRuntime(explicitRoot?: string): Promise<RuntimePaths> {
    const selectedRoot = this.selectWorkspaceRoot(explicitRoot);
    if (selectedRoot.trim().length === 0) {
      throw new Error('workspaceRoot cannot be empty.');
    }
    const workspaceRoot = await realpath(path.resolve(selectedRoot)).catch(() => {
      throw new Error('Workspace root does not exist.');
    });
    const bridgePath = await realpath(path.join(workspaceRoot, '.agent-terminal')).catch(() => {
      throw new Error('Agent Terminal Bridge runtime directory was not created by the Extension.');
    });
    assertInside(workspaceRoot, bridgePath, 'Bridge directory must be inside the workspace.');
    const readmePath = path.join(bridgePath, 'README.md');
    const readme = await readUtf8(
      readmePath,
      'Runtime README is missing. Enable Agent Terminal Bridge in VS Code first.',
    );
    if (!readme.includes('# Agent Terminal Bridge runtime data')) {
      throw new Error('Runtime README is not recognized.');
    }
    const outputPath = await this.requireRuntimeDirectory(bridgePath, 'output');
    const requestsPath = await this.requireRuntimeDirectory(bridgePath, 'requests');
    const responsesPath = await this.requireRuntimeDirectory(bridgePath, 'responses');
    const runtime = {
      workspaceRoot,
      bridgePath,
      sessionsPath: path.join(bridgePath, 'sessions.json'),
      runtimePath: path.join(bridgePath, 'runtime.json'),
      outputPath,
      requestsPath,
      responsesPath,
    };
    return runtime;
  }

  private async requireRuntimeDirectory(parent: string, name: string): Promise<string> {
    const directory = await realpath(path.join(parent, name)).catch(() => {
      throw new Error(`Runtime ${name} directory is missing.`);
    });
    assertInside(parent, directory, `Runtime ${name} directory must stay inside the bridge.`);
    return directory;
  }

  private async readSessions(runtime: RuntimePaths): Promise<SessionsDocument> {
    return parseSessionsDocument(
      await readUtf8(runtime.sessionsPath, 'sessions.json is unavailable.'),
    );
  }

  private async readRuntimeStatus(runtime: RuntimePaths): Promise<RuntimeDocument> {
    return parseRuntimeDocument(
      await readUtf8(runtime.runtimePath, 'runtime.json is unavailable.'),
    );
  }

  private async observeRequestWatcher(
    runtime: RuntimePaths,
  ): Promise<RequestWatcherObservation> {
    const status = await this.readRuntimeStatus(runtime);
    if (!status.requestWatcherReady) {
      return {
        healthy: false,
        ready: false,
        lastHeartbeatAt: status.lastHeartbeatAt,
        message:
          'Extension request watcher is not ready. New terminal input is blocked; ' +
          'captured output may be a stale snapshot.',
      };
    }
    const heartbeatAge = Date.now() - Date.parse(status.lastHeartbeatAt);
    if (heartbeatAge < -MAX_HEARTBEAT_AGE_MS || heartbeatAge > MAX_HEARTBEAT_AGE_MS) {
      return {
        healthy: false,
        ready: true,
        lastHeartbeatAt: status.lastHeartbeatAt,
        message:
          `Extension request watcher heartbeat is stale (age ${heartbeatAge} ms). ` +
          'New terminal input is blocked; captured output may be a stale snapshot.',
      };
    }
    return {
      healthy: true,
      ready: true,
      lastHeartbeatAt: status.lastHeartbeatAt,
      message: null,
    };
  }

  private async requireLiveRequestWatcher(runtime: RuntimePaths): Promise<void> {
    const watcher = await this.observeRequestWatcher(runtime);
    if (!watcher.healthy) {
      throw new Error(watcher.message ?? 'Extension request watcher is unavailable.');
    }
  }

  private requireLiveSession(document: SessionsDocument, terminalId: string): SessionMetadata {
    const session = document.sessions.find((candidate) => candidate.terminalId === terminalId);
    if (session === undefined) {
      throw new Error('Terminal session was not found.');
    }
    if (!session.captureEnabled || session.state === 'disabled' || session.state === 'stale') {
      throw new Error('Terminal session is not live and capture-enabled.');
    }
    return session;
  }

  private requireSameLiveSession(
    initial: SessionsDocument,
    current: SessionsDocument,
    terminalId: string,
  ): void {
    const before = this.requireLiveSession(initial, terminalId);
    const after = this.requireLiveSession(current, terminalId);
    if (before.createdAt !== after.createdAt) {
      throw new Error('Terminal identity changed before the request was published.');
    }
  }

  private async requireAbsent(filePath: string, message: string): Promise<void> {
    try {
      await access(filePath);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw error;
    }
    throw new Error(message);
  }

  private async atomicPublish(filePath: string, value: unknown): Promise<void> {
    const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
    });
    try {
      await renameWithRetry(temporaryPath, filePath);
    } catch (error: unknown) {
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }

  private async readRequestIfPresent(
    filePath: string,
    requestId: string,
  ): Promise<TerminalInputRequest | undefined> {
    const content = await readOptionalUtf8(filePath);
    if (content === undefined) {
      return undefined;
    }
    const candidate = parseRequestDocument(requestId, content, {
      maxCharacters: DEFAULT_MAX_CHARACTERS,
      maxLines: DEFAULT_MAX_LINES,
      maxExpirySeconds: DEFAULT_EXPIRE_SECONDS,
      rejectSecretLikeInput: false,
    });
    if (candidate.kind === 'invalid') {
      throw new Error(`Stored request is invalid: ${candidate.message}`);
    }
    return candidate.request;
  }

  private async readResponseIfPresent(
    filePath: string,
    requestId: string,
  ): Promise<TerminalInputResponse | undefined> {
    const content = await readOptionalUtf8(filePath);
    if (content === undefined) {
      return undefined;
    }
    return parseResponseDocument(content, requestId);
  }
}

function parseSessionsDocument(content: string): SessionsDocument {
  const value = parseJsonObject(content, 'sessions.json');
  if (value.version !== 1 || !Array.isArray(value.sessions)) {
    throw new Error('Unsupported sessions.json schema.');
  }
  const sessions = value.sessions.map((entry) => parseSession(entry));
  const identities = new Set<string>();
  for (const session of sessions) {
    if (identities.has(session.terminalId)) {
      throw new Error('sessions.json contains a duplicate terminalId.');
    }
    identities.add(session.terminalId);
  }
  return { version: 1, sessions };
}

function parseRuntimeDocument(content: string): RuntimeDocument {
  const value = parseJsonObject(content, 'runtime.json');
  if (value.version !== 1 ||
      typeof value.extensionInstanceId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        value.extensionInstanceId,
      ) ||
      !isIsoTimestamp(value.startedAt) ||
      !isIsoTimestamp(value.lastHeartbeatAt) ||
      typeof value.requestWatcherReady !== 'boolean') {
    throw new Error('runtime.json is invalid.');
  }
  return {
    version: 1,
    extensionInstanceId: value.extensionInstanceId,
    startedAt: value.startedAt,
    lastHeartbeatAt: value.lastHeartbeatAt,
    requestWatcherReady: value.requestWatcherReady,
  };
}

function parseSession(value: unknown): SessionMetadata {
  if (!isRecord(value) ||
      typeof value.terminalId !== 'string' ||
      !isTerminalId(value.terminalId) ||
      typeof value.name !== 'string' ||
      typeof value.terminalTitle !== 'string' ||
      typeof value.captureEnabled !== 'boolean' ||
      typeof value.state !== 'string' ||
      !CAPTURE_STATES.has(value.state as CaptureState) ||
      !isIsoTimestamp(value.createdAt) ||
      !(value.lastOutputAt === null || isIsoTimestamp(value.lastOutputAt))) {
    throw new Error('sessions.json contains an invalid session.');
  }
  return {
    terminalId: value.terminalId,
    name: value.name,
    terminalTitle: value.terminalTitle,
    captureEnabled: value.captureEnabled,
    state: value.state as CaptureState,
    createdAt: value.createdAt,
    lastOutputAt: value.lastOutputAt,
  };
}

function parseOutputDocument(content: string): OutputDocument {
  const value = parseJsonObject(content, 'output document');
  if (value.version !== 1 ||
      typeof value.terminalId !== 'string' ||
      !isTerminalId(value.terminalId) ||
      !Number.isSafeInteger(value.sequence) ||
      (value.sequence as number) < 0 ||
      !isIsoTimestamp(value.capturedAt) ||
      !Array.isArray(value.lines) ||
      !value.lines.every((line) => typeof line === 'string') ||
      typeof value.truncated !== 'boolean') {
    throw new Error('Terminal output document is invalid.');
  }
  return {
    version: 1,
    terminalId: value.terminalId,
    sequence: value.sequence as number,
    capturedAt: value.capturedAt,
    lines: value.lines as string[],
    truncated: value.truncated,
  };
}

function parseResponseDocument(content: string, requestId: string): TerminalInputResponse {
  const value = parseJsonObject(content, 'response document');
  if (value.version !== 1 ||
      value.requestId !== requestId ||
      !isSafeRequestId(requestId) ||
      !(value.terminalId === null ||
        (typeof value.terminalId === 'string' && isTerminalId(value.terminalId))) ||
      typeof value.decision !== 'string' ||
      !FINAL_DECISIONS.has(value.decision as RequestDecision) ||
      !isIsoTimestamp(value.completedAt) ||
      !(value.message === undefined || typeof value.message === 'string')) {
    throw new Error('Response document is invalid.');
  }
  return {
    version: 1,
    requestId,
    terminalId: value.terminalId,
    decision: value.decision as RequestDecision,
    completedAt: value.completedAt,
    ...(typeof value.message === 'string' ? { message: value.message } : {}),
  };
}

function parseJsonObject(content: string, label: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(content.replace(/^\uFEFF/u, '')) as unknown;
  } catch (error: unknown) {
    throw new Error(`${label} contains invalid JSON.`, { cause: error });
  }
  if (!isRecord(value)) {
    throw new Error(`${label} must contain a JSON object.`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function normalizeInteger(value: number, minimum: number, maximum: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${label} must be an integer between ${minimum} and ${maximum}.`);
  }
  return value;
}

function createMcpRequestId(
  workspaceRoot: string,
  terminalId: string,
  idempotencyKey: string,
): string {
  const digest = createHash('sha256')
    .update(workspaceRoot)
    .update('\0')
    .update(terminalId)
    .update('\0')
    .update(idempotencyKey)
    .digest('hex')
    .slice(0, 32);
  return `req-mcp-${digest}`;
}

function assertSameProposal(
  existing: TerminalInputRequest,
  input: ProposeInputInput,
): void {
  const requestedExpiry = input.expireSeconds ?? DEFAULT_EXPIRE_SECONDS;
  const existingExpiry = (Date.parse(existing.expiresAt) - Date.parse(existing.createdAt)) / 1000;
  if (existing.terminalId !== input.terminalId ||
      existing.text !== input.text ||
      existing.suggestedMode !== input.suggestedMode ||
      existing.reason !== input.reason ||
      existingExpiry !== requestedExpiry) {
    throw new Error('idempotencyKey is already bound to a different terminal input proposal.');
  }
}

function assertInside(parent: string, child: string, message: string): void {
  const relative = path.relative(parent, child);
  if (relative !== '' &&
      !relative.startsWith(`..${path.sep}`) &&
      relative !== '..' &&
      !path.isAbsolute(relative)) {
    return;
  }
  throw new Error(message);
}

async function readUtf8(filePath: string, missingMessage: string): Promise<string> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(missingMessage, { cause: error });
    }
    throw error;
  }
}

async function readOptionalUtf8(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

async function renameWithRetry(source: string, destination: string): Promise<void> {
  const maximumAttempts = 20;
  for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
    try {
      await rename(source, destination);
      return;
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt === maximumAttempts || (code !== 'EPERM' && code !== 'EACCES')) {
        throw error;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, attempt * 5));
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
