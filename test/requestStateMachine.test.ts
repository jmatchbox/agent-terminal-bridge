import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  RequestCandidate,
  TerminalInputRequest,
  TerminalInputResponse,
} from "../src/requestProtocol";
import {
  type ApprovalDecision,
  RequestStateMachine,
  type RequestStateMachineDependencies,
} from "../src/requestStateMachine";

interface Target {
  readonly id: string;
}

interface Harness {
  readonly machine: RequestStateMachine<Target>;
  readonly responses: TerminalInputResponse[];
  readonly sent: { text: string; addNewLine: boolean }[];
  readonly approvalOrder: string[];
  setNow(value: string): void;
  setTargetCurrent(value: boolean): void;
}

describe("RequestStateMachine", () => {
  it("sends an approved request and writes one response", async () => {
    const harness = createHarness(async () => "run");
    harness.machine.enqueue(validCandidate("req-one"));
    await harness.machine.whenIdle();
    assert.deepEqual(harness.sent, [{ text: "echo req-one", addNewLine: true }]);
    assert.equal(harness.responses[0]?.decision, "run");
  });

  it("deduplicates a pending request before a second modal", async () => {
    let release: ((decision: ApprovalDecision) => void) | undefined;
    const harness = createHarness(
      () => new Promise<ApprovalDecision>((resolve) => {
        release = resolve;
      }),
    );
    const candidate = validCandidate("req-duplicate");
    assert.equal(harness.machine.enqueue(candidate), true);
    assert.equal(harness.machine.enqueue(candidate), false);
    await waitFor(() => release !== undefined);
    release?.("rejected");
    await harness.machine.whenIdle();
    assert.equal(harness.approvalOrder.length, 1);
    assert.equal(harness.responses.length, 1);
  });

  it("skips a request that already has a response", async () => {
    const harness = createHarness(async () => "run", new Set(["req-complete"]));
    harness.machine.enqueue(validCandidate("req-complete"));
    await harness.machine.whenIdle();
    assert.equal(harness.approvalOrder.length, 0);
    assert.equal(harness.sent.length, 0);
    assert.equal(harness.responses.length, 0);
  });

  it("returns invalid without showing approval", async () => {
    const harness = createHarness(async () => "run");
    harness.machine.enqueue({
      kind: "invalid",
      requestId: "req-invalid",
      terminalId: null,
      message: "Invalid schema.",
    });
    await harness.machine.whenIdle();
    assert.equal(harness.approvalOrder.length, 0);
    assert.equal(harness.responses[0]?.decision, "invalid");
  });

  it("expires a request while it waits in the queue", async () => {
    let release: ((decision: ApprovalDecision) => void) | undefined;
    const harness = createHarness(
      (request) =>
        request.requestId === "req-first"
          ? new Promise<ApprovalDecision>((resolve) => {
              release = resolve;
            })
          : Promise.resolve("run"),
    );
    harness.machine.enqueue(validCandidate("req-first"));
    harness.machine.enqueue(validCandidate("req-second"));
    await waitFor(() => release !== undefined);
    harness.setNow("2026-07-15T08:06:00.000Z");
    release?.("rejected");
    await harness.machine.whenIdle();
    assert.deepEqual(
      harness.responses.map((response) => response.decision),
      ["expired", "expired"],
    );
    assert.deepEqual(harness.approvalOrder, ["req-first"]);
  });

  it("rechecks expiry at the approval instant", async () => {
    const harness = createHarness(async () => {
      harness.setNow("2026-07-15T08:05:00.000Z");
      return "run";
    });
    harness.machine.enqueue(validCandidate("req-expire"));
    await harness.machine.whenIdle();
    assert.equal(harness.sent.length, 0);
    assert.equal(harness.responses[0]?.decision, "expired");
  });

  it("rejects a missing or changed terminal identity", async () => {
    const missing = createHarness(async () => "run", new Set(), false);
    missing.machine.enqueue(validCandidate("req-missing"));
    await missing.machine.whenIdle();
    assert.equal(missing.responses[0]?.decision, "invalid");

    const changed = createHarness(async () => {
      changed.setTargetCurrent(false);
      return "run";
    });
    changed.machine.enqueue(validCandidate("req-changed"));
    await changed.machine.whenIdle();
    assert.equal(changed.sent.length, 0);
    assert.equal(changed.responses[0]?.decision, "invalid");
  });

  it("treats dismiss or reject as a non-writing final decision", async () => {
    const harness = createHarness(async () => "rejected");
    harness.machine.enqueue(validCandidate("req-reject"));
    await harness.machine.whenIdle();
    assert.equal(harness.sent.length, 0);
    assert.equal(harness.responses[0]?.decision, "rejected");
  });

  it("serializes a burst of fifty requests", async () => {
    let concurrent = 0;
    let maximumConcurrent = 0;
    const harness = createHarness(async () => {
      concurrent += 1;
      maximumConcurrent = Math.max(maximumConcurrent, concurrent);
      await Promise.resolve();
      concurrent -= 1;
      return "rejected";
    });
    for (let index = 0; index < 50; index += 1) {
      harness.machine.enqueue(validCandidate(`req-${String(index).padStart(2, "0")}`));
    }
    await harness.machine.whenIdle();
    assert.equal(maximumConcurrent, 1);
    assert.equal(harness.responses.length, 50);
    assert.deepEqual(
      harness.approvalOrder,
      Array.from({ length: 50 }, (_, index) => `req-${String(index).padStart(2, "0")}`),
    );
  });

  it("never sends a duplicate after response writing fails", async () => {
    const errors: unknown[] = [];
    const sent: string[] = [];
    const request = validCandidate("req-write-fail");
    const machine = new RequestStateMachine<Target>({
      responseExists: async (): Promise<boolean> => false,
      resolveTarget: (): Target => ({ id: "target" }),
      requestApproval: async (): Promise<ApprovalDecision> => "run",
      isTargetCurrent: (): boolean => true,
      sendText: (_target, text): void => {
        sent.push(text);
      },
      writeResponse: async (): Promise<void> => {
        throw new Error("disk full");
      },
      cleanupHistory: async (): Promise<void> => undefined,
      now: (): Date => new Date("2026-07-15T08:01:00.000Z"),
      onError: (error): void => {
        errors.push(error);
      },
    });
    assert.equal(machine.enqueue(request), true);
    await machine.whenIdle();
    assert.equal(machine.enqueue(request), false);
    assert.equal(sent.length, 1);
    assert.equal(errors.length, 1);
  });
});

function createHarness(
  approve: (
    request: TerminalInputRequest,
    target: Target,
  ) => Promise<ApprovalDecision>,
  existingResponses = new Set<string>(),
  targetExists = true,
): Harness {
  const responses: TerminalInputResponse[] = [];
  const sent: { text: string; addNewLine: boolean }[] = [];
  const approvalOrder: string[] = [];
  let now = new Date("2026-07-15T08:01:00.000Z");
  let targetCurrent = true;
  const dependencies: RequestStateMachineDependencies<Target> = {
    responseExists: async (requestId): Promise<boolean> =>
      existingResponses.has(requestId),
    resolveTarget: (): Target | undefined =>
      targetExists ? { id: "target" } : undefined,
    requestApproval: async (request, target): Promise<ApprovalDecision> => {
      approvalOrder.push(request.requestId);
      return approve(request, target);
    },
    isTargetCurrent: (): boolean => targetCurrent,
    sendText: (_target, text, addNewLine): void => {
      sent.push({ text, addNewLine });
    },
    writeResponse: async (response): Promise<void> => {
      responses.push(response);
    },
    cleanupHistory: async (): Promise<void> => undefined,
    now: (): Date => now,
  };
  return {
    machine: new RequestStateMachine(dependencies),
    responses,
    sent,
    approvalOrder,
    setNow(value: string): void {
      now = new Date(value);
    },
    setTargetCurrent(value: boolean): void {
      targetCurrent = value;
    },
  };
}

function validCandidate(requestId: string): RequestCandidate {
  return {
    kind: "valid",
    request: Object.freeze({
      version: 1,
      requestId,
      terminalId: "terminal-123e4567-e89b-42d3-a456-426614174000",
      operation: "sendText",
      text: `echo ${requestId}`,
      suggestedMode: "pasteOnly",
      reason: "Test the request state machine",
      createdAt: "2026-07-15T08:00:00.000Z",
      expiresAt: "2026-07-15T08:05:00.000Z",
    }),
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("Timed out waiting for test state.");
}
