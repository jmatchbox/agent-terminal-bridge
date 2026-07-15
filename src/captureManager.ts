import * as vscode from "vscode";

import { stripAnsi } from "./ansi";

type CaptureState = "waiting" | "armed" | "capturing" | "unavailable";

interface CaptureSession {
  readonly terminal: vscode.Terminal;
  activeReaders: number;
  state: CaptureState;
  timeout: NodeJS.Timeout | undefined;
}

interface ChunkRecord {
  readonly chunk: string;
  readonly command: string;
  readonly terminal: string;
  readonly timestamp: string;
}

export class CaptureManager implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly sessions = new Map<vscode.Terminal, CaptureSession>();
  private readonly statusBar = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100,
  );

  public constructor(
    private readonly rawOutput: vscode.OutputChannel,
    private readonly sanitizedOutput: vscode.OutputChannel,
  ) {
    this.statusBar.command = "agentTerminal.phase0.enableCapture";
    this.statusBar.name = "Agent Terminal Bridge Phase 0";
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
        this.disable(terminal, false);
      }),
    );
    this.updateStatusBar();
  }

  public dispose(): void {
    for (const session of this.sessions.values()) {
      this.clearTimeout(session);
    }
    this.sessions.clear();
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

    if (this.sessions.has(terminal)) {
      await vscode.window.showInformationMessage(
        `Capture is already enabled for terminal "${terminal.name}".`,
      );
      return;
    }

    const session: CaptureSession = {
      terminal,
      activeReaders: 0,
      state: terminal.shellIntegration === undefined ? "waiting" : "armed",
      timeout: undefined,
    };
    this.sessions.set(terminal, session);

    if (session.state === "waiting") {
      this.startShellIntegrationTimeout(session);
      await vscode.window.showWarningMessage(
        `Capture is waiting for shell integration in terminal "${terminal.name}".`,
      );
    } else {
      await this.showArmedWarning(terminal);
    }
    this.updateStatusBar();
  }

  public async disableActiveTerminal(): Promise<void> {
    const terminal = vscode.window.activeTerminal;
    if (terminal === undefined || !this.sessions.has(terminal)) {
      await vscode.window.showInformationMessage(
        "Agent Terminal Bridge: Capture is not enabled for the active terminal.",
      );
      return;
    }

    this.disable(terminal, true);
  }

  private clearTimeout(session: CaptureSession): void {
    if (session.timeout !== undefined) {
      clearTimeout(session.timeout);
      session.timeout = undefined;
    }
  }

  private disable(terminal: vscode.Terminal, notify: boolean): void {
    const session = this.sessions.get(terminal);
    if (session === undefined) {
      return;
    }

    this.clearTimeout(session);
    this.sessions.delete(terminal);
    this.appendLifecycleRecord("capture-disabled", terminal);
    this.updateStatusBar();

    if (notify) {
      void vscode.window.showInformationMessage(
        `Capture disabled for terminal "${terminal.name}".`,
      );
    }
  }

  private handleExecutionStart(
    event: vscode.TerminalShellExecutionStartEvent,
  ): void {
    const session = this.sessions.get(event.terminal);
    if (session === undefined) {
      return;
    }

    this.clearTimeout(session);
    session.state = "capturing";
    session.activeReaders += 1;
    this.updateStatusBar();

    const command = event.execution.commandLine.value;
    this.appendLifecycleRecord("execution-start", event.terminal, command);

    let stream: AsyncIterable<string>;
    try {
      stream = event.execution.read();
    } catch (error: unknown) {
      this.handleReaderFailure(session, error);
      return;
    }

    void this.consumeExecution(session, command, stream);
  }

  private handleExecutionEnd(event: vscode.TerminalShellExecutionEndEvent): void {
    if (!this.sessions.has(event.terminal)) {
      return;
    }

    const exitCode = event.exitCode === undefined ? "unknown" : String(event.exitCode);
    this.appendLifecycleRecord(
      "execution-end",
      event.terminal,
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
    this.appendLifecycleRecord("shell-integration-ready", terminal);
    this.updateStatusBar();
    void this.showArmedWarning(terminal);
  }

  private async consumeExecution(
    session: CaptureSession,
    command: string,
    stream: AsyncIterable<string>,
  ): Promise<void> {
    try {
      for await (const chunk of stream) {
        if (this.sessions.get(session.terminal) !== session) {
          break;
        }

        const baseRecord = {
          command,
          terminal: session.terminal.name,
          timestamp: new Date().toISOString(),
        };
        this.appendChunk(this.rawOutput, { ...baseRecord, chunk });
        this.appendChunk(this.sanitizedOutput, {
          ...baseRecord,
          chunk: stripAnsi(chunk),
        });
      }
    } catch (error: unknown) {
      if (this.sessions.get(session.terminal) === session) {
        this.logError("execution-read-failed", session.terminal, error);
      }
    } finally {
      session.activeReaders = Math.max(0, session.activeReaders - 1);
      if (this.sessions.get(session.terminal) === session) {
        session.state = session.activeReaders === 0 ? "armed" : "capturing";
        this.updateStatusBar();
      }
    }
  }

  private handleReaderFailure(session: CaptureSession, error: unknown): void {
    session.activeReaders = Math.max(0, session.activeReaders - 1);
    session.state = session.activeReaders === 0 ? "armed" : "capturing";
    this.logError("execution-read-start-failed", session.terminal, error);
    this.updateStatusBar();
  }

  private appendChunk(channel: vscode.OutputChannel, record: ChunkRecord): void {
    channel.appendLine(JSON.stringify(record));
  }

  private appendLifecycleRecord(
    event: string,
    terminal: vscode.Terminal,
    detail?: string,
  ): void {
    const record = JSON.stringify({
      detail,
      event,
      terminal: terminal.name,
      timestamp: new Date().toISOString(),
    });
    this.rawOutput.appendLine(record);
    this.sanitizedOutput.appendLine(record);
  }

  private logError(
    event: string,
    terminal: vscode.Terminal,
    error: unknown,
  ): void {
    const message = error instanceof Error ? error.message : String(error);
    this.appendLifecycleRecord(event, terminal, message);
  }

  private startShellIntegrationTimeout(session: CaptureSession): void {
    const configuredTimeout = vscode.workspace
      .getConfiguration("agentTerminal.phase0")
      .get<number>("shellIntegrationTimeoutMs", 5000);

    session.timeout = setTimeout(() => {
      session.timeout = undefined;
      if (
        this.sessions.get(session.terminal) !== session ||
        session.terminal.shellIntegration !== undefined
      ) {
        return;
      }

      session.state = "unavailable";
      this.appendLifecycleRecord("shell-integration-unavailable", session.terminal);
      this.updateStatusBar();
      void vscode.window.showWarningMessage(
        `Shell integration is unavailable in terminal "${session.terminal.name}". ` +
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
      this.statusBar.tooltip = "Open a terminal before enabling Phase 0 capture.";
      this.statusBar.command = "agentTerminal.phase0.enableCapture";
      this.statusBar.show();
      return;
    }

    const session = this.sessions.get(terminal);
    if (session === undefined) {
      this.statusBar.text = "$(circle-slash) ATB: Off";
      this.statusBar.tooltip = `Capture is disabled for "${terminal.name}".`;
      this.statusBar.command = "agentTerminal.phase0.enableCapture";
      this.statusBar.show();
      return;
    }

    const presentation: Record<CaptureState, { icon: string; label: string }> = {
      armed: { icon: "$(radio-tower)", label: "Armed" },
      capturing: { icon: "$(record)", label: "Capturing" },
      unavailable: { icon: "$(warning)", label: "Unavailable" },
      waiting: { icon: "$(sync~spin)", label: "Waiting" },
    };
    const current = presentation[session.state];
    this.statusBar.text = `${current.icon} ATB: ${current.label}`;
    this.statusBar.tooltip =
      session.state === "unavailable"
        ? `Shell integration is unavailable in "${terminal.name}"; no output is captured.`
        : `Phase 0 capture state for "${terminal.name}": ${session.state}.`;
    this.statusBar.command = "agentTerminal.phase0.disableCapture";
    this.statusBar.show();
  }
}
