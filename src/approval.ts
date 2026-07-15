import * as vscode from "vscode";

import type { TerminalRequestTarget } from "./captureManager";
import {
  countLines,
  isMultiline,
  type TerminalInputRequest,
} from "./requestProtocol";
import type { ApprovalDecision } from "./requestStateMachine";
import { classifyRisk } from "./riskClassifier";

interface ApprovalItem extends vscode.MessageItem {
  readonly decision: ApprovalDecision;
}

export class ApprovalController {
  public async requestApproval(
    request: TerminalInputRequest,
    target: TerminalRequestTarget,
  ): Promise<ApprovalDecision> {
    target.terminal.show(true);
    const multiline = isMultiline(request.text);
    const lineCount = countLines(request.text);
    const assessment = classifyRisk(request.text);
    const warningDetail =
      assessment.warnings.length === 0
        ? "No known high-risk pattern was detected. This is not a security guarantee."
        : `Warnings:\n- ${assessment.warnings.join("\n- ")}`;
    const detail = [
      `Session: ${target.name}`,
      `Terminal title: ${target.terminalTitle}`,
      `Terminal ID: ${target.terminalId}`,
      `Requested mode: ${request.suggestedMode}`,
      `Reason: ${request.reason}`,
      `Lines: ${lineCount}`,
      "The text is sent to the terminal's current input position. The extension cannot verify that the terminal is at an idle shell prompt.",
      warningDetail,
      "",
      "Requested text:",
      request.text,
    ].join("\n");
    const reject: ApprovalItem = { title: "Reject", decision: "rejected", isCloseAffordance: true };
    const run: ApprovalItem = {
      title: multiline ? `Run ${lineCount} lines` : "Run",
      decision: "run",
    };
    const items: ApprovalItem[] = multiline
      ? [run, reject]
      : [
          { title: "Paste Only", decision: "pasteOnly" },
          run,
          reject,
        ];
    const selected = await vscode.window.showWarningMessage<ApprovalItem>(
      `Agent requests terminal input for "${target.name}"`,
      { modal: true, detail },
      ...items,
    );
    return selected?.decision ?? "rejected";
  }
}
