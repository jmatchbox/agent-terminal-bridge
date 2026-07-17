import { readdir } from 'node:fs/promises';
import path from 'node:path';

type ReadRequestFiles = (
  requestsDirectory: string,
) => Promise<readonly string[]>;

export class RequestDirectoryScanner {
  private timer: NodeJS.Timeout | undefined;
  private scanRunning = false;
  private disposed = false;
  private started = false;
  private readonly knownFiles = new Set<string>();
  private lastErrorSignature: string | undefined;

  public constructor(
    private readonly requestsDirectory: string,
    private readonly onRequestFile: (filePath: string) => void,
    private readonly onError: (error: unknown) => void,
    private readonly intervalMs = 1000,
    private readonly readRequestFiles: ReadRequestFiles = readRequestFileNames,
  ) {}

  public async start(): Promise<void> {
    if (this.disposed) {
      throw new Error('Request directory scanner is disposed.');
    }
    if (this.started) {
      return;
    }
    this.started = true;
    try {
      await this.scan();
      if (this.disposed) {
        return;
      }
      this.timer = setInterval(() => {
        void this.scan().catch((error: unknown) => this.reportErrorOnce(error));
      }, this.intervalMs);
    } catch (error: unknown) {
      this.started = false;
      throw error;
    }
  }

  public dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private async scan(): Promise<void> {
    if (this.disposed || this.scanRunning) {
      return;
    }
    this.scanRunning = true;
    try {
      const existing = await this.readRequestFiles(this.requestsDirectory);
      if (this.disposed) {
        return;
      }
      this.lastErrorSignature = undefined;
      const currentNames = new Set(existing);
      for (const name of existing) {
        if (this.knownFiles.has(name)) {
          continue;
        }
        this.knownFiles.add(name);
        this.onRequestFile(path.join(this.requestsDirectory, name));
      }
      for (const name of this.knownFiles.keys()) {
        if (!currentNames.has(name)) {
          this.knownFiles.delete(name);
        }
      }
    } finally {
      this.scanRunning = false;
    }
  }

  private reportErrorOnce(error: unknown): void {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    const message = error instanceof Error ? error.message : String(error);
    const signature = `${code}:${message}`;
    if (signature === this.lastErrorSignature) {
      return;
    }
    this.knownFiles.clear();
    this.lastErrorSignature = signature;
    this.onError(error);
  }
}

async function readRequestFileNames(
  requestsDirectory: string,
): Promise<readonly string[]> {
  return (await readdir(requestsDirectory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));
}
