import * as vscode from "vscode";

import type { TerminalInputRequest } from "./requestProtocol";

const PREVIEW_SCHEME = "agent-terminal-request-preview";

export class RequestPreviewProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly contents = new Map<string, string>();
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  private readonly registration: vscode.Disposable;
  public readonly onDidChange = this.changed.event;

  public constructor() {
    this.registration = vscode.workspace.registerTextDocumentContentProvider(
      PREVIEW_SCHEME,
      this,
    );
  }

  public provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? "Request preview is no longer available.";
  }

  public async show(request: TerminalInputRequest): Promise<vscode.Uri> {
    const uri = vscode.Uri.from({
      scheme: PREVIEW_SCHEME,
      path: `/${request.requestId}.requested-input.txt`,
    });
    this.contents.set(uri.toString(), request.text);
    this.changed.fire(uri);
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(document, {
        preserveFocus: true,
        preview: true,
        viewColumn: vscode.ViewColumn.Beside,
      });
      return uri;
    } catch (error: unknown) {
      await this.close(uri);
      throw error;
    }
  }

  public async close(uri: vscode.Uri): Promise<void> {
    const key = uri.toString();
    this.contents.delete(key);
    this.changed.fire(uri);
    const tabs = vscode.window.tabGroups.all
      .flatMap((group) => group.tabs)
      .filter(
        (tab) =>
          tab.input instanceof vscode.TabInputText &&
          tab.input.uri.toString() === key,
      );
    if (tabs.length > 0) {
      try {
        await vscode.window.tabGroups.close(tabs);
      } catch {
        return;
      }
    }
  }

  public dispose(): void {
    this.contents.clear();
    this.changed.dispose();
    this.registration.dispose();
  }
}
