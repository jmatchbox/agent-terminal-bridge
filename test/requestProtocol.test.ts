import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  countLines,
  isMultiline,
  parseRequestDocument,
  type RequestLimits,
} from "../src/requestProtocol";

const limits: RequestLimits = {
  maxCharacters: 100,
  maxLines: 3,
  maxExpirySeconds: 300,
  rejectSecretLikeInput: true,
};

describe("request protocol", () => {
  it("accepts and freezes a valid request snapshot", () => {
    const candidate = parseRequestDocument(
      "req-valid",
      JSON.stringify(createRequest()),
      limits,
    );
    assert.equal(candidate.kind, "valid");
    if (candidate.kind === "valid") {
      assert.equal(candidate.request.requestId, "req-valid");
      assert.equal(candidate.request.operation, "sendText");
      assert.equal(Object.isFrozen(candidate.request), true);
    }
  });

  it("accepts a UTF-8 BOM written by Windows PowerShell", () => {
    const candidate = parseRequestDocument(
      "req-valid",
      `\uFEFF${JSON.stringify(createRequest())}`,
      limits,
    );
    assert.equal(candidate.kind, "valid");
  });

  it("rejects incomplete JSON without exposing a partial request", () => {
    const candidate = parseRequestDocument("req-half", "{\"version\":1", limits);
    assert.equal(candidate.kind, "invalid");
    if (candidate.kind === "invalid") {
      assert.match(candidate.message, /incomplete or invalid/u);
      assert.equal(candidate.reasonCode, "incomplete-json");
      assert.equal(candidate.terminalId, null);
    }
  });

  it("rejects unknown versions and operations", () => {
    const version = parseRequestDocument(
      "req-valid",
      JSON.stringify({ ...createRequest(), version: 2 }),
      limits,
    );
    const operation = parseRequestDocument(
      "req-valid",
      JSON.stringify({ ...createRequest(), operation: "execute" }),
      limits,
    );
    assert.equal(version.kind, "invalid");
    assert.equal(operation.kind, "invalid");
    if (version.kind === "invalid") {
      assert.equal(version.terminalId, "terminal-123e4567-e89b-42d3-a456-426614174000");
    }
  });

  it("does not echo an untrusted terminalId in invalid responses", () => {
    const candidate = parseRequestDocument(
      "req-valid",
      JSON.stringify({ ...createRequest(), version: 2, terminalId: "attacker-value" }),
      limits,
    );
    assert.equal(candidate.kind, "invalid");
    if (candidate.kind === "invalid") {
      assert.equal(candidate.terminalId, null);
    }
  });

  it("requires requestId to match the filename", () => {
    const candidate = parseRequestDocument(
      "req-file",
      JSON.stringify(createRequest()),
      limits,
    );
    assert.equal(candidate.kind, "invalid");
  });

  it("counts CR, LF, and CRLF lines consistently", () => {
    assert.equal(countLines("one\r\ntwo\rthree\nfour"), 4);
    assert.equal(isMultiline("one\rtwo"), true);
    assert.equal(isMultiline("one"), false);
  });

  it("rejects forbidden control characters and configured size limits", () => {
    const control = parseRequestDocument(
      "req-valid",
      JSON.stringify({ ...createRequest(), text: "echo \u001b[31m" }),
      limits,
    );
    const lines = parseRequestDocument(
      "req-valid",
      JSON.stringify({ ...createRequest(), text: "1\n2\n3\n4" }),
      limits,
    );
    assert.equal(control.kind, "invalid");
    assert.equal(lines.kind, "invalid");
  });

  it("rejects secret-like input by default", () => {
    const candidate = parseRequestDocument(
      "req-valid",
      JSON.stringify({
        ...createRequest(),
        text: "export password=correct-horse-battery-staple",
      }),
      limits,
    );
    assert.equal(candidate.kind, "invalid");
  });

  it("can disable secret-like rejection explicitly", () => {
    const candidate = parseRequestDocument(
      "req-valid",
      JSON.stringify({
        ...createRequest(),
        text: "export password=correct-horse-battery-staple",
      }),
      { ...limits, rejectSecretLikeInput: false },
    );
    assert.equal(candidate.kind, "valid");
  });

  it("enforces the configured maximum request lifetime", () => {
    const candidate = parseRequestDocument(
      "req-valid",
      JSON.stringify({
        ...createRequest(),
        expiresAt: "2026-07-15T08:05:01.000Z",
      }),
      limits,
    );
    assert.equal(candidate.kind, "invalid");
    if (candidate.kind === "invalid") {
      assert.match(candidate.message, /expireSeconds/u);
    }
  });
});

function createRequest(): Record<string, unknown> {
  return {
    version: 1,
    requestId: "req-valid",
    terminalId: "terminal-123e4567-e89b-42d3-a456-426614174000",
    operation: "sendText",
    text: "echo hello",
    suggestedMode: "pasteOnly",
    reason: "Validate the request bridge",
    createdAt: "2026-07-15T08:00:00.000Z",
    expiresAt: "2026-07-15T08:05:00.000Z",
  };
}
