import * as vscode from "vscode";

import { ApprovalController } from "./approval";
import { isAutoApprovalShellStateSafe } from './approvalModel';
import {
  DEFAULT_READ_ONLY_COMMAND_PATTERNS,
  evaluateApprovalPolicy,
  type ApprovalMode,
  type ApprovalPolicy,
} from "./approvalPolicy";
import { CaptureManager, type TerminalRequestTarget } from "./captureManager";
import type {
  RequestLimits,
  TerminalInputRequest,
  TerminalInputResponse,
} from "./requestProtocol";
import {
  type ApprovalDecision,
  RequestStateMachine,
} from "./requestStateMachine";
import { RequestWatcher } from "./requestWatcher";
import { WorkspaceBridge } from "./workspaceBridge";

export class RequestManager implements vscode.Disposable {
  private watcher: RequestWatcher<TerminalRequestTarget> | undefined;
  private approval: ApprovalController | undefined;
  private running = false;
  private heartbeat: NodeJS.Timeout | undefined;

  public constructor(
    private readonly bridge: WorkspaceBridge,
    private readonly captureManager: CaptureManager,
    private readonly output: vscode.OutputChannel,
  ) {}

  public async start(): Promise<void> {
    if (this.watcher !== undefined) {
      return;
    }
    this.running = true;
    const approval = new ApprovalController();
    this.approval = approval;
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
        this.requestApproval(request, target, approval),
      isTargetCurrent: (terminalId, target): boolean =>
        this.running &&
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
      completedRequestHistoryLimit: historyLimit,
      onError: (error): void => this.logError(error),
    });
    this.watcher = new RequestWatcher(
      this.bridge.requestsDirectoryPath,
      stateMachine,
      this.getLimits(),
      (error) => this.logError(error),
    );
    await this.watcher.start();
    await this.bridge.writeRuntimeStatus(true);
    this.heartbeat = setInterval(() => {
      void this.bridge.writeRuntimeStatus(true).catch((error: unknown) => {
        this.output.appendLine(
          JSON.stringify({
            event: 'runtime-heartbeat-error',
            message: error instanceof Error ? error.message : String(error),
            timestamp: new Date().toISOString(),
          }),
        );
      });
    }, 5000);
    this.output.appendLine(
      JSON.stringify({
        event: "request-watcher-ready",
        timestamp: new Date().toISOString(),
      }),
    );
  }

  public dispose(): void {
    this.running = false;
    if (this.heartbeat !== undefined) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }
    void this.bridge.writeRuntimeStatus(false).catch(() => undefined);
    this.watcher?.dispose();
    this.watcher = undefined;
    this.approval?.dispose();
    this.approval = undefined;
  }

  private getLimits(): RequestLimits {
    const requests = vscode.workspace.getConfiguration("agentTerminal.requests");
    return {
      maxCharacters: requests.get<number>("maxCharacters", 8192),
      maxLines: requests.get<number>("maxLines", 50),
      maxExpirySeconds: requests.get<number>("expireSeconds", 300),
      rejectSecretLikeInput: vscode.workspace
        .getConfiguration("agentTerminal.security")
        .get<boolean>("rejectSecretLikeInput", true),
    };
  }

  private async requestApproval(
    request: TerminalInputRequest,
    target: TerminalRequestTarget,
    approval: ApprovalController,
  ): Promise<ApprovalDecision> {
    const assessment = evaluateApprovalPolicy(
      request.text,
      this.getApprovalPolicy(),
    );
    if (!assessment.autoApprove || !isAutoApprovalShellStateSafe(target)) {
      return approval.requestApproval(request, target);
    }
    this.output.appendLine(
      JSON.stringify({
        decision: request.suggestedMode,
        event: "request-auto-approved",
        policy: "readOnlyAutoApprove",
        requestId: request.requestId,
        terminalId: request.terminalId,
        timestamp: new Date().toISOString(),
      }),
    );
    return request.suggestedMode;
  }

  private getApprovalPolicy(): ApprovalPolicy {
    const approval = vscode.workspace.getConfiguration("agentTerminal.approval");
    return {
      mode: approval.get<ApprovalMode>("mode", "always"),
      readOnlyCommandPatterns: approval.get<readonly string[]>(
        "readOnlyCommandPatterns",
        DEFAULT_READ_ONLY_COMMAND_PATTERNS,
      ),
      additionalDangerousCommandPatterns: approval.get<readonly string[]>(
        "additionalDangerousCommandPatterns",
        [],
      ),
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
