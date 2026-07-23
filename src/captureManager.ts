import * as vscode from "vscode";

import { StreamingAnsiSanitizer } from "./ansi";
import { StreamingLineParser } from "./lineParser";
import { LineRingBuffer } from "./ringBuffer";
import { TerminalRegistry, type TerminalIdentity } from "./terminalRegistry";
import type { CaptureState, OutputSnapshot } from "./types";
import { WorkspaceBridge } from "./workspaceBridge";

const CAPTURE_EVENT_LOOP_SLICE_MS = 10;

interface CaptureSession {
  readonly identity: TerminalIdentity;
  readonly buffer: LineRingBuffer;
  readonly lineParser: StreamingLineParser;
  readonly ansiSanitizer: StreamingAnsiSanitizer;
  readonly maxLines: number;
  readonly stripAnsi: boolean;
  activeReaders: number;
  state: CaptureState;
  timeout: NodeJS.Timeout | undefined;
  syncTimeout: NodeJS.Timeout | undefined;
  lastOutputAt: string | null;
}

interface ChunkRecord {
  readonly chunk: string;
  readonly command: string;
  readonly terminal: string;
  readonly terminalId: string;
  readonly timestamp: string;
}

export interface TerminalRequestTarget {
  readonly terminal: vscode.Terminal;
  readonly terminalId: string;
  readonly name: string;
  readonly terminalTitle: string;
  readonly shellIntegrationAvailable: boolean;
  readonly shellExecutionActive: boolean;
}

export class CaptureManager implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly sessions = new Map<vscode.Terminal, CaptureSession>();
  private readonly capturedExecutions = new WeakSet<vscode.TerminalShellExecution>();
  private readonly registry = new TerminalRegistry();
  private readonly statusBar = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100,
  );
  private readonly sessionSyncDebounceMs: number;
  private readonly logChunks: boolean;

  public constructor(
    private readonly rawOutput: vscode.OutputChannel,
    private readonly sanitizedOutput: vscode.OutputChannel,
    private readonly bridge: WorkspaceBridge | undefined,
    private readonly bridgeReady: Promise<void>,
    private readonly bridgeUnavailableReason: string | undefined,
  ) {
    const captureConfiguration = vscode.workspace.getConfiguration(
      "agentTerminal.capture",
    );
    this.sessionSyncDebounceMs = captureConfiguration.get<number>(
      "writeDebounceMs",
      300,
    );
    this.logChunks = captureConfiguration.get<boolean>("logChunks", false);
    this.statusBar.command = "agentTerminal.enableCapture";
    this.statusBar.name = "Agent Terminal Bridge";
    this.disposables.push(
      this.statusBar,
      vscode.window.onDidStartTerminalShellExecution((event) => {
        this.handleExecutionStart(event);
      }),
      vscode.window.onDidEndTerminalShellExecution((event) => {
        this.handleExecutionEnd(event);
      }),
      vscode.window.onDidChangeTerminalShellIntegration((event) => {
        this.handleShellIntegrationChange(event.terminal);
      }),
      vscode.window.onDidChangeActiveTerminal(() => {
        this.updateStatusBar();
      }),
      vscode.window.onDidCloseTerminal((terminal) => {
        this.handleTerminalClose(terminal);
      }),
    );
    this.updateStatusBar();
  }

  public dispose(): void {
    for (const session of this.sessions.values()) {
      this.clearTimeout(session);
    }
    this.sessions.clear();
    void this.bridge?.flush().catch((error: unknown) => this.logBridgeError(error));
    vscode.Disposable.from(...this.disposables).dispose();
  }

  public async enableActiveTerminal(): Promise<void> {
    const terminal = vscode.window.activeTerminal;
    if (terminal === undefined) {
      await vscode.window.showWarningMessage(
        "Agent Terminal Bridge: No active terminal is available.",
      );
      return;
    }
    if (!(await this.ensureBridgeReady())) {
      return;
    }
    if (this.sessions.has(terminal)) {
      await vscode.window.showInformationMessage(
        `Capture is already enabled for terminal "${terminal.name}".`,
      );
      return;
    }

    const captureConfiguration = vscode.workspace.getConfiguration("agentTerminal.capture");
    const maxLines = captureConfiguration.get<number>("maxLines", 2000);
    const identity = this.registry.create(terminal);
    const session: CaptureSession = {
      identity,
      buffer: new LineRingBuffer(maxLines),
      lineParser: new StreamingLineParser(),
      ansiSanitizer: new StreamingAnsiSanitizer(),
      maxLines,
      stripAnsi: captureConfiguration.get<boolean>("stripAnsi", true),
      activeReaders: 0,
      state: terminal.shellIntegration === undefined ? "waiting" : "armed",
      timeout: undefined,
      syncTimeout: undefined,
      lastOutputAt: null,
    };
    this.sessions.set(terminal, session);
    this.updateStatusBar();
    await this.syncSession(session);

    if (session.state === "waiting") {
      this.startShellIntegrationTimeout(session);
      await vscode.window.showWarningMessage(
        `Capture is waiting for shell integration in terminal "${terminal.name}".`,
      );
    } else {
      await this.showArmedWarning(terminal);
    }
  }

  public async disableActiveTerminal(): Promise<void> {
    const terminal = vscode.window.activeTerminal;
    if (terminal === undefined || !this.sessions.has(terminal)) {
      await vscode.window.showInformationMessage(
        "Agent Terminal Bridge: Capture is not enabled for the active terminal.",
      );
      return;
    }
    await this.disable(terminal, true);
  }

  public async renameActiveSession(): Promise<void> {
    const terminal = vscode.window.activeTerminal;
    const session = terminal === undefined ? undefined : this.sessions.get(terminal);
    if (terminal === undefined || session === undefined) {
      await vscode.window.showWarningMessage(
        "Enable capture for the active terminal before renaming its session.",
      );
      return;
    }
    const name = await vscode.window.showInputBox({
      title: "Rename Agent Terminal Bridge session",
      prompt: "This changes the user-readable name, not the terminal ID or output filename.",
      value: session.identity.name,
      validateInput: (value) =>
        value.trim().length === 0 ? "Session name cannot be empty." : undefined,
    });
    if (name === undefined) {
      return;
    }
    this.registry.rename(terminal, name);
    await this.syncSession(session);
    this.updateStatusBar();
  }

  public async clearActiveOutput(): Promise<void> {
    const terminal = vscode.window.activeTerminal;
    const session = terminal === undefined ? undefined : this.sessions.get(terminal);
    if (session === undefined || this.bridge === undefined) {
      await vscode.window.showWarningMessage(
        "Enable capture for the active terminal before clearing its output.",
      );
      return;
    }
    session.buffer.clear();
    session.lineParser.clear();
    session.ansiSanitizer.reset();
    session.lastOutputAt = null;
    await this.bridge.clearOutput(session.identity.terminalId);
    await this.syncSession(session);
    await vscode.window.showInformationMessage(
      `Captured output cleared for session "${session.identity.name}".`,
    );
  }

  public async openBridgeDirectory(): Promise<void> {
    if (!(await this.ensureBridgeReady()) || this.bridge === undefined) {
      return;
    }
    await vscode.env.openExternal(vscode.Uri.file(this.bridge.directoryPath));
  }

  public resolveRequestTarget(
    terminalId: string,
  ): TerminalRequestTarget | undefined {
    for (const session of this.sessions.values()) {
      if (
        this.isActiveRequestSession(session, terminalId)
      ) {
        return {
          terminal: session.identity.terminal,
          terminalId,
          name: session.identity.name,
          terminalTitle: session.identity.terminal.name,
          shellIntegrationAvailable:
            session.identity.terminal.shellIntegration !== undefined,
          shellExecutionActive: session.activeReaders > 0,
        };
      }
    }
    return undefined;
  }

  public isRequestTargetCurrent(
    terminalId: string,
    target: TerminalRequestTarget,
  ): boolean {
    const session = this.sessions.get(target.terminal);
    return (
      session !== undefined &&
      this.isActiveRequestSession(session, terminalId) &&
      session.identity.terminal.name === target.terminalTitle &&
      (session.identity.terminal.shellIntegration !== undefined) ===
        target.shellIntegrationAvailable &&
      (session.activeReaders > 0) === target.shellExecutionActive
    );
  }

  public sendRequestInput(
    target: TerminalRequestTarget,
    text: string,
    addNewLine: boolean,
  ): void {
    target.terminal.show(true);
    const shellIntegration = target.terminal.shellIntegration;
    if (
      !addNewLine ||
      target.shellExecutionActive ||
      shellIntegration === undefined
    ) {
      target.terminal.sendText(text, addNewLine);
      return;
    }

    const execution = shellIntegration.executeCommand(text);
    this.captureExecution(target.terminal, execution);
  }

  private async ensureBridgeReady(): Promise<boolean> {
    if (this.bridge === undefined) {
      await vscode.window.showErrorMessage(
        this.bridgeUnavailableReason ??
          "Agent Terminal Bridge requires an open local workspace folder.",
      );
      return false;
    }
    try {
      await this.bridgeReady;
      return true;
    } catch (error: unknown) {
      this.logBridgeError(error);
      await vscode.window.showErrorMessage(
        `Agent Terminal Bridge could not initialize its workspace data: ${errorMessage(error)}`,
      );
      return false;
    }
  }

  private clearTimeout(session: CaptureSession): void {
    if (session.timeout !== undefined) {
      clearTimeout(session.timeout);
      session.timeout = undefined;
    }
    if (session.syncTimeout !== undefined) {
      clearTimeout(session.syncTimeout);
      session.syncTimeout = undefined;
    }
  }

  private async disable(terminal: vscode.Terminal, notify: boolean): Promise<void> {
    const session = this.sessions.get(terminal);
    if (session === undefined) {
      return;
    }
    this.clearTimeout(session);
    this.sessions.delete(terminal);
    session.state = "disabled";
    this.appendLifecycleRecord("capture-disabled", session);
    if (this.bridge !== undefined) {
      await this.bridge.removeOutput(session.identity.terminalId);
      await this.syncSession(session);
    }
    this.updateStatusBar();
    if (notify) {
      await vscode.window.showInformationMessage(
        `Capture disabled for terminal "${terminal.name}".`,
      );
    }
  }

  private handleTerminalClose(terminal: vscode.Terminal): void {
    const session = this.sessions.get(terminal);
    const identity = this.registry.remove(terminal);
    if (session !== undefined) {
      this.clearTimeout(session);
      this.sessions.delete(terminal);
      this.appendLifecycleRecord("terminal-closed", session);
    }
    if (identity !== undefined && this.bridge !== undefined) {
      void this.bridge
        .removeSession(identity.terminalId)
        .catch((error: unknown) => this.logBridgeError(error));
    }
    this.updateStatusBar();
  }

  private handleExecutionStart(
    event: vscode.TerminalShellExecutionStartEvent,
  ): void {
    this.captureExecution(event.terminal, event.execution);
  }

  private captureExecution(
    terminal: vscode.Terminal,
    execution: vscode.TerminalShellExecution,
  ): void {
    const session = this.sessions.get(terminal);
    if (session === undefined) {
      return;
    }
    if (this.capturedExecutions.has(execution)) {
      return;
    }
    this.capturedExecutions.add(execution);
    this.clearTimeout(session);
    session.state = "capturing";
    session.activeReaders += 1;
    let stream: AsyncIterable<string>;
    try {
      // VS Code only retains execution output written after read() is called.
      // Start the reader before file synchronization, UI updates, or logging so
      // short commands cannot finish before capture is attached.
      stream = execution.read();
    } catch (error: unknown) {
      this.handleReaderFailure(
        session,
        execution.commandLine.value,
        error,
      );
      return;
    }
    void this.syncSession(session);
    this.updateStatusBar();

    const command = execution.commandLine.value;
    this.appendLifecycleRecord("execution-start", session, command);
    void this.consumeExecution(session, command, stream);
  }

  private handleExecutionEnd(event: vscode.TerminalShellExecutionEndEvent): void {
    const session = this.sessions.get(event.terminal);
    if (session === undefined) {
      return;
    }
    const exitCode = event.exitCode === undefined ? "unknown" : String(event.exitCode);
    this.appendLifecycleRecord(
      "execution-end",
      session,
      `${event.execution.commandLine.value} (exitCode=${exitCode})`,
    );
  }

  private handleShellIntegrationChange(terminal: vscode.Terminal): void {
    const session = this.sessions.get(terminal);
    if (session === undefined || terminal.shellIntegration === undefined) {
      return;
    }
    this.clearTimeout(session);
    if (session.activeReaders === 0) {
      session.state = "armed";
    }
    this.appendLifecycleRecord("shell-integration-ready", session);
    void this.syncSession(session);
    this.updateStatusBar();
    if (session.state === "armed") {
      void this.showArmedWarning(terminal);
    }
  }

  private async consumeExecution(
    session: CaptureSession,
    command: string,
    stream: AsyncIterable<string>,
  ): Promise<void> {
    let yieldDeadline = Date.now() + CAPTURE_EVENT_LOOP_SLICE_MS;
    try {
      for await (const chunk of stream) {
        if (this.sessions.get(session.identity.terminal) !== session) {
          break;
        }
        const timestamp = new Date().toISOString();
        const baseRecord = {
          command,
          terminal: session.identity.terminal.name,
          terminalId: session.identity.terminalId,
          timestamp,
        };
        if (this.logChunks) {
          this.appendChunk(this.rawOutput, { ...baseRecord, chunk });
        }
        const sanitized = session.stripAnsi
          ? session.ansiSanitizer.push(chunk)
          : chunk;
        if (this.logChunks) {
          this.appendChunk(this.sanitizedOutput, {
            ...baseRecord,
            chunk: sanitized,
          });
        }
        if (sanitized.length > 0) {
          const parsed = session.lineParser.push(sanitized);
          session.buffer.append(parsed.lines);
          session.lastOutputAt = timestamp;
          this.publishOutput(session, timestamp);
          this.scheduleSessionSync(session);
        }
        if (Date.now() >= yieldDeadline) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          yieldDeadline = Date.now() + CAPTURE_EVENT_LOOP_SLICE_MS;
        }
      }
    } catch (error: unknown) {
      if (this.sessions.get(session.identity.terminal) === session) {
        this.logError("execution-read-failed", session, error);
      }
    } finally {
      session.ansiSanitizer.finish();
      session.lineParser.finish();
      session.activeReaders = Math.max(0, session.activeReaders - 1);
      if (this.sessions.get(session.identity.terminal) === session) {
        this.clearScheduledSessionSync(session);
        if (session.state !== "error") {
          session.state = session.activeReaders === 0 ? "armed" : "capturing";
        }
        void this.syncSession(session);
        this.updateStatusBar();
      }
    }
  }

  private publishOutput(session: CaptureSession, capturedAt: string): void {
    if (this.bridge === undefined) {
      return;
    }
    this.bridge.scheduleOutputFactory(
      session.identity.terminalId,
      () => this.createOutputSnapshot(session, capturedAt),
      (error: unknown) => {
        this.handleOutputWriteFailure(session, error);
      },
    );
  }

  private createOutputSnapshot(
    session: CaptureSession,
    capturedAt: string,
  ): OutputSnapshot {
    const buffer = session.buffer.snapshot();
    const lines = [...buffer.lines];
    if (session.lineParser.partialLine.length > 0) {
      lines.push(session.lineParser.partialLine);
    }
    const overflow = Math.max(0, lines.length - session.maxLines);
    return {
      terminalId: session.identity.terminalId,
      capturedAt,
      lines: overflow > 0 ? lines.slice(overflow) : lines,
      truncated:
        buffer.truncated || session.lineParser.hasTruncatedLine || overflow > 0,
    };
  }

  private scheduleSessionSync(session: CaptureSession): void {
    if (session.syncTimeout !== undefined) {
      clearTimeout(session.syncTimeout);
    }
    session.syncTimeout = setTimeout(() => {
      session.syncTimeout = undefined;
      if (this.sessions.get(session.identity.terminal) === session) {
        void this.syncSession(session);
      }
    }, this.sessionSyncDebounceMs);
  }

  private clearScheduledSessionSync(session: CaptureSession): void {
    if (session.syncTimeout !== undefined) {
      clearTimeout(session.syncTimeout);
      session.syncTimeout = undefined;
    }
  }

  private isActiveRequestSession(
    session: CaptureSession,
    terminalId: string,
  ): boolean {
    return (
      session.identity.terminalId === terminalId &&
      (session.state === "armed" || session.state === "capturing")
    );
  }

  private handleOutputWriteFailure(
    session: CaptureSession,
    error: unknown,
  ): void {
    if (this.sessions.get(session.identity.terminal) !== session) {
      return;
    }
    session.state = "error";
    this.logError("output-write-failed", session, error);
    void this.syncSession(session);
    this.updateStatusBar();
    void vscode.window.showErrorMessage(
      `Agent Terminal Bridge could not publish output for session ` +
        `"${session.identity.name}": ${errorMessage(error)}`,
    );
  }

  private handleReaderFailure(
    session: CaptureSession,
    command: string,
    error: unknown,
  ): void {
    session.activeReaders = Math.max(0, session.activeReaders - 1);
    session.state = session.activeReaders === 0 ? "armed" : "capturing";
    this.appendLifecycleRecord("execution-start", session, command);
    this.logError("execution-read-start-failed", session, error);
    void this.syncSession(session);
    this.updateStatusBar();
  }

  private appendChunk(channel: vscode.OutputChannel, record: ChunkRecord): void {
    channel.appendLine(JSON.stringify(record));
  }

  private appendLifecycleRecord(
    event: string,
    session: CaptureSession,
    detail?: string,
  ): void {
    const record = JSON.stringify({
      detail,
      event,
      terminal: session.identity.terminal.name,
      terminalId: session.identity.terminalId,
      timestamp: new Date().toISOString(),
    });
    this.rawOutput.appendLine(record);
    this.sanitizedOutput.appendLine(record);
  }

  private logError(event: string, session: CaptureSession, error: unknown): void {
    this.appendLifecycleRecord(event, session, errorMessage(error));
  }

  private logBridgeError(error: unknown): void {
    this.sanitizedOutput.appendLine(
      JSON.stringify({
        event: "workspace-bridge-error",
        message: errorMessage(error),
        timestamp: new Date().toISOString(),
      }),
    );
  }

  private syncSession(session: CaptureSession): Promise<void> {
    if (this.bridge === undefined) {
      return Promise.resolve();
    }
    const metadata = this.registry.toMetadata(
      session.identity,
      session.state,
      session.state !== "disabled",
      session.lastOutputAt,
    );
    return this.bridge.upsertSession(metadata).catch((error: unknown) => {
      session.state = "error";
      this.logBridgeError(error);
      this.updateStatusBar();
    });
  }

  private startShellIntegrationTimeout(session: CaptureSession): void {
    const configuredTimeout = vscode.workspace
      .getConfiguration("agentTerminal.capture")
      .get<number>("shellIntegrationTimeoutMs", 5000);
    session.timeout = setTimeout(() => {
      session.timeout = undefined;
      if (
        this.sessions.get(session.identity.terminal) !== session ||
        session.identity.terminal.shellIntegration !== undefined
      ) {
        return;
      }
      session.state = "unavailable";
      this.appendLifecycleRecord("shell-integration-unavailable", session);
      void this.syncSession(session);
      this.updateStatusBar();
      void vscode.window.showWarningMessage(
        `Shell integration is unavailable in terminal "${session.identity.terminal.name}". ` +
          "No terminal output is being captured.",
      );
    }, configuredTimeout);
  }

  private async showArmedWarning(terminal: vscode.Terminal): Promise<void> {
    await vscode.window.showWarningMessage(
      `Capture is armed for terminal "${terminal.name}". ` +
        "VS Code cannot expose an execution that started before capture was enabled; " +
        "restart SSH or the current long-running command before validating capture.",
    );
  }

  private updateStatusBar(): void {
    const terminal = vscode.window.activeTerminal;
    if (terminal === undefined) {
      this.statusBar.text = "$(terminal) ATB: No terminal";
      this.statusBar.tooltip = "Open a terminal before enabling capture.";
      this.statusBar.command = "agentTerminal.enableCapture";
      this.statusBar.show();
      return;
    }
    const session = this.sessions.get(terminal);
    if (session === undefined) {
      this.statusBar.text = "$(circle-slash) ATB: Off";
      this.statusBar.tooltip = `Capture is disabled for "${terminal.name}".`;
      this.statusBar.command = "agentTerminal.enableCapture";
      this.statusBar.show();
      return;
    }
    const presentation: Record<CaptureState, { icon: string; label: string }> = {
      armed: { icon: "$(radio-tower)", label: "Armed" },
      capturing: { icon: "$(record)", label: "Capturing" },
      disabled: { icon: "$(circle-slash)", label: "Off" },
      error: { icon: "$(error)", label: "Error" },
      stale: { icon: "$(debug-disconnect)", label: "Stale" },
      unavailable: { icon: "$(warning)", label: "Unavailable" },
      waiting: { icon: "$(sync~spin)", label: "Waiting" },
    };
    const current = presentation[session.state];
    this.statusBar.text = `${current.icon} ATB: ${current.label}`;
    this.statusBar.tooltip =
      `Session "${session.identity.name}" (${session.identity.terminalId})\n` +
      `Capture state: ${session.state}`;
    this.statusBar.command = "agentTerminal.disableCapture";
    this.statusBar.show();
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
