import { readFile } from "node:fs/promises";
import path from "node:path";

import * as vscode from "vscode";

import {
  isSafeRequestId,
  parseRequestDocument,
  type RequestLimits,
} from "./requestProtocol";
import { RequestDirectoryScanner } from './requestDirectoryScanner';
import { RequestStateMachine } from "./requestStateMachine";

export class RequestWatcher<TTarget> implements vscode.Disposable {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly disposables: vscode.Disposable[] = [];
  private scanner: RequestDirectoryScanner | undefined;

  public constructor(
    private readonly requestsDirectory: string,
    private readonly stateMachine: RequestStateMachine<TTarget>,
    private readonly limits: RequestLimits,
    private readonly onError: (error: unknown) => void,
    private readonly rescanIntervalMs = 1000,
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
    this.scanner = new RequestDirectoryScanner(
      this.requestsDirectory,
      (filePath) => this.schedule(filePath, 0),
      this.onError,
      this.rescanIntervalMs,
    );
    await this.scanner.start();
  }

  public dispose(): void {
    this.scanner?.dispose();
    this.scanner = undefined;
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
        candidate.reasonCode === "incomplete-json" &&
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
