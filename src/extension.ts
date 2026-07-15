import * as vscode from "vscode";

import { CaptureManager } from "./captureManager";

export function activate(context: vscode.ExtensionContext): void {
  const rawOutput = vscode.window.createOutputChannel(
    "Agent Terminal Bridge: Raw",
    { log: true },
  );
  const sanitizedOutput = vscode.window.createOutputChannel(
    "Agent Terminal Bridge: Sanitized",
    { log: true },
  );
  const captureManager = new CaptureManager(rawOutput, sanitizedOutput);

  context.subscriptions.push(
    rawOutput,
    sanitizedOutput,
    captureManager,
    vscode.commands.registerCommand(
      "agentTerminal.phase0.enableCapture",
      async () => captureManager.enableActiveTerminal(),
    ),
    vscode.commands.registerCommand(
      "agentTerminal.phase0.disableCapture",
      async () => captureManager.disableActiveTerminal(),
    ),
    vscode.commands.registerCommand(
      "agentTerminal.phase0.showRawOutput",
      () => rawOutput.show(true),
    ),
    vscode.commands.registerCommand(
      "agentTerminal.phase0.showSanitizedOutput",
      () => sanitizedOutput.show(true),
    ),
  );
}

export function deactivate(): void {}
