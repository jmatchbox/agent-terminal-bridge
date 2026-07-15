import * as vscode from "vscode";

import { ApprovalController } from "./approval";
import { CaptureManager, type TerminalRequestTarget } from "./captureManager";
import type { RequestLimits, TerminalInputResponse } from "./requestProtocol";
import {
  type ApprovalDecision,
  RequestStateMachine,
} from "./requestStateMachine";
import { RequestWatcher } from "./requestWatcher";
import { WorkspaceBridge } from "./workspaceBridge";

export class RequestManager implements vscode.Disposable {
  private watcher: RequestWatcher<TerminalRequestTarget> | undefined;

  public constructor(
    private readonly bridge: WorkspaceBridge,
    private readonly captureManager: CaptureManager,
    private readonly output: vscode.OutputChannel,
  ) {}

  public async start(): Promise<void> {
    if (this.watcher !== undefined) {
      return;
    }
    const approval = new ApprovalController();
    const historyLimit = vscode.workspace
      .getConfiguration("agentTerminal.requests")
      .get<number>("historyLimit", 20);
    await this.bridge.cleanupCompletedRequestHistory(historyLimit);
    const stateMachine = new RequestStateMachine<TerminalRequestTarget>({
      responseExists: (requestId): Promise<boolean> =>
        this.bridge.responseExists(requestId),
      resolveTarget: (terminalId): TerminalRequestTarget | undefined =>
        this.captureManager.resolveRequestTarget(terminalId),
      requestApproval: (request, target): Promise<ApprovalDecision> =>
        approval.requestApproval(request, target),
      isTargetCurrent: (terminalId, target): boolean =>
        this.captureManager.isRequestTargetCurrent(terminalId, target),
      sendText: (target, text, addNewLine): void => {
        target.terminal.show(true);
        target.terminal.sendText(text, addNewLine);
      },
      writeResponse: async (response): Promise<void> => {
        await this.bridge.writeResponse(response);
        this.logResponse(response);
      },
      cleanupHistory: (): Promise<void> =>
        this.bridge.cleanupCompletedRequestHistory(historyLimit),
      onError: (error): void => this.logError(error),
    });
    this.watcher = new RequestWatcher(
      this.bridge.requestsDirectoryPath,
      stateMachine,
      this.getLimits(),
      (error) => this.logError(error),
    );
    await this.watcher.start();
    this.output.appendLine(
      JSON.stringify({
        event: "request-watcher-ready",
        timestamp: new Date().toISOString(),
      }),
    );
  }

  public dispose(): void {
    this.watcher?.dispose();
    this.watcher = undefined;
  }

  private getLimits(): RequestLimits {
    const requests = vscode.workspace.getConfiguration("agentTerminal.requests");
    return {
      maxCharacters: requests.get<number>("maxCharacters", 8192),
      maxLines: requests.get<number>("maxLines", 50),
      rejectSecretLikeInput: vscode.workspace
        .getConfiguration("agentTerminal.security")
        .get<boolean>("rejectSecretLikeInput", true),
    };
  }

  private logResponse(response: TerminalInputResponse): void {
    this.output.appendLine(
      JSON.stringify({
        decision: response.decision,
        event: "request-completed",
        requestId: response.requestId,
        terminalId: response.terminalId,
        timestamp: response.completedAt,
      }),
    );
  }

  private logError(error: unknown): void {
    this.output.appendLine(
      JSON.stringify({
        event: "request-error",
        message: error instanceof Error ? error.message : String(error),
        timestamp: new Date().toISOString(),
      }),
    );
    void vscode.window.showErrorMessage(
      "Agent Terminal Bridge request processing failed. No further request action will be attempted automatically.",
    );
  }
}
