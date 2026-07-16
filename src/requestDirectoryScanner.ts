import { readdir } from 'node:fs/promises';
import path from 'node:path';

export class RequestDirectoryScanner {
  private timer: NodeJS.Timeout | undefined;
  private scanRunning = false;
  private disposed = false;

  public constructor(
    private readonly requestsDirectory: string,
    private readonly onRequestFile: (filePath: string) => void,
    private readonly onError: (error: unknown) => void,
    private readonly intervalMs = 1000,
  ) {}

  public async start(): Promise<void> {
    if (this.disposed) {
      throw new Error('Request directory scanner is disposed.');
    }
    await this.scan();
    this.timer = setInterval(() => {
      void this.scan().catch((error: unknown) => this.onError(error));
    }, this.intervalMs);
  }

  public dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private async scan(): Promise<void> {
    if (this.scanRunning) {
      return;
    }
    this.scanRunning = true;
    try {
      const existing = (await readdir(this.requestsDirectory))
        .filter((name) => name.endsWith('.json'))
        .sort((left, right) => left.localeCompare(right));
      if (this.disposed) {
        return;
      }
      for (const name of existing) {
        this.onRequestFile(path.join(this.requestsDirectory, name));
      }
    } finally {
      this.scanRunning = false;
    }
  }
}
