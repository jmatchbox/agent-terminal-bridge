import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { it } from "node:test";

import type { OutputDocument } from "../src/types";
import { WorkspaceBridge } from "../src/workspaceBridge";

it("keeps output JSON parseable during repeated atomic replacement", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-terminal-atomic-"));
  try {
    const bridge = new WorkspaceBridge(root, 0);
    await bridge.initialize();
    let writing = true;
    let successfulReads = 0;
    const reader = (async (): Promise<void> => {
      while (writing) {
        try {
          const content = await readFile(
            bridge.getOutputFilePath("terminal-atomic"),
            "utf8",
          );
          const document = JSON.parse(content) as OutputDocument;
          assert.equal(document.version, 1);
          successfulReads += 1;
        } catch (error: unknown) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
          }
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    })();

    try {
      for (let index = 1; index <= 40; index += 1) {
        bridge.scheduleOutput({
          terminalId: "terminal-atomic",
          capturedAt: new Date(index).toISOString(),
          lines: [`line-${index}`],
          truncated: false,
        });
        await bridge.flush();
      }
    } finally {
      writing = false;
      await reader;
    }
    assert.ok(successfulReads > 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
