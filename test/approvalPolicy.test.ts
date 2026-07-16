import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_READ_ONLY_COMMAND_PATTERNS,
  evaluateApprovalPolicy,
  type ApprovalPolicy,
} from "../src/approvalPolicy";

const readOnlyPolicy: ApprovalPolicy = {
  mode: "readOnlyAutoApprove",
  readOnlyCommandPatterns: DEFAULT_READ_ONLY_COMMAND_PATTERNS,
  additionalDangerousCommandPatterns: [],
};

describe("approval policy", () => {
  it("keeps interactive confirmation as the default mode", () => {
    assert.equal(
      evaluateApprovalPolicy("git status", {
        ...readOnlyPolicy,
        mode: "always",
      }).autoApprove,
      false,
    );
  });

  it("auto-approves known complete read-only commands", () => {
    for (const command of [
      "git status --short",
      "Get-ChildItem -Force",
      "systemctl status mctpd",
      "echo hello",
    ]) {
      assert.equal(
        evaluateApprovalPolicy(command, readOnlyPolicy).autoApprove,
        true,
        command,
      );
    }
  });

  it("requires confirmation for unknown or mutating commands", () => {
    for (const command of [
      "npm test",
      "mkdir output",
      "rm -rf output",
      "git reset --hard HEAD~1",
    ]) {
      assert.equal(
        evaluateApprovalPolicy(command, readOnlyPolicy).autoApprove,
        false,
        command,
      );
    }
  });

  it("rejects shell composition even when a read-only command matches", () => {
    for (const command of [
      "echo ok > file.txt",
      "git status; rm -rf output",
      "echo payload | sh",
      "echo $(whoami)",
      "Write-Output (Remove-Item output.txt)",
      "echo %DANGEROUS_COMMAND%",
      "echo first\necho second",
    ]) {
      assert.equal(
        evaluateApprovalPolicy(command, readOnlyPolicy).autoApprove,
        false,
        command,
      );
    }
  });

  it("lets an additional dangerous pattern override the allowlist", () => {
    assert.equal(
      evaluateApprovalPolicy("git status", {
        ...readOnlyPolicy,
        additionalDangerousCommandPatterns: ["git\\s+status"],
      }).autoApprove,
      false,
    );
  });

  it("supports environment-specific read-only commands", () => {
    assert.equal(
      evaluateApprovalPolicy("bmc-status --summary", {
        ...readOnlyPolicy,
        readOnlyCommandPatterns: ["bmc-status(?:\\s+--summary)?"],
      }).autoApprove,
      true,
    );
  });

  it("fails closed when a user pattern is invalid", () => {
    assert.equal(
      evaluateApprovalPolicy("git status", {
        ...readOnlyPolicy,
        readOnlyCommandPatterns: ["["],
      }).autoApprove,
      false,
    );
    assert.equal(
      evaluateApprovalPolicy("git status", {
        ...readOnlyPolicy,
        readOnlyCommandPatterns: ["git status", "["],
      }).autoApprove,
      false,
    );
    assert.equal(
      evaluateApprovalPolicy("git status", {
        ...readOnlyPolicy,
        additionalDangerousCommandPatterns: ["["],
      }).autoApprove,
      false,
    );
  });

  it("keeps built-in risk vetoes when a custom allowlist is broad", () => {
    assert.equal(
      evaluateApprovalPolicy("rm -rf output", {
        ...readOnlyPolicy,
        readOnlyCommandPatterns: [".*"],
      }).autoApprove,
      false,
    );
  });

  it("requires confirmation for read-only commands with write or helper options", () => {
    for (const command of [
      "git diff --output=changes.patch",
      "git diff --ext-diff",
      "git show --textconv HEAD:file.txt",
    ]) {
      assert.equal(
        evaluateApprovalPolicy(command, readOnlyPolicy).autoApprove,
        false,
        command,
      );
    }
  });
});
