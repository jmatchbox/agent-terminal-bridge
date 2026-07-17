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
  name: string;
}

interface Harness {
  readonly machine: RequestStateMachine<Target>;
  readonly responses: TerminalInputResponse[];
  readonly sent: { targetId: string; text: string; addNewLine: boolean }[];
  readonly approvalOrder: string[];
  readonly target: Target;
  setNow(value: string): void;
  setTargetCurrent(value: boolean): void;
}

describe("RequestStateMachine", () => {
  it("sends an approved request and writes one response", async () => {
    const harness = createHarness(async () => "run");
    harness.machine.enqueue(validCandidate("req-one"));
    await harness.machine.whenIdle();
    assert.deepEqual(harness.sent, [{
      targetId: "target-original",
      text: "echo req-one",
      addNewLine: true,
    }]);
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

  it("uses the first immutable snapshot when a pending request file changes", async () => {
    let release: ((decision: ApprovalDecision) => void) | undefined;
    const harness = createHarness(
      () => new Promise<ApprovalDecision>((resolve) => {
        release = resolve;
      }),
    );
    const original = validCandidate("req-snapshot");
    assert.equal(harness.machine.enqueue(original), true);
    await waitFor(() => release !== undefined);
    assert.equal(original.kind, "valid");
    if (original.kind !== "valid") {
      throw new Error("Expected a valid request fixture.");
    }
    const replacement: RequestCandidate = {
      kind: "valid",
      request: Object.freeze({
        ...original.request,
        text: "echo modified-after-modal",
      }),
    };
    assert.equal(harness.machine.enqueue(replacement), false);
    release?.("run");
    await harness.machine.whenIdle();
    assert.equal(harness.sent[0]?.text, "echo req-snapshot");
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
      reasonCode: "invalid-request",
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

  it('writes an expired response when approval remains unanswered', async () => {
    const harness = createHarness(
      () => new Promise<ApprovalDecision>(() => undefined),
    );
    const candidate = validCandidate('req-unanswered-expiry');
    assert.equal(candidate.kind, 'valid');
    if (candidate.kind !== 'valid') {
      throw new Error('Expected a valid request fixture.');
    }
    harness.machine.enqueue({
      kind: 'valid',
      request: Object.freeze({
        ...candidate.request,
        expiresAt: '2026-07-15T08:01:00.020Z',
      }),
    });
    await harness.machine.whenIdle();
    assert.equal(harness.sent.length, 0);
    assert.equal(harness.responses[0]?.decision, 'expired');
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

  it("does not send after the target closes and a same-name terminal replaces it", async () => {
    let release: ((decision: ApprovalDecision) => void) | undefined;
    const harness = createHarness(
      () => new Promise<ApprovalDecision>((resolve) => {
        release = resolve;
      }),
    );
    harness.machine.enqueue(validCandidate("req-identity-race"));
    await waitFor(() => release !== undefined);
    harness.setTargetCurrent(false);
    release?.("run");
    await harness.machine.whenIdle();
    assert.equal(harness.sent.length, 0);
    assert.equal(harness.responses[0]?.decision, "invalid");
  });

  it("invalidates a pending approval when the extension reloads", async () => {
    let release: ((decision: ApprovalDecision) => void) | undefined;
    const harness = createHarness(
      () => new Promise<ApprovalDecision>((resolve) => {
        release = resolve;
      }),
    );
    harness.machine.enqueue(validCandidate("req-reload-race"));
    await waitFor(() => release !== undefined);
    harness.setTargetCurrent(false);
    release?.("pasteOnly");
    await harness.machine.whenIdle();
    assert.equal(harness.sent.length, 0);
    assert.match(harness.responses[0]?.message ?? "", /session changed/u);
  });

  it("keeps the captured identity when a session is renamed during approval", async () => {
    const harness = createHarness(async (_request, target) => {
      target.name = "renamed-during-modal";
      return "run";
    });
    harness.machine.enqueue(validCandidate("req-rename-race"));
    await harness.machine.whenIdle();
    assert.deepEqual(harness.sent.map((item) => item.targetId), ["target-original"]);
    assert.equal(harness.responses[0]?.decision, "run");
    assert.equal(
      harness.responses[0]?.terminalId,
      "terminal-123e4567-e89b-42d3-a456-426614174000",
    );
  });

  it("treats dismiss or reject as a non-writing final decision", async () => {
    const harness = createHarness(async () => "rejected");
    harness.machine.enqueue(validCandidate("req-reject"));
    await harness.machine.whenIdle();
    assert.equal(harness.sent.length, 0);
    assert.equal(harness.responses[0]?.decision, "rejected");
  });

  it("writes an invalid response when the approval interface fails", async () => {
    const errors: unknown[] = [];
    const responses: TerminalInputResponse[] = [];
    const machine = new RequestStateMachine<Target>({
      responseExists: async (): Promise<boolean> => false,
      resolveTarget: (): Target => ({ id: "target", name: "test" }),
      requestApproval: async (): Promise<ApprovalDecision> => {
        throw new Error("preview failed");
      },
      isTargetCurrent: (): boolean => true,
      sendText: (): void => assert.fail("Terminal input must not be sent."),
      writeResponse: async (response): Promise<void> => {
        responses.push(response);
      },
      cleanupHistory: async (): Promise<void> => undefined,
      now: (): Date => new Date("2026-07-15T08:01:00.000Z"),
      onError: (error): void => {
        errors.push(error);
      },
    });
    machine.enqueue(validCandidate("req-approval-error"));
    await machine.whenIdle();
    assert.equal(responses[0]?.decision, "invalid");
    assert.match(responses[0]?.message ?? "", /approval interface failed/u);
    assert.equal(errors.length, 1);
  });

  it("bounds completed request tracking without evicting in-flight IDs", async () => {
    const machine = new RequestStateMachine<Target>({
      responseExists: async (): Promise<boolean> => false,
      resolveTarget: (): Target => ({ id: "target", name: "test" }),
      requestApproval: async (): Promise<ApprovalDecision> => "rejected",
      isTargetCurrent: (): boolean => true,
      sendText: (): void => undefined,
      writeResponse: async (): Promise<void> => undefined,
      cleanupHistory: async (): Promise<void> => undefined,
      completedRequestHistoryLimit: 2,
    });
    const first = validCandidate("req-history-one");
    machine.enqueue(first);
    machine.enqueue(validCandidate("req-history-two"));
    machine.enqueue(validCandidate("req-history-three"));
    assert.equal(machine.enqueue(first), false);
    await machine.whenIdle();
    assert.equal(machine.enqueue(first), true);
    await machine.whenIdle();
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
      resolveTarget: (): Target => ({ id: "target", name: "test" }),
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
  const sent: { targetId: string; text: string; addNewLine: boolean }[] = [];
  const approvalOrder: string[] = [];
  const target: Target = { id: "target-original", name: "test" };
  let now = new Date("2026-07-15T08:01:00.000Z");
  let targetCurrent = true;
  const dependencies: RequestStateMachineDependencies<Target> = {
    responseExists: async (requestId): Promise<boolean> =>
      existingResponses.has(requestId),
    resolveTarget: (): Target | undefined =>
      targetExists ? target : undefined,
    requestApproval: async (request, target): Promise<ApprovalDecision> => {
      approvalOrder.push(request.requestId);
      return approve(request, target);
    },
    isTargetCurrent: (): boolean => targetCurrent,
    sendText: (approvedTarget, text, addNewLine): void => {
      sent.push({ targetId: approvedTarget.id, text, addNewLine });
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
    target,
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
