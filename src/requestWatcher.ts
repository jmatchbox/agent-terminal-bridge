import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

import * as vscode from "vscode";

import {
  isSafeRequestId,
  parseRequestDocument,
  type RequestLimits,
} from "./requestProtocol";
import { RequestStateMachine } from "./requestStateMachine";

export class RequestWatcher<TTarget> implements vscode.Disposable {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly disposables: vscode.Disposable[] = [];

  public constructor(
    private readonly requestsDirectory: string,
    private readonly stateMachine: RequestStateMachine<TTarget>,
    private readonly limits: RequestLimits,
    private readonly onError: (error: unknown) => void,
  ) {}

  public async start(): Promise<void> {
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(this.requestsDirectory), "*.json"),
    );
    this.disposables.push(
      watcher,
      watcher.onDidCreate((uri) => this.schedule(uri.fsPath)),
      watcher.onDidChange((uri) => this.schedule(uri.fsPath)),
    );
    const existing = (await readdir(this.requestsDirectory))
      .filter((name) => name.endsWith(".json"))
      .sort((left, right) => left.localeCompare(right));
    for (const name of existing) {
      this.schedule(path.join(this.requestsDirectory, name), 0);
    }
  }

  public dispose(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    vscode.Disposable.from(...this.disposables).dispose();
  }

  private schedule(filePath: string, delayMs = 100, attempt = 0): void {
    const previous = this.timers.get(filePath);
    if (previous !== undefined) {
      clearTimeout(previous);
    }
    const timer = setTimeout(() => {
      this.timers.delete(filePath);
      void this.processFile(filePath, attempt);
    }, delayMs);
    this.timers.set(filePath, timer);
  }

  private async processFile(filePath: string, attempt: number): Promise<void> {
    const requestId = path.basename(filePath, ".json");
    if (!isSafeRequestId(requestId)) {
      this.onError(new Error(`Ignored request file with unsafe name: ${path.basename(filePath)}`));
      return;
    }
    try {
      const content = await readFile(filePath, "utf8");
      const candidate = parseRequestDocument(requestId, content, this.limits);
      if (
        candidate.kind === "invalid" &&
        candidate.message.includes("incomplete or invalid") &&
        attempt < 4
      ) {
        this.schedule(filePath, 50 * (attempt + 1), attempt + 1);
        return;
      }
      this.stateMachine.enqueue(candidate);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.onError(error);
      }
    }
  }
}
