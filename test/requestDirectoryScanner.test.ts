import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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

it('emits a retained filename once and again only after it reappears', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'atb-request-dedup-'));
  const requestPath = path.join(root, 'req-retained.json');
  let names: readonly string[] = ['req-retained.json'];
  const emitted: string[] = [];
  const scanner = new RequestDirectoryScanner(
    root,
    (filePath) => emitted.push(filePath),
    (error) => assert.fail(error instanceof Error ? error : String(error)),
    10,
    async () => names,
  );
  try {
    await scanner.start();
    await wait(50);
    assert.deepEqual(emitted, [requestPath]);
    names = [];
    await wait(30);
    names = ['req-retained.json'];
    await waitUntil(() => emitted.length === 2);
    await wait(30);
    assert.deepEqual(emitted, [requestPath, requestPath]);
  } finally {
    scanner.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('reports a persistent scan failure once until a successful recovery', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'atb-request-error-'));
  const errors: unknown[] = [];
  const scanner = new RequestDirectoryScanner(
    root,
    () => undefined,
    (error) => errors.push(error),
    10,
  );
  try {
    await scanner.start();
    await rm(root, { recursive: true, force: true });
    await waitUntil(() => errors.length === 1);
    await wait(30);
    assert.equal(errors.length, 1);
    await mkdir(root);
    await wait(30);
    await rm(root, { recursive: true, force: true });
    await waitUntil(() => errors.length === 2);
  } finally {
    scanner.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('does not install an interval when disposed during the initial scan', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'atb-request-dispose-'));
  let scans = 0;
  let finishScan: ((value: readonly []) => void) | undefined;
  const initialScan = new Promise<readonly []>((resolve) => {
    finishScan = resolve;
  });
  const scanner = new RequestDirectoryScanner(
    root,
    () => undefined,
    (error) => assert.fail(error instanceof Error ? error : String(error)),
    10,
    async () => {
      scans += 1;
      return initialScan;
    },
  );
  try {
    const starting = scanner.start();
    scanner.dispose();
    finishScan?.([]);
    await starting;
    await wait(30);
    assert.equal(scans, 1);
  } finally {
    scanner.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

async function wait(durationMs: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, durationMs));
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  const expiresAt = Date.now() + 1000;
  while (!predicate()) {
    if (Date.now() >= expiresAt) {
      throw new Error('Timed out waiting for scanner state.');
    }
    await wait(10);
  }
}
