import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createApprovalPresentation,
  isAutoApprovalShellStateSafe,
} from "../src/approvalModel";
import type { TerminalInputRequest } from "../src/requestProtocol";

describe("approval presentation", () => {
  it("preserves the complete immutable request preview", () => {
    const text = ["echo long-content ".repeat(80), "second line"].join(
      String.fromCharCode(10),
    );
    const presentation = createApprovalPresentation(createRequest(text), {
      terminalId: "terminal-123e4567-e89b-42d3-a456-426614174000",
      name: "bmc",
      terminalTitle: "root@example",
      shellIntegrationAvailable: true,
      shellExecutionActive: false,
    });
    assert.equal(presentation.previewText, text);
    assert.match(presentation.detail, /no content is omitted/u);
    assert.match(presentation.detail, /records expired and sends no text/u);
    assert.ok(presentation.detail.endsWith(text));
    assert.equal(Object.isFrozen(presentation), true);
  });

  it("expresses shell-state and multiline warnings as accessible text", () => {
    const presentation = createApprovalPresentation(
      createRequest(["echo one", "echo two"].join(String.fromCharCode(10))),
      {
      terminalId: "terminal-123e4567-e89b-42d3-a456-426614174000",
      name: "ssh",
      terminalTitle: "ssh host",
      shellIntegrationAvailable: true,
      shellExecutionActive: true,
      },
    );
    assert.match(presentation.detail, /SAFETY WARNING 1 OF/u);
    assert.match(presentation.detail, /active command/u);
    assert.match(presentation.detail, /current input position/u);
    assert.match(presentation.detail, /password prompt, SSH session, REPL/u);
    assert.match(presentation.detail, /Paste Only is disabled/u);
    assert.equal(presentation.lineCount, 2);
    assert.equal(presentation.multiline, true);
  });

  it('requires manual confirmation for active, unknown, and REPL-like shell states', () => {
    const base = {
      terminalId: 'terminal-123e4567-e89b-42d3-a456-426614174000',
      name: 'bmc',
      terminalTitle: 'bash',
      shellIntegrationAvailable: true,
      shellExecutionActive: false,
    };
    assert.equal(isAutoApprovalShellStateSafe(base), true);
    assert.equal(isAutoApprovalShellStateSafe({ ...base, shellExecutionActive: true }), false);
    assert.equal(isAutoApprovalShellStateSafe({ ...base, shellIntegrationAvailable: false }), false);
    assert.equal(isAutoApprovalShellStateSafe({ ...base, terminalTitle: 'python3' }), false);

    const presentation = createApprovalPresentation(createRequest('bitbake mctp'), {
      ...base,
      terminalTitle: 'python3',
    });
    assert.match(presentation.detail, /interactive non-shell program/u);
    assert.match(presentation.detail, /REPL instead of a shell/u);
  });
});

function createRequest(text: string): TerminalInputRequest {
  return Object.freeze({
    version: 1,
    requestId: "req-preview",
    terminalId: "terminal-123e4567-e89b-42d3-a456-426614174000",
    operation: "sendText",
    text,
    suggestedMode: "run",
    reason: "Inspect the immutable preview",
    createdAt: "2026-07-15T08:00:00.000Z",
    expiresAt: "2026-07-15T08:05:00.000Z",
  });
}
