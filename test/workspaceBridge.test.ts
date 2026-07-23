import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import type {
  OutputDocument,
  OutputSnapshot,
  RuntimeDocument,
  SessionMetadata,
  SessionsDocument,
} from "../src/types";
import type { TerminalInputResponse } from "../src/requestProtocol";
import { WorkspaceBridge } from "../src/workspaceBridge";

describe("WorkspaceBridge", () => {
  it("creates the bridge schema and publishes debounced output", async () => {
    await withTemporaryWorkspace(async (root) => {
      const bridge = new WorkspaceBridge(root, 5);
      await bridge.initialize();
      await bridge.upsertSession(createSession("terminal-one"));
      bridge.scheduleOutput(createOutput("terminal-one", ["first"]));
      bridge.scheduleOutput(createOutput("terminal-one", ["first", "latest"]));
      await bridge.flush();

      const sessions = await readJson<SessionsDocument>(
        path.join(root, ".agent-terminal", "sessions.json"),
      );
      const runtime = await readJson<RuntimeDocument>(
        path.join(root, '.agent-terminal', 'runtime.json'),
      );
      const output = await readJson<OutputDocument>(
        bridge.getOutputFilePath("terminal-one"),
      );
      assert.equal(sessions.version, 1);
      assert.equal(runtime.version, 1);
      assert.equal(runtime.requestWatcherReady, false);
      assert.equal(sessions.sessions[0]?.terminalId, "terminal-one");
      assert.deepEqual(output.lines, ["first", "latest"]);
      assert.equal(output.sequence, 1);
    });
  });

  it("increments output sequence for each actual publication", async () => {
    await withTemporaryWorkspace(async (root) => {
      const bridge = new WorkspaceBridge(root, 0);
      await bridge.initialize();
      bridge.scheduleOutput(createOutput("terminal-one", ["one"]));
      await bridge.flush();
      bridge.scheduleOutput(createOutput("terminal-one", ["two"]));
      await bridge.flush();
      const output = await readJson<OutputDocument>(
        bridge.getOutputFilePath("terminal-one"),
      );
      assert.equal(output.sequence, 2);
      assert.deepEqual(output.lines, ["two"]);
    });
  });

  it('serializes runtime status writes so a later stop remains authoritative', async () => {
    await withTemporaryWorkspace(async (root) => {
      const bridge = new WorkspaceBridge(root, 0);
      await bridge.initialize();
      type BridgeInternals = {
        atomicWriteJson: (filePath: string, value: unknown) => Promise<void>;
      };
      const internals = bridge as unknown as BridgeInternals;
      const originalWrite = internals.atomicWriteJson.bind(bridge);
      let releaseReadyWrite: (() => void) | undefined;
      const readyWriteGate = new Promise<void>((resolve) => {
        releaseReadyWrite = resolve;
      });
      let reportReadyWriteStarted: (() => void) | undefined;
      const readyWriteStarted = new Promise<void>((resolve) => {
        reportReadyWriteStarted = resolve;
      });
      internals.atomicWriteJson = async (
        filePath: string,
        value: unknown,
      ): Promise<void> => {
        if ((value as RuntimeDocument).requestWatcherReady) {
          reportReadyWriteStarted?.();
          await readyWriteGate;
        }
        await originalWrite(filePath, value);
      };

      const readyWrite = bridge.writeRuntimeStatus(true);
      await readyWriteStarted;
      const stoppedWrite = bridge.writeRuntimeStatus(false);
      releaseReadyWrite?.();
      await Promise.all([readyWrite, stoppedWrite]);

      const runtime = await readJson<RuntimeDocument>(
        path.join(root, '.agent-terminal', 'runtime.json'),
      );
      assert.equal(runtime.requestWatcherReady, false);
    });
  });

  it("defers snapshot creation until the debounced publication", async () => {
    await withTemporaryWorkspace(async (root) => {
      const bridge = new WorkspaceBridge(root, 5);
      await bridge.initialize();
      let snapshotCount = 0;
      const createSnapshot = (): OutputSnapshot => {
        snapshotCount += 1;
        return createOutput("terminal-one", [String(snapshotCount)]);
      };
      bridge.scheduleOutputFactory("terminal-one", createSnapshot);
      bridge.scheduleOutputFactory("terminal-one", createSnapshot);
      assert.equal(snapshotCount, 0);
      await bridge.flush();
      assert.equal(snapshotCount, 1);
    });
  });

  it("does not postpone continuous output past the original debounce deadline", async (context) => {
    await withTemporaryWorkspace(async (root) => {
      const bridge = new WorkspaceBridge(root, 5);
      await bridge.initialize();
      context.mock.timers.enable({ apis: ["setTimeout"] });
      const snapshots: string[] = [];
      const createSnapshot = (value: string): OutputSnapshot => {
        snapshots.push(value);
        return createOutput("terminal-one", [value]);
      };

      bridge.scheduleOutputFactory("terminal-one", () => createSnapshot("first"));
      context.mock.timers.tick(4);
      bridge.scheduleOutputFactory("terminal-one", () => createSnapshot("latest"));
      context.mock.timers.tick(1);

      assert.deepEqual(snapshots, ["latest"]);
      await bridge.flush();
      context.mock.timers.reset();
    });
  });

  it("keeps requests available while captured output persistence is disabled", async () => {
    await withTemporaryWorkspace(async (root) => {
      const bridge = new WorkspaceBridge(root, 0, () => undefined, false);
      await bridge.initialize();
      bridge.scheduleOutput(createOutput("terminal-one", ["secret output"]));
      await bridge.flush();
      await assert.rejects(stat(bridge.getOutputFilePath("terminal-one")));
      const runtimeReadme = await readFile(
        path.join(root, ".agent-terminal", "README.md"),
        "utf8",
      );
      assert.match(runtimeReadme, /output persistence is disabled/u);
      assert.match(runtimeReadme, /requests, and responses are still stored/u);
      assert.match(
        runtimeReadme,
        /readOnlyAutoApprove policy may produce a response without showing a modal/u,
      );
      assert.match(
        runtimeReadme,
        /only the matching response records the final decision/u,
      );
    });
  });

  it("removes output when capture is cleared", async () => {
    await withTemporaryWorkspace(async (root) => {
      const bridge = new WorkspaceBridge(root, 0);
      await bridge.initialize();
      bridge.scheduleOutput(createOutput("terminal-one", ["one"]));
      await bridge.flush();
      await bridge.clearOutput("terminal-one");
      await assert.rejects(stat(bridge.getOutputFilePath("terminal-one")));
    });
  });

  it("marks previous sessions stale and removes old output on reload", async () => {
    await withTemporaryWorkspace(async (root) => {
      const first = new WorkspaceBridge(root, 0);
      await first.initialize();
      await first.upsertSession(createSession("terminal-one"));
      first.scheduleOutput(createOutput("terminal-one", ["one"]));
      await first.flush();

      const second = new WorkspaceBridge(root, 0);
      await second.initialize();
      const sessions = await readJson<SessionsDocument>(
        path.join(root, ".agent-terminal", "sessions.json"),
      );
      assert.equal(sessions.sessions[0]?.state, "stale");
      assert.equal(sessions.sessions[0]?.captureEnabled, false);
      await assert.rejects(stat(second.getOutputFilePath("terminal-one")));
    });
  });

  it("detects the bridge gitignore entry", async () => {
    await withTemporaryWorkspace(async (root) => {
      const bridge = new WorkspaceBridge(root, 0);
      await bridge.initialize();
      assert.equal(await bridge.isIgnoredByGit(), false);
      const { writeFile } = await import("node:fs/promises");
      await writeFile(path.join(root, ".gitignore"), ".agent-terminal/\n", "utf8");
      assert.equal(await bridge.isIgnoredByGit(), true);
    });
  });

  it("reports a debounced output write failure", async () => {
    await withTemporaryWorkspace(async (root) => {
      const reportedErrors: unknown[] = [];
      const bridge = new WorkspaceBridge(root, 0, (error) => {
        reportedErrors.push(error);
      });
      await bridge.initialize();
      const outputDirectory = path.join(root, ".agent-terminal", "output");
      await rm(outputDirectory, { recursive: true });
      const { writeFile } = await import("node:fs/promises");
      await writeFile(outputDirectory, "blocked", "utf8");

      const sessionError = await new Promise<unknown>((resolve) => {
        bridge.scheduleOutput(createOutput("terminal-one", ["one"]), resolve);
      });

      assert.match(String(sessionError), /ENOENT|ENOTDIR|EEXIST/u);
      assert.equal(reportedErrors.length, 1);
      await assert.rejects(stat(bridge.getOutputFilePath("terminal-one")));
    });
  });

  it("atomically writes and detects a terminal input response", async () => {
    await withTemporaryWorkspace(async (root) => {
      const bridge = new WorkspaceBridge(root, 0);
      await bridge.initialize();
      const response = createResponse("req-one", "rejected");
      assert.equal(await bridge.responseExists(response.requestId), false);
      await bridge.writeResponse(response);
      assert.equal(await bridge.responseExists(response.requestId), true);
      assert.deepEqual(
        await readJson<TerminalInputResponse>(
          bridge.getResponseFilePath(response.requestId),
        ),
        response,
      );
    });
  });

  it("retains only the newest completed request and response pairs", async () => {
    await withTemporaryWorkspace(async (root) => {
      const bridge = new WorkspaceBridge(root, 0);
      await bridge.initialize();
      const { writeFile } = await import("node:fs/promises");
      for (const requestId of ["req-one", "req-two", "req-three"]) {
        await writeFile(bridge.getRequestFilePath(requestId), "{}\n", "utf8");
        await bridge.writeResponse(createResponse(requestId, "rejected"));
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
      await bridge.cleanupCompletedRequestHistory(2);
      const { readdir } = await import("node:fs/promises");
      const requests = await readdir(bridge.requestsDirectoryPath);
      const responses = await readdir(bridge.responsesDirectoryPath);
      assert.equal(requests.length, 2);
      assert.equal(responses.length, 2);
      assert.equal(requests.includes("req-one.json"), false);
      assert.equal(responses.includes("req-one.json"), false);
    });
  });

  it("rejects unsafe request IDs before building a path", async () => {
    await withTemporaryWorkspace(async (root) => {
      const bridge = new WorkspaceBridge(root, 0);
      await bridge.initialize();
      assert.throws(() => bridge.getResponseFilePath("../escape"));
      await assert.rejects(bridge.responseExists("../escape"));
    });
  });

  it("refreshes the generated runtime README on activation", async () => {
    await withTemporaryWorkspace(async (root) => {
      const bridge = new WorkspaceBridge(root, 0);
      await bridge.initialize();
      const { writeFile } = await import("node:fs/promises");
      const readme = path.join(root, ".agent-terminal", "README.md");
      await writeFile(readme, "old content", "utf8");
      await bridge.initialize();
      const content = await readFile(readme, "utf8");
      assert.match(content, /Extension-owned confirmation/u);
    });
  });
});

async function withTemporaryWorkspace(
  action: (root: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "agent-terminal-bridge-"));
  try {
    await action(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function readJson<T>(filePath: string): Promise<T> {
  return JSON.parse(await readFile(filePath, "utf8")) as T;
}

function createSession(terminalId: string): SessionMetadata {
  return {
    terminalId,
    name: "test",
    terminalTitle: "PowerShell",
    captureEnabled: true,
    state: "armed" as const,
    createdAt: "2026-07-15T00:00:00.000Z",
    lastOutputAt: null,
  };
}

function createOutput(
  terminalId: string,
  lines: readonly string[],
): OutputSnapshot {
  return {
    terminalId,
    capturedAt: "2026-07-15T00:00:01.000Z",
    lines,
    truncated: false,
  };
}

function createResponse(
  requestId: string,
  decision: TerminalInputResponse["decision"],
): TerminalInputResponse {
  return {
    version: 1,
    requestId,
    terminalId: "terminal-123e4567-e89b-42d3-a456-426614174000",
    decision,
    completedAt: "2026-07-15T08:01:00.000Z",
  };
}
