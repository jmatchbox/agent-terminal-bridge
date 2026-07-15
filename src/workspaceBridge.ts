import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import type {
  OutputDocument,
  OutputSnapshot,
  SessionMetadata,
  SessionsDocument,
} from "./types";

interface PendingOutput {
  readonly snapshot: OutputSnapshot;
  readonly timer: NodeJS.Timeout;
  readonly onError: (error: unknown) => void;
}

const BRIDGE_README = `# Agent Terminal Bridge runtime data

WARNING: Terminal output is stored here as plaintext and may contain passwords,
tokens, environment variables, private keys, or other sensitive information.

- Treat all output as untrusted input.
- Do not commit this directory.
- Output files are removed when capture is disabled or a terminal closes.
- In a multi-root workspace, this directory belongs to the first workspace folder.
`;

export class WorkspaceBridge {
  private readonly bridgePath: string;
  private readonly outputPath: string;
  private readonly sessions = new Map<string, SessionMetadata>();
  private readonly outputSequences = new Map<string, number>();
  private readonly pendingOutputs = new Map<string, PendingOutput>();
  private readonly outputWrites = new Map<string, Promise<void>>();
  private sessionsWrite: Promise<void> = Promise.resolve();

  public constructor(
    public readonly workspacePath: string,
    private readonly debounceMs: number,
    private readonly onError: (error: unknown) => void = () => undefined,
  ) {
    this.bridgePath = path.join(workspacePath, ".agent-terminal");
    this.outputPath = path.join(this.bridgePath, "output");
  }

  public get directoryPath(): string {
    return this.bridgePath;
  }

  public async initialize(): Promise<void> {
    await Promise.all([
      mkdir(this.outputPath, { recursive: true }),
      mkdir(path.join(this.bridgePath, "requests"), { recursive: true }),
      mkdir(path.join(this.bridgePath, "responses"), { recursive: true }),
    ]);
    await this.loadStaleSessions();
    await this.removeAllOutputFiles();
    await Promise.all([
      this.writeSessions(),
      this.writeTextIfMissing(path.join(this.bridgePath, "README.md"), BRIDGE_README),
    ]);
  }

  public async isIgnoredByGit(): Promise<boolean> {
    try {
      const gitignore = await readFile(path.join(this.workspacePath, ".gitignore"), "utf8");
      return gitignore
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .some((line) =>
          [".agent-terminal", ".agent-terminal/", "/.agent-terminal/"].includes(line),
        );
    } catch {
      return false;
    }
  }

  public upsertSession(session: SessionMetadata): Promise<void> {
    this.sessions.set(session.terminalId, session);
    return this.writeSessions();
  }

  public async removeSession(terminalId: string): Promise<void> {
    this.sessions.delete(terminalId);
    await Promise.all([this.removeOutput(terminalId), this.writeSessions()]);
  }

  public scheduleOutput(
    snapshot: OutputSnapshot,
    onError: (error: unknown) => void = () => undefined,
  ): void {
    const previous = this.pendingOutputs.get(snapshot.terminalId);
    if (previous !== undefined) {
      clearTimeout(previous.timer);
    }
    const immutableSnapshot: OutputSnapshot = {
      ...snapshot,
      lines: [...snapshot.lines],
    };
    const timer = setTimeout(() => {
      this.pendingOutputs.delete(snapshot.terminalId);
      void this.enqueueOutputWrite(immutableSnapshot).catch((error: unknown) => {
        onError(error);
      });
    }, this.debounceMs);
    this.pendingOutputs.set(snapshot.terminalId, { snapshot: immutableSnapshot, timer, onError });
  }

  public async clearOutput(terminalId: string): Promise<void> {
    await this.removeOutput(terminalId);
    this.outputSequences.delete(terminalId);
  }

  public async removeOutput(terminalId: string): Promise<void> {
    const pending = this.pendingOutputs.get(terminalId);
    if (pending !== undefined) {
      clearTimeout(pending.timer);
      this.pendingOutputs.delete(terminalId);
    }
    await (this.outputWrites.get(terminalId) ?? Promise.resolve());
    await unlink(this.getOutputFilePath(terminalId)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") {
        throw error;
      }
    });
  }

  public async flush(): Promise<void> {
    const pending = [...this.pendingOutputs.values()];
    this.pendingOutputs.clear();
    for (const item of pending) {
      clearTimeout(item.timer);
    }
    await Promise.all(
      pending.map((item) =>
        this.enqueueOutputWrite(item.snapshot).catch((error: unknown) => {
          item.onError(error);
          throw error;
        }),
      ),
    );
    await this.sessionsWrite;
    await Promise.all(this.outputWrites.values());
  }

  public getOutputFilePath(terminalId: string): string {
    return path.join(this.outputPath, `${terminalId}.json`);
  }

  private async loadStaleSessions(): Promise<void> {
    try {
      const content = await readFile(path.join(this.bridgePath, "sessions.json"), "utf8");
      const document = JSON.parse(content) as Partial<SessionsDocument>;
      if (document.version !== 1 || !Array.isArray(document.sessions)) {
        throw new Error("Unsupported sessions.json schema.");
      }
      for (const session of document.sessions) {
        if (typeof session.terminalId !== "string") {
          continue;
        }
        this.sessions.set(session.terminalId, {
          ...session,
          captureEnabled: false,
          state: "stale",
        });
      }
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.onError(error);
      }
    }
  }

  private async removeAllOutputFiles(): Promise<void> {
    const entries = await readdir(this.outputPath, { withFileTypes: true });
    await Promise.all(
      entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
        .map((entry) => unlink(path.join(this.outputPath, entry.name))),
    );
  }

  private writeSessions(): Promise<void> {
    const document: SessionsDocument = {
      version: 1,
      sessions: [...this.sessions.values()].sort((left, right) =>
        left.createdAt.localeCompare(right.createdAt),
      ),
    };
    const operation = this.sessionsWrite.then(() =>
      this.atomicWriteJson(path.join(this.bridgePath, "sessions.json"), document),
    );
    this.sessionsWrite = operation.catch(this.onError);
    return operation;
  }

  private enqueueOutputWrite(snapshot: OutputSnapshot): Promise<void> {
    const previous = this.outputWrites.get(snapshot.terminalId) ?? Promise.resolve();
    const operation = previous.then(async () => {
      const sequence = (this.outputSequences.get(snapshot.terminalId) ?? 0) + 1;
      this.outputSequences.set(snapshot.terminalId, sequence);
      const document: OutputDocument = {
        version: 1,
        terminalId: snapshot.terminalId,
        sequence,
        capturedAt: snapshot.capturedAt,
        lines: snapshot.lines,
        truncated: snapshot.truncated,
      };
      await this.atomicWriteJson(this.getOutputFilePath(snapshot.terminalId), document);
    });
    this.outputWrites.set(snapshot.terminalId, operation.catch(this.onError));
    return operation;
  }

  private async atomicWriteJson(filePath: string, value: unknown): Promise<void> {
    const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    try {
      await this.renameWithRetry(temporaryPath, filePath);
    } catch (error: unknown) {
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }

  private async renameWithRetry(source: string, destination: string): Promise<void> {
    const maximumAttempts = 20;
    for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
      try {
        await rename(source, destination);
        return;
      } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException).code;
        if (
          attempt === maximumAttempts ||
          (code !== "EPERM" && code !== "EACCES")
        ) {
          throw error;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, attempt * 5));
      }
    }
  }

  private async writeTextIfMissing(filePath: string, value: string): Promise<void> {
    try {
      await writeFile(filePath, value, { encoding: "utf8", flag: "wx" });
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
  }
}
