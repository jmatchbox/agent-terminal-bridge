import * as vscode from "vscode";

import { createApprovalPresentation } from "./approvalModel";
import type { TerminalRequestTarget } from "./captureManager";
import type { TerminalInputRequest } from "./requestProtocol";
import { RequestPreviewProvider } from "./requestPreviewProvider";
import type { ApprovalDecision } from "./requestStateMachine";

interface ApprovalItem extends vscode.MessageItem {
  readonly decision: ApprovalDecision;
}

export class ApprovalController implements vscode.Disposable {
  private readonly previewProvider = new RequestPreviewProvider();

  public async requestApproval(
    request: TerminalInputRequest,
    target: TerminalRequestTarget,
  ): Promise<ApprovalDecision> {
    const presentation = createApprovalPresentation(request, target);
    const previewUri = await this.previewProvider.show(request);
    try {
      target.terminal.show(true);
      const reject: ApprovalItem = {
        title: "Reject (send nothing)",
        decision: "rejected",
        isCloseAffordance: true,
      };
      const run: ApprovalItem = {
        title: presentation.multiline
          ? `Run ${presentation.lineCount} lines (send and execute)`
          : "Run (send and press Enter)",
        decision: "run",
      };
      const items: ApprovalItem[] = presentation.multiline
        ? [run, reject]
        : [
            { title: "Paste Only (send without final Enter)", decision: "pasteOnly" },
            run,
            reject,
          ];
      const selected = await vscode.window.showWarningMessage<ApprovalItem>(
        `Safety confirmation: Agent requests terminal input for "${target.name}"`,
        { modal: true, detail: presentation.detail },
        ...items,
      );
      return selected?.decision ?? "rejected";
    } finally {
      await this.previewProvider.close(previewUri);
    }
  }

  public dispose(): void {
    this.previewProvider.dispose();
  }
}
