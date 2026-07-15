import * as vscode from "vscode";

import { CaptureManager } from "./captureManager";
import { RequestManager } from "./requestManager";
import { WorkspaceBridge } from "./workspaceBridge";

export function activate(context: vscode.ExtensionContext): void {
  const rawOutput = vscode.window.createOutputChannel(
    "Agent Terminal Bridge: Raw",
    { log: true },
  );
  const sanitizedOutput = vscode.window.createOutputChannel(
    "Agent Terminal Bridge: Sanitized",
    { log: true },
  );
  const { bridge, ready, unavailableReason } = createWorkspaceBridge(sanitizedOutput);
  const captureManager = new CaptureManager(
    rawOutput,
    sanitizedOutput,
    bridge,
    ready,
    unavailableReason,
  );
  const requestManager =
    bridge === undefined
      ? undefined
      : new RequestManager(bridge, captureManager, sanitizedOutput);
  if (requestManager !== undefined) {
    context.subscriptions.push(requestManager);
    void ready
      .then(() => requestManager.start())
      .catch((error: unknown) => {
        sanitizedOutput.appendLine(
          JSON.stringify({
            event: "request-manager-start-failed",
            message: error instanceof Error ? error.message : String(error),
            timestamp: new Date().toISOString(),
          }),
        );
      });
  }

  const enable = async (): Promise<void> => captureManager.enableActiveTerminal();
  const disable = async (): Promise<void> => captureManager.disableActiveTerminal();
  context.subscriptions.push(
    rawOutput,
    sanitizedOutput,
    captureManager,
    vscode.commands.registerCommand("agentTerminal.enableCapture", enable),
    vscode.commands.registerCommand("agentTerminal.disableCapture", disable),
    vscode.commands.registerCommand(
      "agentTerminal.renameSession",
      async () => captureManager.renameActiveSession(),
    ),
    vscode.commands.registerCommand(
      "agentTerminal.clearCapturedOutput",
      async () => captureManager.clearActiveOutput(),
    ),
    vscode.commands.registerCommand(
      "agentTerminal.openBridgeDirectory",
      async () => captureManager.openBridgeDirectory(),
    ),
    vscode.commands.registerCommand(
      "agentTerminal.showRawOutput",
      () => rawOutput.show(true),
    ),
    vscode.commands.registerCommand(
      "agentTerminal.showSanitizedOutput",
      () => sanitizedOutput.show(true),
    ),
    vscode.commands.registerCommand("agentTerminal.phase0.enableCapture", enable),
    vscode.commands.registerCommand("agentTerminal.phase0.disableCapture", disable),
  );
}

export function deactivate(): void {}

interface BridgeSetup {
  readonly bridge: WorkspaceBridge | undefined;
  readonly ready: Promise<void>;
  readonly unavailableReason: string | undefined;
}

function createWorkspaceBridge(output: vscode.OutputChannel): BridgeSetup {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (folder === undefined) {
    return {
      bridge: undefined,
      ready: Promise.resolve(),
      unavailableReason:
        "Agent Terminal Bridge requires an open workspace folder and will not write runtime data elsewhere.",
    };
  }
  if (folder.uri.scheme !== "file") {
    return {
      bridge: undefined,
      ready: Promise.resolve(),
      unavailableReason:
        `Workspace scheme "${folder.uri.scheme}" is not supported for Phase 1 persistence.`,
    };
  }
  if (
    !vscode.workspace
      .getConfiguration("agentTerminal.capture")
      .get<boolean>("persistToWorkspace", true)
  ) {
    return {
      bridge: undefined,
      ready: Promise.resolve(),
      unavailableReason:
        "Workspace persistence is disabled by agentTerminal.capture.persistToWorkspace.",
    };
  }

  const debounceMs = vscode.workspace
    .getConfiguration("agentTerminal.capture")
    .get<number>("writeDebounceMs", 300);
  const bridge = new WorkspaceBridge(folder.uri.fsPath, debounceMs, (error) => {
    output.appendLine(
      JSON.stringify({
        event: "workspace-bridge-error",
        message: error instanceof Error ? error.message : String(error),
        timestamp: new Date().toISOString(),
      }),
    );
  });
  const ready = bridge.initialize().then(async () => {
    if (!(await bridge.isIgnoredByGit())) {
      void vscode.window.showWarningMessage(
        "Add .agent-terminal/ to the first workspace folder's .gitignore before capture. " +
          "Terminal output may contain plaintext secrets.",
      );
    }
  });
  return { bridge, ready, unavailableReason: undefined };
}
