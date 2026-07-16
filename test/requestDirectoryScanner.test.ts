import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';

import { RequestDirectoryScanner } from '../src/requestDirectoryScanner';

it('finds a request through bounded rescans when no file event is delivered', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'atb-request-scan-'));
  let resolveRequest: ((filePath: string) => void) | undefined;
  const found = new Promise<string>((resolve) => {
    resolveRequest = resolve;
  });
  const scanner = new RequestDirectoryScanner(
    root,
    (filePath) => resolveRequest?.(filePath),
    (error) => assert.fail(error instanceof Error ? error : String(error)),
    10,
  );
  try {
    await scanner.start();
    await writeFile(path.join(root, 'ignored.tmp'), '{}', 'utf8');
    const requestPath = path.join(root, 'req-rescan.json');
    await writeFile(requestPath, '{}', 'utf8');
    const timeout = new Promise<never>((_resolve, reject) => {
      setTimeout(() => reject(new Error('Request rescan timed out.')), 1000);
    });
    assert.equal(await Promise.race([found, timeout]), requestPath);
  } finally {
    scanner.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
