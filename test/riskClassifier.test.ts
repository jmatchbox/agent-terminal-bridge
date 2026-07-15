import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { classifyRisk, detectSecretLikeInput } from "../src/riskClassifier";

describe("risk classifier", () => {
  it("warns for destructive command positions", () => {
    assert.ok(classifyRisk("rm -rf ./tmp").warnings.length > 0);
    assert.ok(classifyRisk("sudo git reset --hard HEAD~1").warnings.length > 0);
    assert.ok(classifyRisk("echo ok; systemctl restart mctpd").warnings.length > 0);
  });

  it("does not flag destructive words used as ordinary arguments", () => {
    assert.deepEqual(classifyRisk("grep kill process.log").warnings, []);
    assert.deepEqual(classifyRisk("ls firmware").warnings, []);
  });

  it("warns when a pipeline invokes a command interpreter", () => {
    assert.ok(classifyRisk("echo payload | sh").warnings.length > 0);
  });

  it("detects representative secret formats", () => {
    assert.notEqual(detectSecretLikeInput("Authorization: Bearer abc.def.ghi"), undefined);
    assert.notEqual(
      detectSecretLikeInput("-----BEGIN OPENSSH PRIVATE KEY-----"),
      undefined,
    );
  });

  it("does not reject ordinary token-related prose", () => {
    assert.equal(detectSecretLikeInput("echo token_monitor is ready"), undefined);
  });
});
